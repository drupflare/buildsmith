import { LanePool, serveLane, type LaneHold, type TaskValue } from '@gmitch215/folio/workers';
import { DurableObject } from 'cloudflare:workers';
import { defaultLimits } from '../../src/archive/limits';
import { withBinLinks } from '../../src/composer/install';
import { defaultBudget } from '../../src/core/budget';
import { sha256Hex } from '../../src/core/hash';
import { bakeTasks } from '../../src/hosts/cloudflare/bake-tasks';
import { extractOnLanes, fetchOnLanes } from '../../src/hosts/cloudflare/lanes';
import { createR2BlobStore, type R2BucketLike } from '../../src/hosts/cloudflare/r2';
import { memberDigest } from './members';

interface Env {
	BUCKET: R2Bucket;
	COORD: DurableObjectNamespace<Coordinator>;
	LANES: DurableObjectNamespace<Lane>;
	BAKE_TOKEN: string;
}

interface BakeRequest {
	scope: string;
	dists: { url: string; dir: string }[];
	bins: { link: string; target: string; package: string }[];
}

interface Io {
	heads: number;
	reads: number;
	writes: number;
	deletes: number;
}

const limits = defaultLimits(defaultBudget('latency'));

const newIo = (): Io => ({ heads: 0, reads: 0, writes: 0, deletes: 0 });

function addIo(total: Io, part: Io): void {
	total.heads += part.heads;
	total.reads += part.reads;
	total.writes += part.writes;
	total.deletes += part.deletes;
}

// counts each R2 operation the blob store makes; head and put are what a write costs
function counted(bucket: R2Bucket, io: Io): R2BucketLike {
	return {
		head: (key: string) => {
			io.heads++;
			return bucket.head(key);
		},
		get: (key: string, options?: Parameters<R2BucketLike['get']>[1]) => {
			io.reads++;
			return bucket.get(key, options);
		},
		put: (key: string, value: Uint8Array) => {
			io.writes++;
			return bucket.put(key, value);
		},
		delete: (key: string) => {
			io.deletes++;
			return bucket.delete(key);
		}
	} as unknown as R2BucketLike;
}

export class Lane extends DurableObject<Env> {
	async work(coordinatorName: string) {
		const stub = this.env.COORD.get(this.env.COORD.idFromName(coordinatorName));
		const io = newIo();
		const blobs = createR2BlobStore(counted(this.env.BUCKET, io));
		const worked = await serveLane(bakeTasks({ blobs, limits })).work(stub);
		return { ...worked, io };
	}
}

export class Coordinator extends DurableObject<Env> {
	#io = newIo();
	#laneIo = newIo();
	#pool = new LanePool(this.ctx.storage.sql, {
		width: 4,
		flush: () => this.ctx.storage.sync(),
		transport: {
			work: async (lane) => {
				const done = await this.env.LANES.get(
					this.env.LANES.idFromName(`lane-${lane}`)
				).work(this.ctx.id.name!);
				addIo(this.#laneIo, done.io);
				return done;
			}
		}
	});

	claim() {
		return this.#pool.claim();
	}
	complete(id: string, attempt: number, result: TaskValue) {
		return this.#pool.complete(id, attempt, result);
	}
	fail(id: string, attempt: number, error: string) {
		return this.#pool.fail(id, attempt, error);
	}
	renew(holds: LaneHold[]) {
		return this.#pool.renew(holds);
	}

	async bake(request: BakeRequest) {
		this.#io = newIo();
		this.#laneIo = newIo();
		const blobs = createR2BlobStore(counted(this.env.BUCKET, this.#io));
		const started = Date.now();
		const digests = await fetchOnLanes(
			this.#pool,
			request.scope,
			request.dists.map((dist) => dist.url)
		);
		const fetched = Date.now();
		const extracted = await extractOnLanes(
			this.#pool,
			blobs,
			request.scope,
			request.dists.map((dist, i) => ({ digest: digests[i]!, dir: dist.dir }))
		);
		const tree = await withBinLinks(extracted.tree, request.bins);
		const pack = extracted.pack;
		const done = Date.now();
		const tasks = this.#pool.results().map((row) => ({
			id: row.id,
			name: row.name,
			state: row.state,
			attempt: row.attempt,
			...(row.state === 'done' ? row.json<Record<string, number>>() : {})
		}));
		const total = newIo();
		addIo(total, this.#io);
		addIo(total, this.#laneIo);
		return {
			digests,
			manifest: tree.digest,
			entries: tree.entries.length,
			pack: {
				bytes: pack.blob.byteLength,
				blob: sha256Hex(pack.blob),
				index: sha256Hex(JSON.stringify(pack.index)),
				entries: pack.index.length,
				plain: await memberDigest(pack.blob, pack.index)
			},
			wall: { fetch: fetched - started, extract: done - fetched },
			io: { coordinator: this.#io, lanes: this.#laneIo, total },
			tasks
		};
	}
}

const encoder = new TextEncoder();

// compares every byte, so the time taken does not say how much of the token matched
function sameToken(given: string, secret: string): boolean {
	const a = encoder.encode(given);
	const b = encoder.encode(secret);
	let diff = a.length ^ b.length;
	for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i]!;
	return diff === 0;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (request.method !== 'POST' || url.pathname !== '/bake') {
			return new Response('not found', { status: 404 });
		}
		const given = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
		if (!env.BAKE_TOKEN || !sameToken(given, env.BAKE_TOKEN)) {
			return new Response('unauthorized', { status: 401 });
		}
		const body = (await request.json()) as BakeRequest;
		const stub = env.COORD.get(env.COORD.idFromName(body.scope));
		return Response.json(await stub.bake(body));
	}
} satisfies ExportedHandler<Env>;
