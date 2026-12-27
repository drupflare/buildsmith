// A Worker that runs a stock Drupal provision: plan and run through Buildsmith in one Durable
// Object, blobs and trees in its SQLite, packages unpacked on eight lane objects, the install on
// php-wasm with the rom driver writing to ctx.storage.sql. run.ts writes its config.

import { LanePool, serveLane, type LaneHold } from '@gmitch215/folio/workers';
import {
	disabled,
	factory,
	opcacheIni,
	romFiles,
	shims,
	SiteDurableObject,
	wasm
} from 'buildsmith-proof-interp';
import { DurableObject } from 'cloudflare:workers';
import { defaultLimits } from '../../src/archive/limits';
import { drupalCarryRoots, ROM_DATABASE } from '../../src/cms/drupal/install';
import { stockProject } from '../../src/cms/drupal/project/build';
import type { Digest } from '../../src/core/hash';
import type { Policy, ProvisionRequest, TreeEntry } from '../../src/core/types';
import { plan } from '../../src/engine/plan';
import { run } from '../../src/engine/run';
import { workerBudget } from '../../src/hosts/cloudflare/budget';
import { createDoBlobStore, createDoTreeStore } from '../../src/hosts/cloudflare/do';
import { workerFetch } from '../../src/hosts/cloudflare/fetch';
import {
	createUnpackStore,
	laneUnpacker,
	unpackTasks,
	type LaneUnpacker,
	type UnpackBatch
} from '../../src/hosts/cloudflare/unpack';
import { createWasmRunner, type PhpInterpreter } from '../../src/php/runner';
import { phpWasmInterpreter } from '../../src/php/wasm';
import { createTreeOverBlobs } from '../../src/storage/blob-helpers';
import { putBytes, readBytes } from '../../src/storage/cas';
import { openDbExporter } from '../../src/storage/sqlite-dump';

const LANES = 8;

interface Env {
	PROOF: DurableObjectNamespace<ProofObject>;
	UNPACK: DurableObjectNamespace<UnpackLane>;
	/** Set on a deployed run, so a stranger cannot start a build. */
	TOKEN?: string;
}

type Line = (record: Record<string, unknown>) => void | Promise<void>;

const ROM_DIR = 'web/modules/contrib/cfw_do_sqlite';

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === '/health') return new Response('ok');
		if (env.TOKEN && url.searchParams.get('token') !== env.TOKEN) {
			return new Response('forbidden', { status: 403 });
		}
		const name = url.searchParams.get('id') ?? 'proof';
		return env.PROOF.get(env.PROOF.idFromName(name)).fetch(request);
	}
};

/** One lane: it downloads and unpacks packages and sends their files back in batches. */
export class UnpackLane extends DurableObject<Env> {
	work(coordinator: string) {
		const stub = this.env.PROOF.get(this.env.PROOF.idFromName(coordinator));
		const tasks = unpackTasks({
			send: (batch) => stub.unpackBatch(batch),
			report: (name, downloaded) => stub.unpackReport(name, downloaded),
			limits: defaultLimits(workerBudget),
			fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
				workerFetch(input, init)) as typeof fetch
		});
		return serveLane(tasks).work(stub as never);
	}
}

export class ProofObject extends DurableObject<Env> {
	private pool: LanePool | null = null;
	private receive: ((batch: UnpackBatch) => Promise<number>) | null = null;
	private unpacker: LaneUnpacker | null = null;
	private say: Line | null = null;

	claim() {
		return this.pool!.claim();
	}

	complete(id: string, attempt: number, result: string | Uint8Array) {
		if (typeof result === 'string') {
			const row = JSON.parse(result);
			this.say?.({ stage: 'unpacked', ...row });
			this.unpacker?.note({ name: row.name, done: true });
		}
		return this.pool!.complete(id, attempt, result);
	}

	fail(id: string, attempt: number, error: string) {
		this.say?.({ stage: 'lane-failed', id, attempt, error: error.slice(0, 300) });
		return this.pool!.fail(id, attempt, error);
	}

	renew(holds: LaneHold[]) {
		return this.pool!.renew(holds);
	}

	unpackBatch(batch: UnpackBatch) {
		this.unpacker?.note({ name: batch.archive, files: batch.files.length });
		return this.receive!(batch);
	}

	unpackReport(name: string, downloaded: number) {
		this.unpacker?.note({ name, downloaded });
	}

	override async fetch(request: Request): Promise<Response> {
		if (new URL(request.url).pathname === '/do-store') {
			return Response.json(await this.doStore().catch((error) => ({ error: String(error) })));
		}
		if (new URL(request.url).pathname === '/bundle') {
			const held = this.bundle
				? await createDoBlobStore(this.ctx.storage.sql).get(this.bundle as Digest)
				: null;
			return held ? new Response(held) : new Response('no bundle', { status: 404 });
		}
		const stream = new IdentityTransformStream();
		const writer = stream.writable.getWriter();
		const encoder = new TextEncoder();
		let n = 0;
		const line: Line = (record) => {
			const text = JSON.stringify({ n: ++n, ...record });
			console.log(text);
			return writer.write(encoder.encode(`${text}\n`));
		};
		this.say = line;
		const name = new URL(request.url).searchParams.get('id') ?? 'proof';
		const lanes = new URL(request.url).searchParams.get('lanes') !== '0';
		this.ctx.waitUntil(
			this.provision(line, name, lanes)
				.catch((error) => line({ crashed: String(error?.stack ?? error) }))
				.finally(() => writer.close())
		);
		// a text response is compressed and held back; an event stream is not
		return new Response(stream.readable, {
			headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }
		});
	}

	/** The DO blob and tree stores against real ctx.storage.sql, across chunk boundaries. */
	private async doStore() {
		const sql = this.ctx.storage.sql;
		const blobs = createDoBlobStore(sql);
		const bytes = new Uint8Array(2.5 * 1024 * 1024).map((_, i) => i % 251);
		const digest = await putBytes(blobs, bytes);
		const whole = await readBytes(blobs, digest);
		const offset = 1024 * 1024 - 10;
		const range = new Uint8Array(
			await new Response((await blobs.get(digest, { offset, length: 20 }))!).arrayBuffer()
		);
		const trees = createDoTreeStore(sql);
		const entries: TreeEntry[] = Array.from({ length: 20_000 }, (_, i) => ({
			path: `dir/file-${i}.txt`,
			mode: '100644',
			size: bytes.byteLength,
			digest
		}));
		const tree = await trees.put(entries);
		const back = await trees.get(tree.digest);
		await blobs.delete!(digest);
		return {
			whole: whole!.length === bytes.length && whole!.every((b, i) => b === bytes[i]),
			range: range.every((b, i) => b === bytes[offset + i]) && range.length === 20,
			treeEntries: back?.entries.length ?? null,
			deleted: (await blobs.has(digest)) === false
		};
	}

	private async provision(line: Line, name: string, lanes: boolean): Promise<void> {
		// flushes what is still unconfirmed, so no storage commit waits out a blocking call; the
		// clock also moves on it, which gives the times
		const settle = async (stage: string) => {
			await this.ctx.storage.sync();
			await scheduler.wait(1);
			await line({ stage, at: Date.now() });
		};
		const counts = {
			fetch: { requests: 0, hosts: {} as Record<string, number> },
			sql: {
				statements: 0,
				transactions: 0,
				rolledBack: 0,
				maxBinds: 0,
				maxStatementLength: 0,
				refusals: {} as Record<string, { count: number; sql: string }>
			}
		};

		const real = this.ctx.storage.sql;
		const sql = {
			exec(query: string, ...bindings: unknown[]) {
				const stats = counts.sql;
				// written from inside the synchronous install, to see whether it reaches the client
				if (++stats.statements % 10_000 === 0) {
					line({ stage: 'installing', statements: stats.statements });
				}
				stats.maxBinds = Math.max(stats.maxBinds, bindings.length);
				stats.maxStatementLength = Math.max(stats.maxStatementLength, query.length);
				try {
					return real.exec(query, ...bindings);
				} catch (error) {
					const key = String((error as Error).message ?? error).slice(0, 200);
					(stats.refusals[key] ??= { count: 0, sql: query.slice(0, 300) }).count++;
					throw error;
				}
			},
			get databaseSize() {
				return real.databaseSize;
			}
		};
		const transactionSync = <T>(work: () => T): T => {
			counts.sql.transactions++;
			try {
				return this.ctx.storage.transactionSync(work);
			} catch (error) {
				counts.sql.rolledBack++;
				throw error;
			}
		};
		// in the object's own sqlite, so no file costs a network call
		const blobs = createDoBlobStore(real);
		const trees = createTreeOverBlobs(blobs);
		const site = new SiteDurableObject(
			{
				id: this.ctx.id,
				storage: { sql, transactionSync },
				blockConcurrencyWhile: (work: () => Promise<unknown>) =>
					this.ctx.blockConcurrencyWhile(work)
			},
			{}
		);

		let boots = 0;
		let memory: WebAssembly.Memory | undefined;
		let initialLinearBytes = 0;
		let mountedBytes = 0;
		let mountedFiles = 0;
		let output = '';
		// counted since the last slice, and reported with it
		let readCalls = 0;
		let readBytes = 0;
		let sqlAtSlice = 0;
		const inner = phpWasmInterpreter({
			factory,
			wasm,
			shims,
			slicePolls: 4_000_000,
			readSync: (entry) => {
				const bytes = blobs.getSync(entry.digest!)!;
				readCalls++;
				readBytes += bytes.byteLength;
				return bytes;
			},
			ini: [
				...opcacheIni(),
				`disable_functions=${disabled.join(',')}`,
				'session.upload_progress.enabled=0',
				'file_uploads=0',
				'expose_php=0',
				'allow_url_include=0',
				'fatal_error_backtraces=0'
			],
			imports: (imports) => {
				memory = (imports.env as { memory?: WebAssembly.Memory }).memory;
				initialLinearBytes = memory?.buffer.byteLength ?? 0;
			},
			setup: (booted) => {
				site.installBridge(booted as unknown as Record<string, unknown>);
			}
		});
		// no extra await around boot or run, so the runner's deadline race is left as it is
		const interpreter: PhpInterpreter = {
			capabilities: inner.capabilities,
			async boot(bootPlan, prelude) {
				boots++;
				mountedFiles = bootPlan.mount.files.length;
				mountedBytes = bootPlan.mount.files.reduce((sum, file) => sum + file.size, 0);
				line({ stage: 'boot', files: mountedFiles, bytes: mountedBytes });
				await settle('before-mount');
				const session = await inner.boot(bootPlan, prelude);
				line({ stage: 'mounted', linearBytes: memory?.buffer.byteLength ?? null });
				return {
					...session,
					async run(...args) {
						await settle('before-php');
						const result = await session.run(...args);
						output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
						line({
							stage: 'php-finished',
							exit: result.exit,
							linearBytes: memory?.buffer.byteLength ?? null,
							slice: {
								readCalls,
								readBytes,
								sql: counts.sql.statements - sqlAtSlice
							}
						});
						readCalls = 0;
						readBytes = 0;
						sqlAtSlice = counts.sql.statements;
						await settle('after-php');
						return result;
					}
				};
			}
		};

		const policy: Policy = {
			lock: 'prefer',
			objective: 'latency',
			compression: { mode: 'none' },
			trustScope: 'workerd-proof',
			budget: workerBudget
		};
		const unpackStore = createUnpackStore(real, blobs);
		this.receive = (batch) => unpackStore.receive(batch);
		this.pool = new LanePool(real, {
			width: LANES,
			// a lane unpacking drupal core holds its claim longer than the default 15 s
			leaseMs: 60_000,
			// buildsmith_ prefix: openDbExporter leaves these tables out of the exported site
			table: 'buildsmith_lane_tasks',
			flush: () => this.ctx.storage.sync(),
			transport: {
				work: (lane) =>
					this.env.UNPACK.get(this.env.UNPACK.idFromName(`lane-${lane}`)).work(name)
			}
		});
		const unpacker = laneUnpacker({ pool: this.pool, store: unpackStore, scope: name });
		this.unpacker = unpacker;
		const runner = createWasmRunner({
			interpreter,
			host: { blobs, trees },
			clock: Date.now,
			sliceMs: 60 * 60_000,
			carryRoots: drupalCarryRoots('web')
		});
		const host = {
			fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
				line({ stage: 'fetch', request: ++counts.fetch.requests });
				const target = new URL(input instanceof Request ? input.url : input).host;
				counts.fetch.hosts[target] = (counts.fetch.hosts[target] ?? 0) + 1;
				return workerFetch(input, init);
			}) as typeof fetch,
			blobs,
			trees,
			credentials: { lease: async () => null },
			clock: Date.now,
			runner,
			// lanes=0 leaves the lanes out, so the install downloads and extracts in this object
			unpacker: lanes ? unpacker : undefined,
			drupalDatabase: ROM_DATABASE
		};

		// a stock project takes no source and so no extra module; this tree is the same
		// composer.json and lock with the rom driver where composer would put it
		const project = stockProject();
		const files: [string, string][] = [
			['composer.json', `${JSON.stringify(project.composerJson, null, 4)}\n`],
			['composer.lock', project.lock!],
			...Object.entries(romFiles).map(([path, text]): [string, string] => [
				`${ROM_DIR}/${path}`,
				text
			])
		];
		const entries: TreeEntry[] = [];
		for (const [path, text] of files) {
			const bytes = new TextEncoder().encode(text);
			entries.push({
				path,
				mode: '100644',
				size: bytes.byteLength,
				digest: await putBytes(blobs, bytes)
			});
		}
		const source = await trees.put(entries);

		const request: ProvisionRequest = {
			kind: 'provision',
			source: { kind: 'tree', digest: source.digest },
			cms: { name: 'drupal', version: '11.4.15' },
			profile: 'standard',
			target: { os: 'any', arch: 'any', runtime: { name: 'php', version: '8.5.12' } },
			input: { site: { name: 'workerd proof' } }
		};
		line({ stage: 'source-tree', files: entries.length });
		const sealed = await plan(request, { host, policy });
		line({ stage: 'planned', tasks: sealed.tasks.map((t) => t.id) });
		const receipt = await run(sealed, host, {
			onEvent: async (event) => {
				await line({
					event: event.message.slice(0, 200),
					task: event.task,
					progress: event.progress,
					step: event.step,
					sub: event.sub,
					severity: event.severity,
					fetches: counts.fetch.requests
				});
				await scheduler.wait(50);
			}
		});

		const count = (query: string): number | string => {
			try {
				return real.exec(query).toArray()[0]!.n as number;
			} catch (error) {
				return String((error as Error).message);
			}
		};
		line({
			row: {
				outcome: receipt.outcome,
				error: receipt.error ? String(receipt.error.message).slice(-3000) : null,
				stage: receipt.error?.stage ?? null,
				packages: receipt.selected?.length ?? null,
				relaxations: receipt.relaxations?.length ?? null,
				remaining: receipt.remaining ?? null,
				tables: count(
					"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'"
				),
				users: count('SELECT COUNT(*) AS n FROM users'),
				configRows: count('SELECT COUNT(*) AS n FROM config'),
				routes: count('SELECT COUNT(*) AS n FROM router'),
				databaseBytes: real.databaseSize,
				receiptTimings: receipt.timings,
				boots,
				mountedFiles,
				mountedBytes,
				initialLinearBytes,
				linearBytes: memory?.buffer.byteLength ?? null,
				counts,
				phpTail: receipt.outcome === 'complete' ? null : output.trim().slice(-3000)
			}
		});

		// the site leaves the object as a bundle, its sql read from this object's own database
		if (receipt.outcome !== 'complete') return;
		const withExporter = { ...host, exporter: openDbExporter(real) };
		const exporting = await plan(
			{
				kind: 'export',
				format: 'dftb1',
				tree: receipt.tree!,
				input: {
					entryId: 'workerd-proof',
					commit: '0'.repeat(40),
					phpVersion: '8.5.12',
					buildSeconds: 0,
					filesRoot: 'web/sites/default/files'
				}
			},
			{ host: withExporter, policy }
		);
		const exported = await run(exporting, withExporter);
		this.bundle = exported.bundle ?? null;
		line({ stage: 'exported', outcome: exported.outcome, error: exported.error?.message });
	}

	private bundle: string | null = null;
}
