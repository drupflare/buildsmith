import { BuildsmithError } from '../core/errors';
import type { RuntimeCapability, TreeEntry } from '../core/types';
import type { BootPlan, PhpInterpreter, PhpSession, SliceChange, SliceResult } from './runner';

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
		lstat(path: string): { mode: number; size: number };
		isDir(mode: number): boolean;
		symlink(target: string, path: string): void;
		unlink(path: string): void;
		/** Needed for `readSync`. */
		lookupPath?(path: string): { node: { usedBytes?: number } };
		/** Needed to keep an in-place write; the stream's node is the file opened. */
		open?(path: string, flags: number, mode?: number): { node: object };
	};
}

export type PhpWasmFactory = (args: Record<string, unknown>) => Promise<PhpWasmModule>;

// local shapes: the `WebAssembly` namespace is typed only by the DOM and Workers libs
/** A compiled wasm module. */
export type WasmModule = object;
/** The import object a module is instantiated with. */
export type WasmImports = Record<string, Record<string, unknown>>;
interface WasmMemory {
	readonly buffer: ArrayBufferLike;
}
type WasmInstance = { exports: Record<string, unknown> };
interface WasmApi {
	Module: { imports(module: WasmModule): { kind: string }[] };
	Memory: new (limits: { initial: number; maximum: number }) => WasmMemory;
	instantiate(module: WasmModule, imports: WasmImports): Promise<WasmInstance>;
}

/** What a host reads from the booted module; see {@link PhpWasmOptions.mounted}. */
export interface PhpWasmHost {
	module: PhpWasmModule;
	/** The linear memory. Read it per use: growing the memory replaces its buffer. */
	heap(): Uint8Array | undefined;
	/** The vrzno handle table, `Module.targets`, or undefined on a build without one. */
	readonly targets: unknown;
}

export interface PhpWasmOptions {
	/** The emscripten factory of a `php-wasm` build, as the caller imports it. */
	factory: unknown;
	/** The compiled module that goes with the factory. */
	wasm: WasmModule;
	/**
	 * Runs on the import object before the module is instantiated, so a host can give it a memory
	 * or a heap resize of its own.
	 */
	imports?(imports: WasmImports): void;
	/**
	 * Runs on the booted module before PHP starts, so a host can install the functions its PHP
	 * calls back into, such as a database bridge.
	 */
	setup?: (module: PhpWasmModule) => void | Promise<void>;
	/**
	 * Runs once the tree and the shims are written and before the first script. A host reads the heap
	 * here to take a boot baseline, or writes into it to restore a boot image.
	 */
	mounted?: (host: PhpWasmHost) => void | Promise<void>;
	/**
	 * PHP required before every script, such as stand-ins for extensions the build lacks. Each
	 * source is a whole file with its own `<?php` tag, and a list is required in order.
	 */
	shims?: string | readonly string[];
	/**
	 * Stand-ins that run once per boot, after the tree is mounted and before any script. Each source
	 * is its own PHP call, in order, so a stand-in can name a class the tree's own autoloader loads.
	 */
	postMountShims?: string | readonly string[];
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
	/** Guest path the tree is mounted at and PHP starts in. Default `/project`. */
	root?: string;
}

/** Where the tree is mounted. It is the working directory every script starts in. */
const ROOT = '/project';
const PRELUDE = '/.buildsmith/prelude.php';
const DONE = '/.buildsmith/done';
const STATE = '@buildsmith-state:';
const encoder = new TextEncoder();
const EMPTY = new Uint8Array(0);
const READ_CACHE = 4 * 1024 * 1024;
const FILE_TYPE = 0o170000;
const LINK_TYPE = 0o120000;

/** A file under the root at the time of a scan: its node, and its size. */
interface FileStamp {
	node: object;
	size: number;
}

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
	let exports: Record<string, unknown> | undefined;
	let memory: WasmMemory | undefined;
	const wasm = (globalThis as unknown as { WebAssembly: WasmApi }).WebAssembly;
	const module = await new Promise<PhpWasmModule>((resolve, reject) => {
		(options.factory as PhpWasmFactory)({
			stdout: (byte: number | null) => byte !== null && out.push(byte & 0xff),
			stderr: (byte: number | null) => byte !== null && err.push(byte & 0xff),
			instantiateWasm(
				imports: WasmImports,
				receive: (instance: WasmInstance, module: WasmModule) => void
			) {
				// a build that imports its memory gets one; the caller's hook may replace it
				const needs = wasm.Module.imports(options.wasm).some((i) => i.kind === 'memory');
				if (needs) {
					imports.env!.memory = new wasm.Memory({ initial: 1024, maximum: 65536 });
				}
				options.imports?.(imports);
				wasm.instantiate(options.wasm, imports).then(
					(instance) => {
						// the glue wraps few of the build's exports, so they are kept from here
						exports = instance.exports;
						// its own export, or the memory imported for it
						const own =
							exports.memory ??
							(imports.env as Record<string, unknown> | undefined)?.memory;
						if (own instanceof (wasm.Memory as Function)) memory = own as WasmMemory;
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
	const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));
	const ensure = (dir: string) => {
		if (!dir || FS.analyzePath(dir).exists) return;
		ensure(parentOf(dir));
		FS.mkdir(dir);
	};
	// a parent is made only when a write fails: PHP can remove a directory, so none is remembered
	const write = (path: string, bytes: Uint8Array) => {
		try {
			FS.writeFile(path, bytes);
		} catch {
			ensure(parentOf(path));
			FS.writeFile(path, bytes);
		}
	};
	const root = options.root ?? ROOT;
	const guest = (path: string) => (path.startsWith('/') ? path : `${root}/${path}`);

	// nodes PHP has read or written since the boot, by identity; a keepWrites run compares against this
	const touched = new WeakSet<object>();
	// the entry each lazy node was mounted from, so an open for writing can find it
	const entries = new WeakMap<object, TreeEntry>();
	// carried-root files a keepWrites run may change in place: held once read, so the cache cannot undo a write
	const pinnable = new Set<TreeEntry>(
		plan.keepWrites ? [...plan.mount.carried, ...plan.carried] : []
	);
	// bytes held for the run: a file opened for writing may change in place, so the cache must not drop it
	const pinnedBytes = new Map<TreeEntry, Uint8Array>();
	// files read while php runs, least recently used first
	const recent = new Map<TreeEntry, Uint8Array>();
	let held = 0;
	const pin = (entry: TreeEntry) => {
		const kept = pinnedBytes.get(entry);
		if (kept) return kept;
		const hit = recent.get(entry);
		if (hit) {
			recent.delete(entry);
			held -= hit.byteLength;
		}
		const bytes = hit ?? options.readSync!(entry);
		pinnedBytes.set(entry, bytes);
		return bytes;
	};
	const load = (entry: TreeEntry) => {
		const kept = pinnedBytes.get(entry);
		if (kept) return kept;
		if (pinnable.has(entry)) return pin(entry);
		const hit = recent.get(entry);
		const bytes = hit ?? options.readSync!(entry);
		if (hit) recent.delete(entry);
		recent.set(entry, bytes);
		if (!hit) held += bytes.byteLength;
		for (const [old, cached] of recent) {
			if (held <= READ_CACHE || old === entry) break;
			recent.delete(old);
			held -= cached.byteLength;
		}
		return bytes;
	};
	// memfs keeps a file's bytes on its node, so the node asks for them; a write replaces both
	const lazy = (path: string, entry: TreeEntry) => {
		const { node } = FS.lookupPath!(path);
		entries.set(node, entry);
		Object.defineProperty(node, 'contents', {
			configurable: true,
			get: () => {
				touched.add(node);
				return load(entry);
			},
			set: (value: unknown) => {
				touched.add(node);
				entries.delete(node);
				Object.defineProperty(node, 'contents', {
					configurable: true,
					writable: true,
					value
				});
			}
		});
		node.usedBytes = entry.size;
	};
	// ponytail: a read counts as a touch, so files PHP only read get hashed; a write-open hook would skip them
	// a file mounted eagerly keeps its bytes as a plain property; watching it reports later reads and writes
	const watch = (node: object) => {
		const own = Object.getOwnPropertyDescriptor(node, 'contents');
		if (!own || own.get) return;
		let value = own.value as unknown;
		Object.defineProperty(node, 'contents', {
			configurable: true,
			get: () => {
				touched.add(node);
				return value;
			},
			set: (next: unknown) => {
				touched.add(node);
				value = next;
			}
		});
	};

	await options.setup?.(module);
	await options.settle?.();
	await call('pib_storage_init');
	FS.writeFile(
		'/php.ini',
		[`memory_limit=${plan.memoryBytes}`, ...(options.ini ?? [])].join('\n')
	);
	await call('pib_init', ['string'], ['embed']);

	ensure(root);
	for (const dir of plan.mount.directories) ensure(guest(dir));
	const links: TreeEntry[] = [];
	for (const entry of plan.mount.files) {
		if (entry.mode === '120000') links.push(entry);
		else if (options.readSync) {
			write(guest(entry.path), EMPTY);
			lazy(guest(entry.path), entry);
		} else write(guest(entry.path), await plan.read(entry));
	}
	for (const file of plan.carried) {
		if (options.readSync) {
			write(guest(file.path), EMPTY);
			lazy(guest(file.path), file);
		} else write(guest(file.path), await plan.read(file));
	}
	for (const path of plan.removed) {
		if (FS.analyzePath(guest(path)).exists) FS.unlink(guest(path));
	}
	// links go in last, so no file write can pass through one
	for (const entry of links) {
		const path = guest(entry.path);
		try {
			FS.symlink(entry.target!, path);
		} catch {
			ensure(parentOf(path));
			FS.symlink(entry.target!, path);
		}
	}
	for (const file of plan.runFiles) write(guest(file.path), file.bytes);
	write(PRELUDE, encoder.encode(prelude));
	const sources = typeof options.shims === 'string' ? [options.shims] : (options.shims ?? []);
	const shims = sources.map((source, i) => {
		const path = `/.buildsmith/shim-${i}.php`;
		write(path, encoder.encode(source));
		return path;
	});

	const postSources =
		typeof options.postMountShims === 'string'
			? [options.postMountShims]
			: (options.postMountShims ?? []);
	const runPostMountShims = async () => {
		for (const [i, source] of postSources.entries()) {
			const path = `/.buildsmith/post-shim-${i}.php`;
			write(path, encoder.encode(source));
			const status = await call(
				'pib_run',
				['string'],
				[`?><?php chdir(${phpString(root)}); require ${phpString(path)};`]
			);
			const stdout = text(out.splice(0));
			const stderr = text(err.splice(0));
			if (status !== 0) {
				throw new BuildsmithError(
					'ExecutionRequired',
					`post-mount stand-in ${i} exited ${status}: ${[stderr, stdout].filter(Boolean).join('\n').slice(-2000)}`,
					{ stage: 'execute', remedy: 'read the post-mount stand-in the message names' }
				);
			}
		}
	};

	const emscripten = module as unknown as { HEAPU8?: unknown; targets?: unknown };
	const host: PhpWasmHost = {
		module,
		heap: () =>
			emscripten.HEAPU8 instanceof Uint8Array
				? emscripten.HEAPU8
				: memory && new Uint8Array(memory.buffer),
		get targets() {
			return emscripten.targets;
		}
	};
	// wrapped after the mount, so the mount's own writes do not pin what they replace
	if (FS.open) {
		const open = FS.open;
		FS.open = (path: string, flags: number, mode?: number) => {
			const stream = open.call(FS, path, flags, mode);
			const entry = (flags & 3) !== 0 ? entries.get(stream.node) : undefined;
			if (entry) pin(entry);
			return stream;
		};
	}
	await runPostMountShims();
	await options.mounted?.(host);

	// the files under the root by node and size; no clock is read, so a frozen Date.now cannot hide a write
	let baseline: Map<string, FileStamp> | undefined;
	const runDir = plan.runFiles[0]?.path.slice(0, plan.runFiles[0].path.lastIndexOf('/'));
	const inRunDir = (at: string) =>
		runDir !== undefined && (at === runDir || at.startsWith(`${runDir}/`));
	const scanTree = () => {
		const out = new Map<string, FileStamp>();
		const walk = (relative: string) => {
			for (const name of FS.readdir(relative ? guest(relative) : root)) {
				if (name === '.' || name === '..') continue;
				const child = relative ? `${relative}/${name}` : name;
				const at = guest(child);
				if (inRunDir(at)) continue;
				const node = FS.lstat(at);
				if ((node.mode & FILE_TYPE) === LINK_TYPE) continue;
				if (FS.isDir(node.mode)) walk(child);
				else out.set(child, { node: FS.lookupPath!(at).node, size: node.size });
			}
		};
		if (FS.analyzePath(root).exists) walk('');
		return out;
	};
	if (plan.keepWrites) {
		baseline = scanTree();
		for (const file of baseline.values()) watch(file.node);
	}
	const visitChanges = async (visit: (change: SliceChange) => Promise<void>) => {
		if (baseline === undefined) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				'the session was not booted to keep writes',
				{ stage: 'execute', remedy: 'boot with a plan that sets keepWrites' }
			);
		}
		const now = scanTree();
		for (const [path, file] of now) {
			const before = baseline.get(path);
			const same =
				before !== undefined &&
				before.node === file.node &&
				before.size === file.size &&
				!touched.has(file.node);
			if (same) continue;
			await visit({ path, bytes: FS.readFile(guest(path)) });
		}
		for (const path of baseline.keys()) {
			if (!now.has(path)) await visit({ path, bytes: null });
		}
	};

	// absent when the build cannot pause or no budget was given
	const arm = options.slicePolls
		? (exports?.zend_wasm_slice_arm as ((polls: number, mode: number) => void) | undefined)
		: undefined;
	let parked = false;

	async function run(entry: string): Promise<SliceResult> {
		const code = [
			`chdir(${phpString(root)});`,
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
		visitChanges,
		close: async () => undefined
	};
}

const text = (bytes: number[]) => new TextDecoder().decode(Uint8Array.from(bytes));

/** A PHP single-quoted string literal. */
const phpString = (value: string) => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
