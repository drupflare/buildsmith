import { LanePool, serveLane } from '@gmitch215/folio/workers';
import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readZipTree } from '../../../src/archive';
import { defaultLimits } from '../../../src/archive/limits';
import { defaultBudget } from '../../../src/core/budget';
import { BuildsmithError } from '../../../src/core/errors';
import { digestOf } from '../../../src/core/hash';
import type { TreeEntry, UnpackJob } from '../../../src/core/types';
import { workerBudget } from '../../../src/hosts/cloudflare/budget';
import { createDoBlobStore } from '../../../src/hosts/cloudflare/do';
import {
	createUnpackStore,
	laneUnpacker,
	unpackTasks,
	type UnpackBatch
} from '../../../src/hosts/cloudflare/unpack';
import { createMemoryBlobStore, readBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';
import { Vfs } from '../../../src/storage/vfs';
import { fakeSqlStorage } from './fake-sql';

const limits = defaultLimits(defaultBudget('latency'));
const text = (value: string) => new TextEncoder().encode(value);

/** Numbered lines that deflate about four to one, so a member is well under its file. */
function numbered(lines: number): Uint8Array {
	const parts: string[] = [];
	let state = 3;
	for (let i = 0; i < lines; i++) {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		parts.push(`echo "drupal ${state >>> 16}";\n`);
	}
	return text(parts.join(''));
}

function noise(length: number, seed = 7): Uint8Array {
	const out = new Uint8Array(length);
	let state = seed;
	for (let i = 0; i < length; i++) {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		out[i] = state >>> 24;
	}
	return out;
}

const archives: Record<string, Uint8Array> = {
	'https://example.test/core.zip': zipSync({
		'core-10.0/composer.json': text('{"name":"drupal/core"}'),
		'core-10.0/src/Kernel.php': text('<?php\n'.repeat(4000)),
		'core-10.0/LICENSE.txt': text('GPL'),
		'core-10.0/images/logo.bin': noise(3000)
	}),
	'https://example.test/mod.zip': zipSync({
		'mod-2.1/mod.info.yml': text('name: mod'),
		'mod-2.1/src/Plugin.php': text('<?php class P {}\n'.repeat(500))
	}),
	'https://example.test/lib.zip': zipSync({
		'lib-3.0/src/Lib.php': text('<?php'),
		'lib-3.0/data/random.bin': noise(2048, 3)
	})
};

const jobs: UnpackJob[] = [
	{ name: 'drupal/core', url: 'https://example.test/core.zip', dir: 'vendor/drupal/core' },
	{ name: 'acme/mod', url: 'https://example.test/mod.zip', dir: 'web/modules/mod' },
	{ name: 'acme/lib', url: 'https://example.test/lib.zip', dir: 'vendor/acme/lib' }
];

const fakeFetch = (async (url: string) => new Response(archives[url])) as typeof globalThis.fetch;

/** The unpack task of a registry built from `options`, called as a lane calls it. */
function unpackWith(options: Parameters<typeof unpackTasks>[0]) {
	const task = unpackTasks(options).unpack!;
	return (args: string) => Promise.resolve(task(args, undefined as never));
}

/** A coordinator in one object: the store the lanes send to, and the pool that calls them. */
function coordinator(
	fetch: typeof globalThis.fetch,
	send?: (batch: UnpackBatch) => Promise<number>
) {
	const blobs = createMemoryBlobStore();
	const store = createUnpackStore(fakeSqlStorage(), blobs);
	const lane = serveLane(
		unpackTasks({ send: send ?? ((batch) => store.receive(batch)), limits, fetch })
	);
	const pool: LanePool = new LanePool(fakeSqlStorage(), {
		width: 2,
		transport: { work: () => lane.work(pool) }
	});
	return { blobs, store, pool, unpacker: laneUnpacker({ pool, store, scope: 'u1' }) };
}

async function serialTreeDigest(): Promise<string> {
	const blobs = createMemoryBlobStore();
	const vfs = new Vfs(await buildManifest([]), blobs);
	for (const job of jobs) {
		for await (const file of readZipTree(archives[job.url]!, limits, {
			strip: 'auto',
			links: 'keep'
		})) {
			vfs.write(`${job.dir}/${file.path}`, file.bytes, {
				executable: (file.mode & 0o111) !== 0
			});
		}
	}
	return (await vfs.commit()).digest;
}

describe('unpack on lanes', () => {
	it('reports the running download count and names the archive in its result', async () => {
		// stored, not deflated: the noise would shrink below the report step
		const body = zipSync({ 'lib-1.0/a.txt': noise(600_000) }, { level: 0 });
		const reports: [string, number][] = [];
		const run = unpackWith({
			send: async () => 0,
			limits,
			// 64 KiB chunks, so the report fires more than once
			fetch: (async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							for (let at = 0; at < body.byteLength; at += 65_536)
								controller.enqueue(body.subarray(at, at + 65_536));
							controller.close();
						}
					})
				)) as typeof globalThis.fetch,
			report: async (name, downloaded) => void reports.push([name, downloaded])
		});
		const result = JSON.parse(
			(await run(
				JSON.stringify({
					name: 'acme/lib',
					url: 'https://example.test/lib.zip',
					dir: 'vendor/acme/lib',
					scope: 'u1'
				})
			)) as string
		);
		expect(result.name).toBe('acme/lib');
		expect(reports.length).toBeGreaterThan(1);
		expect(reports.every(([name]) => name === 'acme/lib')).toBe(true);
		expect(reports.map(([, bytes]) => bytes)).toEqual(
			[...reports.map(([, bytes]) => bytes)].sort((a, b) => a - b)
		);
		expect(reports.at(-1)![1]).toBe(body.byteLength);
	});

	it('produces the same tree as the in-process extract', async () => {
		const { blobs, unpacker } = coordinator(fakeFetch);
		const unpacked = await unpacker.unpack(jobs);
		expect(unpacked.size).toBe(jobs.length);

		const vfs = new Vfs(await buildManifest([]), blobs);
		for (const job of jobs) {
			const archive = unpacked.get(job.name)!;
			expect(archive.digest).toBe(digestOf('sha256', archives[job.url]!));
			for (const entry of archive.entries) vfs.adopt(entry);
		}
		const tree = await vfs.commit();
		expect(tree.digest).toBe(await serialTreeDigest());
		expect(unpacked.get('acme/lib')!.bytes).toBe(2048 + '<?php'.length);
	});

	it('refuses a path that climbs out of the package, and the task fails', async () => {
		const bad = zipSync({ 'bad-1.0/../../escape.txt': text('x') });
		const task = unpackWith({
			send: async () => 0,
			limits,
			fetch: (async () => new Response(bad)) as typeof globalThis.fetch
		});
		const error = await task(
			JSON.stringify({ ...jobs[0], scope: 's', url: 'https://example.test/bad.zip' })
		).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(BuildsmithError);
		expect((error as BuildsmithError).code).toBe('PolicyDenied');
	});

	it('refuses a .git entry', async () => {
		const bad = zipSync({ 'bad-1.0/.git/config': text('[core]') });
		const task = unpackWith({
			send: async () => 0,
			limits,
			fetch: (async () => new Response(bad)) as typeof globalThis.fetch
		});
		const error = await task(
			JSON.stringify({ ...jobs[0], scope: 's', url: 'https://example.test/bad.zip' })
		).catch((caught: unknown) => caught);
		expect((error as BuildsmithError).code).toBe('PolicyDenied');
	});

	it('retries a download that stalls, and the second attempt completes', async () => {
		let calls = 0;
		const stalling = (async (url: string) => {
			calls++;
			if (calls === 1) {
				return new Response(new ReadableStream<Uint8Array>({ pull() {} }));
			}
			return new Response(archives[url]);
		}) as typeof globalThis.fetch;
		const store = createUnpackStore(fakeSqlStorage(), createMemoryBlobStore());
		const task = unpackWith({
			send: (batch) => store.receive(batch),
			limits,
			fetch: stalling,
			stallMs: 20
		});
		const result = JSON.parse(
			(await task(
				JSON.stringify({ ...jobs[2], scope: 's', url: 'https://example.test/lib.zip' })
			)) as string
		) as { attempts: number; files: number };
		expect(result.attempts).toBe(2);
		expect(result.files).toBe(2);
		expect(calls).toBe(2);
	});

	it('gives up after three stalled attempts', async () => {
		const stalling = (async () =>
			new Response(new ReadableStream<Uint8Array>({ pull() {} }))) as typeof globalThis.fetch;
		const task = unpackWith({
			send: async () => 0,
			limits,
			fetch: stalling,
			stallMs: 10
		});
		const error = await task(
			JSON.stringify({ ...jobs[2], scope: 's', url: 'https://example.test/lib.zip' })
		).catch((caught: unknown) => caught);
		expect((error as Error).message).toMatch(/no bytes for 10 ms/);
	});

	it('checks the lock sha1 and refuses a mismatch', async () => {
		const task = unpackWith({
			send: async () => 0,
			limits,
			fetch: fakeFetch
		});
		const error = await task(
			JSON.stringify({
				...jobs[2],
				scope: 's',
				url: 'https://example.test/lib.zip',
				shasum: '0'.repeat(40)
			})
		).catch((caught: unknown) => caught);
		expect((error as BuildsmithError).code).toBe('IntegrityMismatch');
	});

	it('sends batches of at most 2 MiB of content and metadata', async () => {
		const big: Record<string, Uint8Array> = {};
		for (let i = 0; i < 6; i++) big[`pkg-1.0/blob-${i}.bin`] = noise(900 * 1024, i + 11);
		const url = 'https://example.test/big.zip';
		const sizes: number[] = [];
		const store = createUnpackStore(fakeSqlStorage(), createMemoryBlobStore());
		const task = unpackWith({
			send: async (batch) => {
				sizes.push(
					batch.files.reduce(
						(sum, { entry, bytes }) =>
							sum + (bytes?.byteLength ?? 0) + JSON.stringify(entry).length,
						0
					)
				);
				return store.receive(batch);
			},
			limits: { ...limits, expandedBytes: 1 << 30, archiveBytes: 1 << 30 },
			fetch: (async () => new Response(zipSync(big))) as typeof globalThis.fetch
		});
		const result = JSON.parse(
			(await task(
				JSON.stringify({ name: 'big', url, dir: 'vendor/big', scope: 's' })
			)) as string
		) as { batches: number; files: number };
		expect(result.files).toBe(6);
		expect(result.batches).toBe(sizes.length);
		expect(sizes.length).toBeGreaterThan(1);
		expect(sizes.every((size) => size <= 2 * 1024 * 1024)).toBe(true);
	});

	it('sends each file as its own buffer, so rpc does not clone the archive behind it', async () => {
		const shared: string[] = [];
		const stored = zipSync({ 'pkg/a.txt': [text('a'.repeat(100)), { level: 0 }] });
		const task = unpackWith({
			send: async (batch) => {
				for (const { entry, bytes } of batch.files)
					if (bytes && bytes.byteLength !== bytes.buffer.byteLength)
						shared.push(entry.path);
				return 0;
			},
			limits,
			fetch: (async () => new Response(stored)) as typeof globalThis.fetch
		});
		await task(JSON.stringify({ ...jobs[0], scope: 's' }));
		expect(shared).toEqual([]);
	});

	it('sends a deflated member when it is smaller, and the rows hold exactly what was sent', async () => {
		const sql = fakeSqlStorage();
		const blobs = createDoBlobStore(sql);
		const store = createUnpackStore(sql, blobs);
		const php = numbered(130_000);
		const random = noise(300_000, 9);
		const archive = zipSync({
			'pkg-1.0/src/Big.php': [php, { level: 9 }],
			'pkg-1.0/data/random.bin': random
		});
		let sent = 0;
		let members = 0;
		const task = unpackWith({
			send: async (batch) => {
				for (const { bytes, deflated } of batch.files) {
					sent += (bytes ?? deflated)!.byteLength;
					if (deflated) members++;
				}
				return store.receive(batch);
			},
			limits: { ...limits, expandedBytes: 1 << 30, archiveBytes: 1 << 30 },
			fetch: (async () => new Response(archive)) as typeof globalThis.fetch
		});
		await task(
			JSON.stringify({
				name: 'member',
				url: 'https://example.test/member.zip',
				dir: 'vendor/member',
				scope: 's'
			})
		);
		const rows = sql.db
			.prepare(
				'SELECT SUM(length(data)) AS n, MAX(length(data)) AS largest FROM buildsmith_chunks'
			)
			.get() as { n: number; largest: number };
		const big = store
			.entries('s', 'member')
			.find((e) => e.path === 'vendor/member/src/Big.php')!;
		expect(members).toBe(1);
		expect(rows.n).toBe(sent);
		expect(sent).toBeLessThan(random.byteLength + php.byteLength / 2);
		expect(rows.largest).toBeLessThan(php.byteLength);
		expect(digestOf('sha256', (await readBytes(blobs, big.digest!))!)).toBe(
			digestOf('sha256', php)
		);
	});

	it('splits one archive into shards that add up to the whole', async () => {
		const blobs = createMemoryBlobStore();
		const store = createUnpackStore(fakeSqlStorage(), blobs);
		const taken: number[] = [];
		const task = unpackWith({
			send: (batch) => {
				taken.push(batch.files.length);
				return store.receive(batch);
			},
			limits,
			fetch: fakeFetch
		});
		for (const shard of [0, 1, 2])
			await task(JSON.stringify({ ...jobs[0], scope: 'split', shard, shards: 3 }));
		await task(JSON.stringify({ ...jobs[0], scope: 'whole' }));
		expect(store.entries('split', 'drupal/core')).toEqual(
			store.entries('whole', 'drupal/core')
		);
		expect(taken).toEqual([2, 1, 1, 4]);
	});

	it('refuses a redirect into a private address without requesting it', async () => {
		const asked: string[] = [];
		const task = unpackWith({
			send: async () => 0,
			limits,
			fetch: (async (url: string) => {
				asked.push(url);
				return new Response(null, {
					status: 302,
					headers: { location: 'https://127.0.0.1/metadata' }
				});
			}) as typeof globalThis.fetch
		});
		await expect(task(JSON.stringify({ ...jobs[0], scope: 's' }))).rejects.toThrow(
			'not an allowed host'
		);
		expect(asked).toEqual([jobs[0]!.url]);
	});

	it('leaves the store unchanged when a batch is sent again', async () => {
		const store = createUnpackStore(fakeSqlStorage(), createMemoryBlobStore());
		const entry: TreeEntry = {
			path: 'vendor/x/a.txt',
			mode: '100644',
			size: 3,
			digest: digestOf('sha256', text('abc'))
		};
		const batch: UnpackBatch = {
			scope: 's',
			archive: 'x',
			files: [{ entry, bytes: text('abc') }]
		};
		await store.receive(batch);
		await store.receive(batch);
		expect(store.entries('s', 'x')).toEqual([entry]);
	});

	it('reads the workerBudget as the defaults with 128 MiB and six fetches', () => {
		expect(workerBudget.maxMemoryBytes).toBe(128 * 1024 * 1024);
		expect(workerBudget.maxConcurrentFetches).toBe(6);
		expect(workerBudget.maxTransferBytes).toBe(defaultBudget('latency').maxTransferBytes);
	});

	it('writes the entries of a batch 25 to a statement, and a replayed batch changes nothing', async () => {
		const sql = fakeSqlStorage();
		const statements: number[] = [];
		const exec = sql.exec;
		sql.exec = (query, ...bindings) => {
			if (query.startsWith('INSERT OR REPLACE INTO buildsmith_unpack'))
				statements.push(bindings.length);
			return exec(query, ...bindings);
		};
		const store = createUnpackStore(sql, createMemoryBlobStore());
		const files: UnpackBatch['files'] = Array.from({ length: 60 }, (_, i) => ({
			entry: {
				path: `pkg/f${i}.txt`,
				mode: '100644',
				size: 0,
				digest: digestOf('sha256', new Uint8Array())
			}
		}));
		const batch: UnpackBatch = { scope: 's', archive: 'a.zip', files };
		await store.receive(batch);
		expect(statements).toEqual([100, 100, 40]);
		await store.receive(batch);
		const byPath = (a: TreeEntry, b: TreeEntry) => (a.path < b.path ? -1 : 1);
		expect(store.entries('s', 'a.zip')).toEqual(files.map((f) => f.entry).sort(byPath));
	});
});
