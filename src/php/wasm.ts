import { BuildsmithError } from '../core/errors';
import type { RuntimeCapability, TreeEntry } from '../core/types';
import type { BootPlan, PhpInterpreter, PhpSession, SliceResult } from './runner';

/** The part of an emscripten PHP module this adapter drives. */
export interface PhpWasmModule {
	ccall(
		name: string,
		returns: string,
		argTypes: string[],
		args: unknown[],
		options?: { async: boolean }
	): unknown;
	FS: {
		analyzePath(path: string): { exists: boolean };
		mkdir(path: string): void;
		writeFile(path: string, data: Uint8Array | string): void;
		readFile(path: string): Uint8Array;
		readdir(path: string): string[];
		stat(path: string): { mode: number };
		isDir(mode: number): boolean;
		symlink(target: string, path: string): void;
		unlink(path: string): void;
		/** Needed for `readSync`. */
		lookupPath?(path: string): { node: { usedBytes?: number } };
	};
}

export type PhpWasmFactory = (args: Record<string, unknown>) => Promise<PhpWasmModule>;

export interface PhpWasmOptions {
	/** The emscripten factory of a `php-wasm` build, as the caller imports it. */
	factory: unknown;
	/** The compiled module that goes with the factory. */
	wasm: WebAssembly.Module;
	/**
	 * Runs on the import object before the module is instantiated, so a host can give it a memory
	 * or a heap resize of its own.
	 */
	imports?: (imports: WebAssembly.Imports) => void;
	/**
	 * Runs on the booted module before PHP starts, so a host can install the functions its PHP
	 * calls back into, such as a database bridge.
	 */
	setup?: (module: PhpWasmModule) => void | Promise<void>;
	/**
	 * PHP required before every script, such as stand-ins for extensions the build lacks. Each
	 * source is a whole file with its own `<?php` tag, and a list is required in order.
	 */
	shims?: string | readonly string[];
	/**
	 * Awaited before the tree is mounted and before a script runs, both of which block the thread.
	 * A Durable Object passes `() => ctx.storage.sync()`: a write still unconfirmed when the thread
	 * blocks for 30 seconds resets the object.
	 */
	settle?: () => unknown;
	/**
	 * Pauses a script after this many of the engine's interrupt polls and returns the slice, so the
	 * host gets the thread back and can commit, then resumes it in the same instance. It needs a
	 * build with the `zend_wasm_slice_arm` export and the `cfw_park_run` function, such as the
	 * Worker's; other builds run the script in one call.
	 */
	slicePolls?: number;
	/**
	 * Reads a tree file without waiting. With it, the mount holds names and sizes and each file is
	 * read as PHP opens it, so the tree takes no memory; a Durable Object passes its SQLite store's
	 * `getSync`.
	 */
	readSync?: (entry: TreeEntry) => Uint8Array;
	/** Extra `php.ini` lines. */
	ini?: readonly string[];
}

/** Where the tree is mounted. It is the working directory every script starts in. */
const ROOT = '/project';
const PRELUDE = '/.buildsmith/prelude.php';
const DONE = '/.buildsmith/done';
const STATE = '@buildsmith-state:';
const encoder = new TextEncoder();
const EMPTY = new Uint8Array(0);
const READ_CACHE = 4 * 1024 * 1024;

/**
 * PHP from a `php-wasm` build the caller passes in, such as the Worker's own interpreter. It runs
 * wherever that build does: Workers, Bun and Node.
 *
 * Each boot is one fresh interpreter, because a build of this kind cannot be used again after a
 * script calls `exit`. A script runs to completion in one call, so a Worker needs a CPU limit that
 * covers the whole job. The build reports no exit status: a script that returns exits 0, and one
 * that calls `exit` or hits a fatal error exits 1.
 */
export function phpWasmInterpreter(options: PhpWasmOptions): PhpInterpreter {
	const capabilities: RuntimeCapability[] = [{ language: 'php', operations: ['*'] }];
	return { capabilities, boot: (plan, prelude) => boot(options, plan, prelude) };
}

async function boot(options: PhpWasmOptions, plan: BootPlan, prelude: string): Promise<PhpSession> {
	// a build for the workers environment reads self.location, which only a browser worker has
	const scope = globalThis as { self?: { location?: unknown } };
	scope.self ??= globalThis as { location?: unknown };
	scope.self.location ??= { href: 'file:///' };

	// bytes, not lines: print() holds back output that does not end in a newline
	const out: number[] = [];
	const err: number[] = [];
	let failed: unknown;
	let exports: WebAssembly.Exports | undefined;
	const module = await new Promise<PhpWasmModule>((resolve, reject) => {
		(options.factory as PhpWasmFactory)({
			stdout: (byte: number | null) => byte !== null && out.push(byte & 0xff),
			stderr: (byte: number | null) => byte !== null && err.push(byte & 0xff),
			instantiateWasm(
				imports: WebAssembly.Imports,
				receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void
			) {
				// a build that imports its memory gets one; the caller's hook may replace it
				const needs = WebAssembly.Module.imports(options.wasm).some(
					(i) => i.kind === 'memory'
				);
				if (needs) {
					(imports.env as Record<string, unknown>).memory = new WebAssembly.Memory({
						initial: 1024,
						maximum: 65536
					});
				}
				options.imports?.(imports);
				WebAssembly.instantiate(options.wasm, imports).then(
					(instance) => {
						// the glue wraps few of the build's exports, so they are kept from here
						exports = instance.exports;
						receive(instance, options.wasm);
					},
					(cause) => {
						failed = cause;
						reject(cause);
					}
				);
				return {};
			}
		}).then(resolve, reject);
	}).catch((cause: unknown) => {
		throw new BuildsmithError('ExecutionRequired', 'the PHP module did not instantiate', {
			stage: 'execute',
			remedy: 'pass the factory and the wasm module of the same php-wasm build',
			cause: failed ?? cause
		});
	});

	const call = (name: string, types: string[] = [], args: unknown[] = []) =>
		module.ccall(name, 'number', types, args, { async: true });
	const { FS } = module;
	const ensure = (dir: string) => {
		let path = '';
		for (const part of dir.split('/').filter(Boolean)) {
			path += `/${part}`;
			if (!FS.analyzePath(path).exists) FS.mkdir(path);
		}
	};
	const write = (path: string, bytes: Uint8Array) => {
		ensure(path.slice(0, path.lastIndexOf('/')));
		FS.writeFile(path, bytes);
	};
	const guest = (path: string) => (path.startsWith('/') ? path : `${ROOT}/${path}`);

	// files read while php runs, least recently used first
	const recent = new Map<TreeEntry, Uint8Array>();
	let held = 0;
	const load = (entry: TreeEntry) => {
		const hit = recent.get(entry);
		if (hit) recent.delete(entry);
		const bytes = hit ?? options.readSync!(entry);
		recent.set(entry, bytes);
		if (!hit) held += bytes.byteLength;
		for (const [old, kept] of recent) {
			if (held <= READ_CACHE || old === entry) break;
			recent.delete(old);
			held -= kept.byteLength;
		}
		return bytes;
	};
	// memfs keeps a file's bytes on its node, so the node asks for them; a write replaces both
	const lazy = (path: string, entry: TreeEntry) => {
		const { node } = FS.lookupPath!(path);
		Object.defineProperty(node, 'contents', {
			configurable: true,
			get: () => load(entry),
			set: (value: unknown) =>
				Object.defineProperty(node, 'contents', {
					configurable: true,
					writable: true,
					value
				})
		});
		node.usedBytes = entry.size;
	};

	await options.setup?.(module);
	await options.settle?.();
	await call('pib_storage_init');
	FS.writeFile(
		'/php.ini',
		[`memory_limit=${plan.memoryBytes}`, ...(options.ini ?? [])].join('\n')
	);
	await call('pib_init', ['string'], ['embed']);

	ensure(ROOT);
	for (const dir of plan.mount.directories) ensure(guest(dir));
	const links: TreeEntry[] = [];
	for (const entry of plan.mount.files) {
		if (entry.mode === '120000') links.push(entry);
		else if (options.readSync) {
			write(guest(entry.path), EMPTY);
			lazy(guest(entry.path), entry);
		} else write(guest(entry.path), await plan.read(entry));
	}
	for (const file of plan.carried) write(guest(file.path), file.bytes);
	for (const path of plan.removed) {
		if (FS.analyzePath(guest(path)).exists) FS.unlink(guest(path));
	}
	// links go in last, so no file write can pass through one
	for (const entry of links) {
		const path = guest(entry.path);
		ensure(path.slice(0, path.lastIndexOf('/')));
		FS.symlink(entry.target!, path);
	}
	for (const file of plan.runFiles) write(guest(file.path), file.bytes);
	write(PRELUDE, encoder.encode(prelude));
	const sources = typeof options.shims === 'string' ? [options.shims] : (options.shims ?? []);
	const shims = sources.map((source, i) => {
		const path = `/.buildsmith/shim-${i}.php`;
		write(path, encoder.encode(source));
		return path;
	});

	// absent when the build cannot pause or no budget was given
	const arm = options.slicePolls
		? (exports?.zend_wasm_slice_arm as ((polls: number, mode: number) => void) | undefined)
		: undefined;
	let parked = false;

	async function run(entry: string): Promise<SliceResult> {
		const code = [
			`chdir(${phpString(ROOT)});`,
			`require ${phpString(PRELUDE)};`,
			...shims.map((path) => `require ${phpString(path)};`),
			`require ${phpString(guest(entry))};`,
			// only reached when the script returned: exit and fatal errors leave no marker
			`file_put_contents(${phpString(DONE)}, '1');`
		].join(' ');
		const step = parked ? 'cfw_park_resume_interrupt()' : `cfw_park_run(${phpString(code)})`;
		await options.settle?.();
		arm?.(options.slicePolls!, 0);
		const status = await call(
			'pib_run',
			['string'],
			[
				arm
					? `?><?php $buildsmith = ${step}; echo "\\n${STATE}", $buildsmith, "\\n";`
					: `?><?php ${code}`
			]
		);
		arm?.(0, 0);
		await call('pib_flush');
		let stdout = text(out.splice(0));
		let stderr = text(err.splice(0));
		if (arm) {
			const at = stdout.lastIndexOf(`\n${STATE}`);
			const state = at < 0 ? '' : stdout.slice(at + STATE.length + 1).trim();
			if (at >= 0) stdout = stdout.slice(0, at);
			parked = state.startsWith('PARKED');
			if (parked) return { exit: 0, stdout, stderr, done: false, cursor: state, changed: [] };
		}
		const ok = status === 0 && FS.analyzePath(DONE).exists;
		// a fatal error prints to stdout, and the caller reads the reason from stderr
		if (!ok) stderr = [stderr, stdout].filter(Boolean).join('\n');
		return { exit: ok ? 0 : 1, stdout, stderr, done: true, changed: [] };
	}

	const listFiles = async (dir: string) => {
		const files: string[] = [];
		const dirs: string[] = [];
		const walk = (relative: string) => {
			for (const name of FS.readdir(guest(relative))) {
				if (name === '.' || name === '..') continue;
				const child = `${relative}/${name}`;
				if (FS.isDir(FS.stat(guest(child)).mode)) {
					dirs.push(child);
					walk(child);
				} else files.push(child);
			}
		};
		if (FS.analyzePath(guest(dir)).exists) walk(dir);
		return { files, dirs };
	};

	return {
		run,
		listFiles,
		readFile: async (path) =>
			FS.analyzePath(guest(path)).exists ? FS.readFile(guest(path)) : null,
		close: async () => undefined
	};
}

const text = (bytes: number[]) => new TextDecoder().decode(Uint8Array.from(bytes));

/** A PHP single-quoted string literal. */
const phpString = (value: string) => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
