import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { configDigest, settingsDigest, type ConfigRow } from '../../bake/image';
import type { FetchLike } from '../../bake/payload';
import { liftPages, migrateSite, prefillJson, prefillPaths } from '../../bake/prefill';
import { fetchSpool, spoolPaths, spoolVersion, staleSpoolVersions } from '../../bake/spool';
import type { Cms } from './bake-runtime';

const CLAIMED_NAME = 'Baked Site';
const BOOT_VARS = ['RECONCILE:0', 'BOOT_IMAGE_BAKE:1'];
const BOOT_TIMEOUT_MS = 180_000;
// a claim's 503 rebuild answered in 7 to 11 s on the worker's own runs, so a shorter limit retries a healthy claim
const CLAIM_REQUEST_MS = 30_000;
const CLAIM_RETRY_MS = 2_000;
const CLAIM_ATTEMPTS = 30;
// local workerd has no cpu limit, so a spinning claim holds its server until it is killed
const CLAIM_SILENT = 2;
const CLAIM_BOOTS = 4;
// a request that is still unanswered after this long is a hang, not a slow step
const REQUEST_MS = 5 * 60_000;
// SIGTERM gets this long before the whole wrangler process group is SIGKILLed
const STOP_GRACE_MS = 10_000;
const DEFAULT_PORT = 8801;
const PREFILL_SITE = 'bake';
const CAPTURE_PATHS = '/,/user/login';
const INTERPRETER = '.interp/php8.5.unified.wasm';
// copied from the worker's src/wordpress/image.ts and scripts/bake/boot-image.ts; its own bootimage check guards drift
const WORDPRESS_BAKE_ORIGIN = 'http://bake.invalid';
const WORDPRESS_VARS = [
	'CMS:wordpress',
	'SQL_CHUNK_PREFIX:wordpress/sql',
	'HEAP_SNAPSHOT:0',
	'BOOT_IMAGE:0',
	`SITE_ORIGIN:${WORDPRESS_BAKE_ORIGIN}`
];
const WORDPRESS_IMAGE_FACTS = { prefix: 'wp_', installed: true, constants: [] };

/** @internal how a worker boots and how a request leaves; a spec swaps both, so no wrangler runs */
export interface BootSeam {
	boot<T>(state: string, vars: readonly string[], run: (base: string) => Promise<T>): Promise<T>;
	fetch: FetchLike;
}

export interface BookedOptions {
	cms: Cms;
	/** each boot runs alone, so one port serves all of them */
	port?: number;
	log?: (line: string) => void;
	/** @internal */
	seam?: BootSeam;
}

export interface BookedResult {
	/** the files written, relative to `assets/` */
	written: string[];
	/** the bake-runtime OWNED entries this step produces */
	owned: { path: string; dir?: boolean }[];
	/** artifacts that were not baked, with the reason; the paged image is optional, as in the worker */
	skipped: { artifact: string; reason: string }[];
	boots: number;
	stages: { stage: string; wallMs: number }[];
}

type Heap = {
	index: { context: string; handles: unknown[]; chunks: { file: string }[] } & Record<
		string,
		unknown
	>;
	files: Map<string, Uint8Array>;
};

/**
 * Boots the worker in `worker` with `wrangler dev` and bakes what only a running worker can make:
 * the spool page scripts, `assets/prefill.json` and the boot images under `assets/bootimage/`.
 *
 * The worker must already be hydrated: node_modules, `.interp`, and for Drupal the pack, the
 * migration chunks and `config/prefill.yml`. Every boot is its own `wrangler dev` process. The
 * processes of one capture share a `--persist-to` state, which is how a claimed site carries over.
 *
 * @throws when a required artifact cannot be produced; the paged image goes to `skipped` instead
 */
export async function bakeBooted(worker: string, opts: BookedOptions): Promise<BookedResult> {
	const log = opts.log ?? ((line: string) => console.log(line));
	const port = opts.port ?? DEFAULT_PORT;
	const base: BootSeam = opts.seam ?? {
		boot: (state, vars, run) => withWorker(worker, state, vars, port, run),
		fetch
	};
	const result: BookedResult = {
		written: [],
		owned: [{ path: 'assets/spool-sw.js' }, { path: 'assets/.spool', dir: true }],
		skipped: [],
		boots: 0,
		stages: []
	};
	const seam: BootSeam = {
		fetch: base.fetch,
		boot: (state, vars, run) => {
			result.boots++;
			return base.boot(state, vars, run);
		}
	};
	const stage = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
		const started = performance.now();
		try {
			return await run();
		} finally {
			result.stages.push({ stage: name, wallMs: Math.round(performance.now() - started) });
		}
	};
	const assets = join(worker, 'assets');
	const version = spoolVersion(
		readFileSync(join(worker, 'node_modules/@drupflare/spool/package.json'), 'utf8')
	);
	const spool = spoolPaths(version);

	if (opts.cms !== 'drupal') {
		const files = await stage('spool', () =>
			scratch('spool', (state) =>
				seam.boot(state, [], (origin) => fetchSpool(origin, spool, seam.fetch))
			)
		);
		result.written.push(...writeSpool(assets, version, files));
		if (opts.cms === 'wordpress') {
			result.owned.push({ path: 'assets/bootimage', dir: true });
			const captured = await stage('wordpress', () =>
				captureVariant(
					seam,
					{
						site: 'bootimage-wordpress',
						op: 'bootimage',
						claim: false,
						vars: [...BOOT_VARS, ...WORDPRESS_VARS]
					},
					log
				)
			);
			checkCapture(worker, 'wordpress', captured.index);
			const fields = {
				interpreter: interpreterDigest(worker),
				tree: wordpressTreeDigest(worker)
			};
			result.written.push(...publish(assets, 'bootimage/wordpress', captured, fields, log));
		}
		return result;
	}

	result.owned.push({ path: 'assets/prefill.json' }, { path: 'assets/bootimage', dir: true });
	const paged = await stage('paged', () =>
		captureVariant(
			seam,
			{ site: 'pagedimage', op: 'pagedimage', claim: false, vars: BOOT_VARS },
			log
		)
	).catch((cause: unknown) => {
		const reason = (cause as Error).message.split('\n')[0] ?? String(cause);
		log(`paged: not baked (${reason})`);
		result.skipped.push({ artifact: 'bootimage/paged', reason });
		return undefined;
	});
	if (paged) result.written.push(...publish(assets, 'bootimage/paged', paged, {}, log));

	const interpreter = interpreterDigest(worker);
	for (const variant of ['pack', 'claimed'] as const) {
		const captured = await stage(variant, () =>
			captureVariant(
				seam,
				{
					site: `bootimage-${variant}`,
					op: 'bootimage',
					claim: variant === 'claimed',
					vars: BOOT_VARS
				},
				log
			)
		);
		checkCapture(worker, variant, captured.index);
		result.written.push(
			...publish(assets, `bootimage/${variant}`, captured, { interpreter }, log)
		);
	}

	const lifted = await stage('prefill', () =>
		scratch('prefill', (state) =>
			seam.boot(state, [], async (origin) => {
				const paths = prefillPaths(
					readFileSync(join(worker, 'config/prefill.yml'), 'utf8')
				);
				await migrateSite(origin, PREFILL_SITE, seam.fetch);
				const pages = await liftPages(origin, PREFILL_SITE, paths, seam.fetch);
				const files = await fetchSpool(origin, spool, seam.fetch);
				return { pages, files };
			})
		)
	);
	writeFileSync(join(assets, 'prefill.json'), prefillJson(lifted.pages));
	result.written.push('prefill.json');
	result.written.push(...writeSpool(assets, version, lifted.files));
	return result;
}

/** a fresh state directory for one boot or a chain of them, removed afterwards */
async function scratch<T>(name: string, run: (state: string) => Promise<T>): Promise<T> {
	const state = mkdtempSync(join(tmpdir(), `buildsmith-${name}-`));
	try {
		return await run(state);
	} finally {
		rmSync(state, { recursive: true, force: true });
	}
}

/**
 * One capture: a migration in one process, an optional claim in a second, and the heap read in the
 * last. The site name carries a timestamp so an earlier bake's objects in the same state never answer.
 * @internal exported so a driver can repeat one capture on a fixed image set
 */
export async function captureVariant(
	seam: BootSeam,
	plan: { site: string; op: 'bootimage' | 'pagedimage'; claim: boolean; vars: readonly string[] },
	log: (line: string) => void,
	pace: { requestMs: number; claim?: { timeoutMs: number; retryMs: number } } = {
		requestMs: REQUEST_MS
	}
): Promise<Heap> {
	const site = `${plan.site}-${Date.now().toString(36)}`;
	const headers = { Host: `${site}.localhost` };
	let stuck = false;
	const capture = () =>
		scratch(plan.site, async (state) => {
			await seam.boot(state, plan.vars, (origin) =>
				answering('migrate', pace.requestMs, async (signal) => {
					const res = await seam.fetch(`${origin}/migrate?all=1&prefill=0`, {
						headers,
						signal
					});
					if (!res.ok) throw new Error(`migrate answered ${res.status}`);
				})
			);
			if (plan.claim) {
				await seam.boot(state, plan.vars, async (origin) => {
					try {
						await postFirstrun(
							origin,
							headers,
							seam.fetch,
							{ siteName: CLAIMED_NAME },
							pace.claim
						);
					} catch (cause) {
						stuck = cause instanceof NoAnswer;
						throw cause;
					}
				});
			}
			const scope = plan.claim ? '&scope=reset' : '';
			return seam.boot(state, plan.vars, async (origin) => {
				const text = await answering('capture', pace.requestMs, async (signal) => {
					const res = await seam.fetch(
						`${origin}/heap?op=${plan.op}&paths=${encodeURIComponent(CAPTURE_PATHS)}${scope}`,
						{ headers, signal }
					);
					const body = await res.text();
					if (!res.ok)
						throw new Error(`capture answered ${res.status}: ${body.slice(0, 300)}`);
					return body;
				});
				const body = JSON.parse(text) as {
					index: Heap['index'];
					rendered: { path: string; filled?: string }[];
				};
				for (const page of body.rendered) {
					log(`${plan.site}: rendered ${page.path}: ${page.filled ?? 'no page stored'}`);
				}
				const files = new Map<string, Uint8Array>();
				for (const chunk of body.index.chunks) {
					if (!/^[\w.-]+$/.test(chunk.file))
						throw new Error(`bad chunk name ${chunk.file}`);
					const bytes = await answering('capture', pace.requestMs, async (signal) => {
						const part = await seam.fetch(
							`${origin}/heap?op=${plan.op}&file=${chunk.file}`,
							{
								headers,
								signal
							}
						);
						if (!part.ok) throw new Error(`${chunk.file} answered ${part.status}`);
						return new Uint8Array(await part.arrayBuffer());
					});
					files.set(chunk.file, bytes);
				}
				return { index: body.index, files };
			});
		});
	for (let boot = 1; ; boot++) {
		stuck = false;
		try {
			return await capture();
		} catch (cause) {
			if (!stuck || boot >= CLAIM_BOOTS) throw cause;
			log(
				`${plan.site}: the claim stopped answering; starting over (${boot + 1}/${CLAIM_BOOTS})`
			);
		}
	}
}

/** one request under its own limit; past it, the request fails and names the step it was in */
async function answering<T>(
	step: string,
	requestMs: number,
	call: (signal: AbortSignal) => Promise<T>
): Promise<T> {
	try {
		return await within(requestMs, call);
	} catch (cause) {
		if (cause instanceof NoAnswer) throw new Error(`${step}: ${cause.message}`);
		throw cause;
	}
}

/** a request that has not settled at `requestMs` fails, and the fetch under it is aborted */
class NoAnswer extends Error {}

/**
 * races a request against its limit itself: an abort alone does not settle every fetch against a
 * wedged server, so the limit cannot depend on the fetch returning
 */
async function within<T>(requestMs: number, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new NoAnswer(`no answer within ${requestMs} ms`));
		}, requestMs);
	});
	try {
		return await Promise.race([call(controller.signal), expired]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * the worker's claim, retried while the object is still rebuilding its container; one request that
 * outlasts its timeout is retried, and two in a row mean the server is stuck
 * @internal
 */
export async function postFirstrun(
	origin: string,
	headers: Record<string, string>,
	fetcher: FetchLike,
	body: Record<string, string>,
	pace = { timeoutMs: CLAIM_REQUEST_MS, retryMs: CLAIM_RETRY_MS }
): Promise<void> {
	let silent = 0;
	for (let attempt = 0; ; attempt++) {
		let status = 0;
		let text = '';
		try {
			const answer = await within(pace.timeoutMs, async (signal) => {
				const claimed = await fetcher(`${origin}/firstrun`, {
					method: 'POST',
					headers: { ...headers, 'content-type': 'application/json' },
					body: JSON.stringify(body),
					signal
				});
				return {
					ok: claimed.ok,
					status: claimed.status,
					text: claimed.ok ? '' : await claimed.text()
				};
			});
			if (answer.ok) return;
			silent = 0;
			status = answer.status;
			text = answer.text;
		} catch (cause) {
			if (!(cause instanceof NoAnswer)) throw cause;
			if (++silent >= CLAIM_SILENT) throw new NoAnswer(`firstrun: ${cause.message}`);
			await new Promise((resolve) => setTimeout(resolve, pace.retryMs));
			continue;
		}
		const busy = ['rebuilding', 'busy', 'migrating'].some((word) => text.includes(word));
		if (status !== 503 || !busy || attempt >= CLAIM_ATTEMPTS) {
			throw new Error(`firstrun answered ${status}: ${text}`);
		}
		await new Promise((resolve) => setTimeout(resolve, pace.retryMs));
	}
}

/** a capture must be keyed the way its variant is, and name a handle */
function checkCapture(
	worker: string,
	variant: 'pack' | 'claimed' | 'wordpress',
	index: Heap['index']
): void {
	if (index.handles.length === 0) throw new Error(`${variant}: the capture named no handle`);
	if (variant === 'wordpress') {
		const digest = settingsDigest(WORDPRESS_IMAGE_FACTS);
		if (!index.context.split('|').includes(`config=${digest}`)) {
			throw new Error(`the bake site's WordPress config is not ${digest}: ${index.context}`);
		}
		return;
	}
	if (variant === 'claimed') {
		if (!index.context.includes('config=reset')) {
			throw new Error(`a claimed image has to be keyed without a digest: ${index.context}`);
		}
		return;
	}
	const config = /(?:^|\|)config=([0-9a-f]+)(?:\||$)/.exec(index.context)?.[1];
	const expected = chunkConfigDigest(join(worker, 'assets/drupal-sql'));
	if (config !== expected) {
		throw new Error(
			`the bake site's config digest is ${config}, the migration chunks' is ${expected}`
		);
	}
}

/** The config digest the bake site must reach: the rows its migration chunks replay to. */
function chunkConfigDigest(dir: string): string {
	const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {
		chunks: { file: string }[];
	};
	const db = new DatabaseSync(':memory:');
	try {
		for (const meta of manifest.chunks) {
			const chunk = JSON.parse(readFileSync(join(dir, meta.file), 'utf8')) as {
				statements: { s: string; p: unknown[] }[];
			};
			for (const st of chunk.statements) db.prepare(st.s).run(...st.p.map(decodeParam));
		}
		const rows = db
			.prepare('SELECT collection, name, data FROM config ORDER BY collection, name')
			.all() as unknown as ConfigRow[];
		return configDigest(rows);
	} finally {
		db.close();
	}
}

/** the tagged forms JSON cannot carry: `$b64` is a blob, `$i` a 64-bit integer */
function decodeParam(value: unknown): SQLInputValue {
	if (value === null || typeof value !== 'object') return value as SQLInputValue;
	if ('$b64' in value) return Buffer.from((value as { $b64: string }).$b64, 'base64');
	return BigInt((value as { $i: string }).$i);
}

function interpreterDigest(worker: string): string {
	return createHash('sha256')
		.update(readFileSync(join(worker, INTERPRETER)))
		.digest('hex');
}

/** the packed WordPress tree's index, cut to the 32 characters an image's `tree` field holds */
function wordpressTreeDigest(worker: string): string {
	return createHash('sha256')
		.update(readFileSync(join(worker, 'assets/wordpress/pf/core.pf.json')))
		.digest('hex')
		.slice(0, 32);
}

/** writes an image's files and index, after removing the earlier ones in its directory */
function publish(
	assets: string,
	dir: string,
	captured: Heap,
	fields: Record<string, string>,
	log: (line: string) => void
): string[] {
	const target = join(assets, dir);
	mkdirSync(target, { recursive: true });
	for (const name of readdirSync(target)) {
		if (/\.bin$|^index\.json$/.test(name)) rmSync(join(target, name));
	}
	const written: string[] = [];
	for (const [name, bytes] of captured.files) {
		writeFileSync(join(target, name), bytes);
		written.push(`${dir}/${name}`);
	}
	writeFileSync(join(target, 'index.json'), JSON.stringify({ ...captured.index, ...fields }));
	written.push(`${dir}/index.json`);
	log(`${dir}: ${captured.files.size} files, context ${captured.index.context}`);
	return written;
}

/** writes the spool files and removes the page scripts of any other library version */
function writeSpool(assets: string, version: string, files: Map<string, Uint8Array>): string[] {
	const dir = join(assets, '.spool');
	for (const name of staleSpoolVersions(listOrEmpty(dir), encodeURIComponent(version))) {
		rmSync(join(dir, name), { recursive: true, force: true });
	}
	const written: string[] = [];
	for (const [path, bytes] of files) {
		const file = join(assets, path);
		mkdirSync(join(file, '..'), { recursive: true });
		writeFileSync(file, bytes);
		written.push(path.slice(1));
	}
	return written;
}

function listOrEmpty(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

/**
 * Starts `wrangler dev` in `worker`, runs `run` against it, and stops it. The reentry flag skips the
 * hydrate build command, as the worker's own boot does.
 * @internal exported so a driver can run one boot on a fixed image set
 */
export async function withWorker<T>(
	worker: string,
	state: string,
	vars: readonly string[],
	port: number,
	run: (base: string) => Promise<T>
): Promise<T> {
	const child = spawn(
		'./node_modules/.bin/wrangler',
		[
			'dev',
			'--local',
			'--port',
			String(port),
			'--var',
			'PW_DIAGNOSTICS:1',
			...vars.flatMap((v) => ['--var', v]),
			'--persist-to',
			state
		],
		{
			cwd: worker,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, DRUPFLARE_HYDRATING: '1' },
			// its own group, so the workerd processes wrangler starts can be stopped with it
			detached: true
		}
	);
	let output = '';
	const tee = (chunk: Buffer) => {
		output += chunk.toString();
	};
	child.stdout?.on('data', tee);
	child.stderr?.on('data', tee);
	const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
	try {
		const origin = await waitReady(child, port);
		return await run(origin);
	} catch (cause) {
		const tail = output.split('\n').slice(-30).join('\n');
		throw new Error(`${(cause as Error).message}\n--- wrangler output ---\n${tail}`);
	} finally {
		await stopGroup(child, exited);
	}
}

/**
 * SIGTERM to the process group, then SIGKILL to it after the grace period, whether or not wrangler
 * exited; a workerd that outlives its wrangler would hold the port for the next boot.
 * @internal
 */
export async function stopGroup(
	child: ChildProcess,
	exited: Promise<void>,
	graceMs = STOP_GRACE_MS
): Promise<void> {
	signalGroup(child, 'SIGTERM');
	let timer: NodeJS.Timeout | undefined;
	await Promise.race([
		exited,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, graceMs);
		})
	]);
	clearTimeout(timer);
	signalGroup(child, 'SIGKILL');
	await exited;
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined) return;
	try {
		process.kill(-child.pid, signal);
	} catch {
		/* the group is already gone */
	}
}

/** polls a static path, which does not boot the site's fallback object, until the server answers */
async function waitReady(child: ChildProcess, port: number): Promise<string> {
	const origin = `http://127.0.0.1:${port}`;
	const started = Date.now();
	for (;;) {
		if (child.exitCode !== null) throw new Error(`wrangler dev exited with ${child.exitCode}`);
		try {
			await within(2_000, (signal) => fetch(`${origin}/robots.txt`, { signal }));
			return origin;
		} catch {
			/* not up yet */
		}
		if (Date.now() - started > BOOT_TIMEOUT_MS) {
			throw new Error(`wrangler dev did not answer ${origin} in ${BOOT_TIMEOUT_MS} ms`);
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
}
