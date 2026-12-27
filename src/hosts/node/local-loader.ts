/// <reference types="node" />
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BuildsmithError } from '../../core/errors';
import type { IsolateCode, IsolateLoader, IsolateModule } from '../../vite/types';
import { ISOLATE_WORK } from '../isolate/bundle';

/** Options for {@link createLocalLoader}. */
export interface LocalLoaderOptions {
	/** Directory that holds one temp directory per isolate. Default the OS temp directory. */
	tmpRoot?: string;
}

// The reply goes to a file, not stdout, and the process exits in the same turn that writes it,
// so job code that prints a fake reply cannot be read as one.
const HOST = `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, main] = process.argv.slice(2);
let text = '';
for await (const chunk of process.stdin) text += chunk;
const body = JSON.parse(text);
body.root = join(dir, 'bundle');
body.work = join(dir, 'work');
body.out = join(dir, 'out');
const { default: app } = await import(pathToFileURL(main).href);
const response = await app.fetch(new Request('http://isolate.invalid/run', {
	method: 'POST',
	body: JSON.stringify(body)
}));
writeFileSync(join(dir, 'reply.json'), await response.text());
process.exit(0);
`;

/**
 * Refuses a null `globalOutbound` unless the Node that runs the child gates the network. Node 25
 * and later deny sockets under `--permission` when `--allow-net` is absent; older Node does not
 * gate them, so the isolate would reach the network with no restriction.
 *
 * @internal
 */
export function assertNetworkGate(flags: ReadonlySet<string>): void {
	if (flags.has('--allow-net')) return;
	throw new BuildsmithError(
		'UnsupportedFeature',
		'the local loader cannot keep a job off the network on this Node',
		{ stage: 'execute', remedy: 'run on Node 25 or newer, where --permission denies sockets' }
	);
}

/** The Node that runs a child isolate: its path and the flags it accepts. */
interface ChildNode {
	execPath: string;
	flags: ReadonlySet<string>;
}

/**
 * The current process, or under Bun the `node` on PATH: Bun ignores `--permission`, so a Bun child
 * could read the whole disk.
 *
 * @internal
 */
export function childNode(
	versions: object = process.versions,
	probe: () => string = probeNode
): ChildNode {
	if (!('bun' in versions)) {
		return { execPath: process.execPath, flags: process.allowedNodeEnvironmentFlags };
	}
	try {
		const [execPath, isBun, flags] = JSON.parse(probe()) as [string, boolean, string[]];
		// `bun --bun` puts a node shim on PATH that is Bun again
		if (!isBun) return { execPath, flags: new Set(flags) };
	} catch {
		// no node to run
	}
	throw new BuildsmithError(
		'UnsupportedFeature',
		'the local loader needs Node to sandbox a job, because Bun ignores --permission',
		{ stage: 'execute', remedy: 'install Node 25 or newer on PATH' }
	);
}

function probeNode(): string {
	const script =
		'JSON.stringify([process.execPath, "bun" in process.versions, [...process.allowedNodeEnvironmentFlags]])';
	return execFileSync('node', ['-p', script], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'ignore']
	});
}

/**
 * An {@link IsolateLoader} that runs each isolate as a child `node` process under
 * `--permission`, with reads and writes limited to the isolate's temp directory and an empty
 * environment. It is for drangler and local runs, not for a site. It needs Node 25 or newer, where
 * `--permission` denies the network, and `load` throws on older Node. Under Bun the child is the
 * `node` on PATH. Memory and threads are not limited, and `cpuMs` is a wall-clock kill. `file:///bundle/`
 * in the bundle's code points at the temp directory, so `import.meta.url` reads back the same
 * files a Worker reads from `/bundle`.
 */
export function createLocalLoader(options: LocalLoaderOptions = {}): IsolateLoader {
	const tmpRoot = options.tmpRoot ?? tmpdir();
	return {
		load(code: IsolateCode) {
			const node = childNode();
			if (code.globalOutbound === null) assertNetworkGate(node.flags);
			return {
				getEntrypoint: () => ({
					fetch: (request: Request) => runIsolate(code, request, tmpRoot, node.execPath)
				})
			};
		}
	};
}

async function runIsolate(
	code: IsolateCode,
	request: Request,
	tmpRoot: string,
	execPath: string
): Promise<Response> {
	await mkdir(tmpRoot, { recursive: true });
	// the permission model stats each ancestor of the entry; a symlinked temp root must resolve first
	const dir = await mkdtemp(join(await realpath(tmpRoot), 'buildsmith-isolate-'));
	try {
		const main = await writeModules(dir, code);
		await writeFile(join(dir, 'host.mjs'), HOST);
		const body = await request.text();
		await runChild(execPath, dir, main, body, request.signal, code.limits?.cpuMs);
		const reply = await readFile(join(dir, 'reply.json'), 'utf8').catch(() => null);
		if (reply === null) throw new Error('the isolate exited without a reply');
		return new Response(reply, {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Writes the modules under `dir`: tree files to `bundle/`, the bundle's ESM to `app/`. */
async function writeModules(dir: string, code: IsolateCode): Promise<string> {
	const bundle = join(dir, 'bundle');
	const app = join(dir, 'app');
	const work = join(dir, 'work');
	await mkdir(app, { recursive: true });
	await writeFile(join(app, 'package.json'), '{"type":"module"}');
	for (const [name, module] of Object.entries(code.modules)) {
		const esm = name.startsWith('__buildsmith/');
		const target = join(esm ? app : bundle, name);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, moduleBytes(module, esm, work));
	}
	return join(app, code.mainModule);
}

function moduleBytes(module: IsolateModule, esm: boolean, work: string): string | Uint8Array {
	if (typeof module === 'string') return rewrite(module, esm, work);
	if ('js' in module) return rewrite(module.js, esm, work);
	if ('text' in module) return rewrite(module.text, esm, work);
	if ('json' in module) return JSON.stringify(module.json);
	if ('data' in module) return new Uint8Array(module.data);
	throw new BuildsmithError('UnsupportedFeature', 'the local loader cannot run wasm modules', {
		stage: 'execute'
	});
}

/** Points the bundle's baked work paths (import.meta.url, dirname, filename) at this isolate's copy. */
function rewrite(text: string, esm: boolean, work: string): string {
	if (!esm) return text;
	return text
		.split('file://' + ISOLATE_WORK)
		.join(pathToFileURL(work).href)
		.split('"' + ISOLATE_WORK)
		.join('"' + work);
}

function runChild(
	execPath: string,
	dir: string,
	main: string,
	body: string,
	signal: AbortSignal,
	cpuMs: number | undefined
): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			execPath,
			[
				'--permission',
				`--allow-fs-read=${dir}`,
				`--allow-fs-write=${dir}`,
				join(dir, 'host.mjs'),
				dir,
				main
			],
			{ cwd: dir, env: {}, stdio: ['pipe', 'ignore', 'pipe'] }
		);
		let stderr = '';
		let stopped: string | undefined;
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
		child.stdin.on('error', () => undefined);
		child.stdin.end(body);
		const stop = (why: string) => {
			stopped ??= why;
			child.kill('SIGKILL');
		};
		const timer = cpuMs === undefined ? undefined : setTimeout(() => stop('cpu'), cpuMs);
		const onAbort = () => stop('abort');
		if (signal.aborted) onAbort();
		else signal.addEventListener('abort', onAbort, { once: true });
		child.on('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			if (stopped === 'cpu') reject(new Error(`cpu limit of ${cpuMs} ms exceeded`));
			else if (stopped !== undefined)
				reject(new Error(`the isolate was ${stopped === 'abort' ? 'aborted' : 'stopped'}`));
			// stderr is withheld: a cut in the middle of a secret would escape the runner's redaction
			else if (code !== 0)
				reject(
					new Error(
						`the isolate exited with code ${code}; stderr withheld (${stderr.length} characters)`
					)
				);
			else resolve();
		});
	});
}
