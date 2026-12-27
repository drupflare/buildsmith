import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { digestOf } from '../../src/core/hash';
import type { ExecutionJob, TreeEntry } from '../../src/core/types';
import { createMemoryHost } from '../../src/hosts/memory';
import { createWasmRunner, type BootPlan } from '../../src/php/runner';
import { phpWasmInterpreter } from '../../src/php/wasm';
import { putBytes, readBytes } from '../../src/storage/cas';
import { makeTree } from '../utils/tree';

describe('phpWasmInterpreter', () => {
	it('requires each shim as its own file, in order, between the prelude and the script', async () => {
		const files = new Map<string, unknown>();
		let code = '';
		// records what the adapter writes and runs; no php runs here
		const factory = async () => ({
			ccall(name: string, _returns: string, _types: string[], args: string[]) {
				if (name === 'pib_run') code = args[0]!;
				return 0;
			},
			FS: {
				analyzePath: (path: string) => ({ exists: files.has(path) }),
				mkdir: (path: string) => files.set(path, null),
				writeFile: (path: string, data: unknown) => files.set(path, data)
			}
		});
		const interpreter = phpWasmInterpreter({
			factory,
			wasm: {} as WebAssembly.Module,
			shims: ['<?php // one', '<?php // two']
		});
		const session = await interpreter.boot(
			{
				mount: { directories: [], files: [] },
				carried: [],
				removed: [],
				runFiles: [],
				memoryBytes: 1
			} as unknown as BootPlan,
			'<?php'
		);
		await session.run('/.buildsmith/entry.php', '', { signal: new AbortController().signal });
		const required = [...code.matchAll(/require '([^']+)';/g)].map((match) => match[1]);
		expect(required).toEqual([
			'/.buildsmith/prelude.php',
			'/.buildsmith/shim-0.php',
			'/.buildsmith/shim-1.php',
			'/.buildsmith/entry.php'
		]);
		const text = (path: string) => new TextDecoder().decode(files.get(path) as Uint8Array);
		expect(text('/.buildsmith/shim-1.php')).toBe('<?php // two');
	});

	it('runs each post-mount stand-in as its own call, in order, once per boot, before any script', async () => {
		const calls: string[] = [];
		const files = new Map<string, unknown>();
		const factory = async () => ({
			ccall(name: string, _returns: string, _types: string[], args: string[]) {
				if (name === 'pib_run') calls.push(args[0]!);
				return 0;
			},
			FS: {
				analyzePath: (path: string) => ({ exists: files.has(path) }),
				mkdir: (path: string) => files.set(path, null),
				writeFile: (path: string, data: unknown) => files.set(path, data)
			}
		});
		const interpreter = phpWasmInterpreter({
			factory,
			wasm: {} as WebAssembly.Module,
			postMountShims: ['<?php // after mount one', '<?php // after mount two']
		});
		const plan = {
			mount: { directories: [], files: [] },
			carried: [],
			removed: [],
			runFiles: [],
			memoryBytes: 1
		} as unknown as BootPlan;
		const session = await interpreter.boot(plan, '<?php');
		await session.run('/.buildsmith/entry.php', '', { signal: new AbortController().signal });
		const post0 = calls.findIndex((code) => code.includes('post-shim-0.php'));
		const post1 = calls.findIndex((code) => code.includes('post-shim-1.php'));
		expect(post0).toBeGreaterThanOrEqual(0);
		expect(post1).toBe(post0 + 1);
		expect(calls[post0]).not.toContain('post-shim-1.php');
		expect(calls.some((code) => code.includes('autoload'))).toBe(false);
		expect(post1).toBeLessThan(calls.findIndex((code) => code.includes('entry.php')));
		expect(calls.some((code) => code.includes('entry.php') && code.includes('post-shim'))).toBe(
			false
		);
		await interpreter.boot(plan, '<?php');
		expect(calls.filter((code) => code.includes('post-shim-0.php'))).toHaveLength(2);
		expect(calls.filter((code) => code.includes('post-shim-1.php'))).toHaveLength(2);
	});

	it('settles the host before the mount and before the script, the calls that block', async () => {
		const order: string[] = [];
		const files = new Map<string, unknown>();
		const factory = async () => ({
			ccall(name: string) {
				if (name !== 'pib_flush') order.push(name);
				return 0;
			},
			FS: {
				analyzePath: (path: string) => ({ exists: files.has(path) }),
				mkdir: (path: string) => files.set(path, null),
				writeFile: (path: string, data: unknown) => files.set(path, data)
			}
		});
		const interpreter = phpWasmInterpreter({
			factory,
			wasm: {} as WebAssembly.Module,
			settle: async () => void order.push('settle')
		});
		const session = await interpreter.boot(
			{
				mount: { directories: [], files: [] },
				carried: [],
				removed: [],
				runFiles: [],
				memoryBytes: 1
			} as unknown as BootPlan,
			'<?php'
		);
		await session.run('/.buildsmith/entry.php', '', { signal: new AbortController().signal });
		expect(order).toEqual(['settle', 'pib_storage_init', 'pib_init', 'settle', 'pib_run']);
	});

	it('reads a mounted file only when it is opened, and keeps what a write replaces', async () => {
		const nodes = new Map<string, { contents?: unknown; usedBytes?: number }>();
		const reads: string[] = [];
		const factory = async () => ({
			ccall: () => 0,
			FS: {
				analyzePath: (path: string) => ({ exists: nodes.has(path) }),
				mkdir: (path: string) => void nodes.set(path, {}),
				writeFile: (path: string, data: unknown) => {
					const node = nodes.get(path) ?? {};
					node.contents = data;
					nodes.set(path, node);
				},
				lookupPath: (path: string) => ({ node: nodes.get(path)! })
			}
		});
		const entry = { path: 'a.php', mode: '100644', size: 3, digest: 'sha256:x' };
		await phpWasmInterpreter({
			factory,
			wasm: {} as WebAssembly.Module,
			readSync: (file) => {
				reads.push(file.path);
				return new TextEncoder().encode('abc');
			}
		}).boot(
			{
				mount: { directories: [], files: [entry] },
				carried: [],
				removed: [],
				runFiles: [],
				memoryBytes: 1
			} as unknown as BootPlan,
			'<?php'
		);
		const node = nodes.get('/project/a.php')!;
		expect(node.usedBytes).toBe(3);
		expect(reads).toEqual([]);
		expect(new TextDecoder().decode(node.contents as Uint8Array)).toBe('abc');
		expect(node.contents).toBe(node.contents);
		expect(reads).toEqual(['a.php']);
		node.contents = 'new';
		expect(node.contents).toBe('new');
	});

	it('reads a carried file only when PHP opens it, not at boot', async () => {
		const nodes = new Map<string, { contents?: unknown; usedBytes?: number }>();
		const reads: string[] = [];
		const factory = async () => ({
			ccall: () => 0,
			FS: {
				analyzePath: (path: string) => ({ exists: nodes.has(path) }),
				mkdir: (path: string) => void nodes.set(path, {}),
				writeFile: (path: string, data: unknown) => {
					const node = nodes.get(path) ?? {};
					node.contents = data;
					nodes.set(path, node);
				},
				lookupPath: (path: string) => ({ node: nodes.get(path)! })
			}
		});
		const carried = { path: 'a.dat', mode: '100644', size: 3, digest: 'sha256:x' } as const;
		await phpWasmInterpreter({
			factory,
			wasm: {} as WebAssembly.Module,
			readSync: (file) => {
				reads.push(file.path);
				return new TextEncoder().encode('abc');
			}
		}).boot(
			{
				mount: { directories: [], files: [] },
				carried: [carried],
				removed: [],
				runFiles: [],
				memoryBytes: 1
			} as unknown as BootPlan,
			'<?php'
		);
		const node = nodes.get('/project/a.dat')!;
		expect(node.usedBytes).toBe(3);
		expect(reads).toEqual([]);
		expect(new TextDecoder().decode(node.contents as Uint8Array)).toBe('abc');
		expect(reads).toEqual(['a.dat']);
	});

	it('keeps a carried file a run wrote in place, when later reads push the cache past its budget', async () => {
		const nodes = new Map<
			string,
			{ dir?: boolean; mode?: number; contents?: unknown; usedBytes?: number }
		>();
		const kids = (path: string) =>
			[...nodes.keys()]
				.filter((key) => key !== path && key.slice(0, key.lastIndexOf('/')) === path)
				.map((key) => key.slice(path.length + 1));
		const fs = {
			analyzePath: (path: string) => ({ exists: nodes.has(path) }),
			mkdir: (path: string) => void nodes.set(path, { dir: true, mode: 0o40755 }),
			writeFile: (path: string, data: unknown) => {
				const node = nodes.get(path);
				if (node) node.contents = data;
				else nodes.set(path, { mode: 0o100644, contents: data });
			},
			lookupPath: (path: string) => ({ node: nodes.get(path)! }),
			readdir: (path: string) => kids(path),
			lstat: (path: string) => {
				const node = nodes.get(path)!;
				const size =
					node.usedBytes ?? (node.contents as Uint8Array | undefined)?.byteLength;
				return { mode: node.mode!, size: size ?? 0 };
			},
			isDir: (mode: number) => (mode & 0o170000) === 0o040000,
			readFile: (path: string) => nodes.get(path)!.contents as Uint8Array
		};
		const mega = 2 * 1024 * 1024;
		const entry = (path: string, size: number) =>
			({ path, mode: '100644', size, digest: `sha256:${path}` }) as const;
		const x = entry('sites/default/files/x.dat', 3);
		const bigs = [entry('sites/default/files/b1', mega), entry('sites/default/files/b2', mega)];
		const session = await phpWasmInterpreter({
			factory: async () => ({ ccall: () => 0, FS: fs }),
			wasm: {} as WebAssembly.Module,
			readSync: (file) =>
				file.path.endsWith('x.dat') ? new TextEncoder().encode('abc') : new Uint8Array(mega)
		}).boot(
			{
				mount: {
					directories: ['sites', 'sites/default', 'sites/default/files'],
					files: [x, ...bigs],
					carried: [x]
				},
				carried: [],
				removed: [],
				runFiles: [],
				memoryBytes: 1,
				keepWrites: true
			} as unknown as BootPlan,
			'<?php'
		);
		const at = (path: string) => nodes.get(`/project/${path}`)!;
		(at(x.path).contents as Uint8Array).set(new TextEncoder().encode('ZZZ'));
		for (const big of bigs) void at(big.path).contents;
		const seen: Record<string, string> = {};
		await session.visitChanges!(async (change) => {
			seen[change.path] = new TextDecoder().decode(change.bytes!);
		});
		expect(seen[x.path]).toBe('ZZZ');
	});

	it('holds a lazy file opened for writing, and still evicts one that was only read', async () => {
		const mega = 2 * 1024 * 1024;
		const nodes = new Map<string, { contents?: unknown; usedBytes?: number }>();
		const reads: string[] = [];
		const fs = {
			analyzePath: (path: string) => ({ exists: nodes.has(path) }),
			mkdir: (path: string) => void nodes.set(path, {}),
			writeFile: (path: string, data: unknown) => {
				const node = nodes.get(path) ?? {};
				node.contents = data;
				nodes.set(path, node);
			},
			lookupPath: (path: string) => ({ node: nodes.get(path)! }),
			open: (path: string, _flags: number) => ({ node: nodes.get(path)! })
		};
		const file = (path: string, size: number) =>
			({ path, mode: '100644', size, digest: `sha256:${path}` }) as const;
		await phpWasmInterpreter({
			factory: async () => ({ ccall: () => 0, FS: fs }),
			wasm: {} as WebAssembly.Module,
			readSync: (entry) => {
				reads.push(entry.path);
				return entry.path === 'a.dat'
					? new TextEncoder().encode('abc')
					: new Uint8Array(mega);
			}
		}).boot(
			{
				mount: {
					directories: [],
					files: [
						file('a.dat', 3),
						file('d.bin', mega),
						file('e.bin', mega),
						file('f.bin', mega)
					],
					carried: []
				},
				carried: [],
				removed: [],
				runFiles: [],
				memoryBytes: 1
			} as unknown as BootPlan,
			'<?php'
		);
		const at = (path: string) => nodes.get(`/project/${path}`)!;
		fs.open('/project/a.dat', 2);
		(at('a.dat').contents as Uint8Array).set(new TextEncoder().encode('ZZZ'));
		for (const path of ['d.bin', 'e.bin', 'f.bin']) void at(path).contents;
		expect(reads.filter((path) => path === 'd.bin')).toHaveLength(1);
		void at('d.bin').contents;
		expect(reads.filter((path) => path === 'd.bin')).toHaveLength(2);
		expect(new TextDecoder().decode(at('a.dat').contents as Uint8Array)).toBe('ZZZ');
		expect(reads.filter((path) => path === 'a.dat')).toHaveLength(1);
	});

	it('hands the mounted hook the heap and the module after the mount and before the script', async () => {
		const order: string[] = [];
		const heap = new Uint8Array(65536);
		const module = {
			HEAPU8: heap,
			targets: { id: 7 },
			ccall(name: string) {
				order.push(name);
				return 0;
			},
			FS: {
				analyzePath: () => ({ exists: true }),
				mkdir: () => undefined,
				writeFile: () => undefined
			}
		};
		const interpreter = phpWasmInterpreter({
			factory: async () => module,
			wasm: {} as WebAssembly.Module,
			mounted: (host) => {
				order.push('mounted');
				expect(host.module).toBe(module);
				expect(host.targets).toEqual({ id: 7 });
				expect(host.heap()).toBe(heap);
				module.HEAPU8 = new Uint8Array(131072);
				expect(host.heap()).toBe(module.HEAPU8);
			}
		});
		const session = await interpreter.boot(
			{
				mount: { directories: [], files: [] },
				carried: [],
				removed: [],
				runFiles: [],
				memoryBytes: 1
			} as unknown as BootPlan,
			'<?php'
		);
		expect(order).toEqual(['pib_storage_init', 'pib_init', 'mounted']);
		await session.run('/.buildsmith/entry.php', '', { signal: new AbortController().signal });
		expect(order).toEqual(['pib_storage_init', 'pib_init', 'mounted', 'pib_run', 'pib_flush']);
	});

	it('pauses at the poll budget and resumes in the same instance until the script ends', async () => {
		// a module whose one export is zend_wasm_slice_arm(i32, i32), and does nothing
		const bytes = new Uint8Array([
			0,
			97,
			115,
			109,
			1,
			0,
			0,
			0,
			1,
			6,
			1,
			96,
			2,
			127,
			127,
			0,
			3,
			2,
			1,
			0,
			7,
			23,
			1,
			19,
			...new TextEncoder().encode('zend_wasm_slice_arm'),
			0,
			0,
			10,
			4,
			1,
			2,
			0,
			11
		]);
		const Module = WebAssembly.Module as unknown as new (b: Uint8Array) => WebAssembly.Module;
		const wasm = new Module(bytes);
		const files = new Map<string, unknown>();
		const ran: string[] = [];
		const replies = [
			'first\n\n@buildsmith-state:PARKED_INTERRUPT\n',
			'second\n\n@buildsmith-state:DONE\n'
		];
		const factory = async (args: {
			stdout: (byte: number) => void;
			instantiateWasm: (imports: object, receive: () => void) => void;
		}) => {
			await new Promise<void>((resolve) => args.instantiateWasm({ env: {} }, resolve));
			return {
				ccall(name: string, _returns: string, _types: string[], code: string[]) {
					if (name !== 'pib_run') return 0;
					ran.push(code[0]!);
					for (const byte of new TextEncoder().encode(replies[ran.length - 1])) {
						args.stdout(byte);
					}
					if (ran.length === 2) files.set('/.buildsmith/done', '1');
					return 0;
				},
				FS: {
					analyzePath: (path: string) => ({ exists: files.has(path) }),
					mkdir: (path: string) => files.set(path, null),
					writeFile: (path: string, data: unknown) => files.set(path, data)
				}
			};
		};
		const session = await phpWasmInterpreter({ factory, wasm, slicePolls: 5 }).boot(
			{
				mount: { directories: [], files: [] },
				carried: [],
				removed: [],
				runFiles: [],
				memoryBytes: 1
			} as unknown as BootPlan,
			'<?php'
		);
		const signal = new AbortController().signal;
		const first = await session.run('/.buildsmith/entry.php', '', { signal });
		expect(first).toMatchObject({ done: false, cursor: 'PARKED_INTERRUPT', stdout: 'first\n' });
		const second = await session.run('/.buildsmith/entry.php', '', { signal });
		expect(second).toMatchObject({ done: true, exit: 0, stdout: 'second\n' });
		expect(ran[0]).toContain('cfw_park_run(');
		expect(ran[1]).toContain('cfw_park_resume_interrupt()');
	});

	it('writes into an existing directory without looking up each part of its path', async () => {
		const lookupsFor = async (count: number) => {
			const fs = dirFs();
			const files = Array.from({ length: count }, (_, i) => ({
				path: `deep/nest/f${i}.php`,
				mode: '100644',
				size: 1,
				digest: 'sha256:x'
			}));
			await phpWasmInterpreter({
				factory: async () => ({ ccall: () => 0, FS: fs.fs }),
				wasm: {} as WebAssembly.Module
			}).boot(
				{
					mount: { directories: ['deep/nest'], files },
					read: async () => new Uint8Array(1),
					carried: [],
					removed: [],
					runFiles: [],
					memoryBytes: 1
				} as unknown as BootPlan,
				'<?php'
			);
			return fs.lookups();
		};
		expect(await lookupsFor(50)).toBe(await lookupsFor(1));
	});

	it('makes each mounted directory without walking down from the root', async () => {
		const lookupsFor = async (count: number) => {
			const fs = dirFs();
			await phpWasmInterpreter({
				factory: async () => ({ ccall: () => 0, FS: fs.fs }),
				wasm: {} as WebAssembly.Module
			}).boot(
				{
					mount: {
						directories: Array.from({ length: count }, (_, i) => `a/b/c/d/e/f/g${i}`),
						files: []
					},
					carried: [],
					removed: [],
					runFiles: [],
					memoryBytes: 1
				} as unknown as BootPlan,
				'<?php'
			);
			return { lookups: fs.lookups(), made: fs.dirs };
		};
		const one = await lookupsFor(1);
		const many = await lookupsFor(20);
		// a new directory costs itself and its parent
		expect(many.lookups - one.lookups).toBeLessThanOrEqual(19 * 2);
		expect([...many.made].some((dir) => dir.endsWith('/a/b/c/d/e/f/g19'))).toBe(true);
	});

	it('writes again after PHP removed the directory a write went into', async () => {
		const fs = dirFs();
		await phpWasmInterpreter({
			factory: async () => ({ ccall: () => 0, FS: fs.fs }),
			wasm: {} as WebAssembly.Module
		}).boot(
			{
				mount: {
					directories: ['deep'],
					files: [
						{ path: 'deep/a.php', mode: '100644', size: 1, digest: 'sha256:x' },
						{ path: 'deep/b.php', mode: '100644', size: 1, digest: 'sha256:x' }
					]
				},
				read: async (entry: { path: string }) => {
					// stands in for PHP's rmdir between two writes
					if (entry.path === 'deep/b.php') fs.dirs.delete('/project/deep');
					return new TextEncoder().encode(entry.path);
				},
				carried: [],
				removed: [],
				runFiles: [],
				memoryBytes: 1
			} as unknown as BootPlan,
			'<?php'
		);
		expect([...fs.files.keys()]).toContain('/project/deep/b.php');
		expect(fs.dirs.has('/project/deep')).toBe(true);
	});

	it('makes the parent of a symlink that has none yet', async () => {
		const fs = dirFs();
		await phpWasmInterpreter({
			factory: async () => ({ ccall: () => 0, FS: fs.fs }),
			wasm: {} as WebAssembly.Module
		}).boot(
			{
				mount: {
					directories: [],
					files: [
						{
							path: 'deep/link',
							mode: '120000',
							size: 1,
							digest: 'sha256:x',
							target: 'a'
						}
					]
				},
				read: async () => new Uint8Array(1),
				carried: [],
				removed: [],
				runFiles: [],
				memoryBytes: 1
			} as unknown as BootPlan,
			'<?php'
		);
		expect(fs.links.get('/project/deep/link')).toBe('a');
	});
});

describe('visitChanges', () => {
	beforeEach(() => {
		// a frozen clock, as a Worker has during synchronous PHP: every write stamps the same instant
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(1_000_000);
	});
	afterEach(() => vi.useRealTimers());

	async function booted(tree: Record<string, string>) {
		const fs = memFs();
		for (const [path, text] of Object.entries(tree)) fs.put(`/project/${path}`, text);
		const session = await phpWasmInterpreter({
			factory: async () => ({ ccall: () => 0, FS: fs.fs }),
			wasm: {} as WebAssembly.Module
		}).boot(
			{
				mount: { directories: [], files: [], carried: [] },
				carried: [],
				removed: [],
				runFiles: [],
				memoryBytes: 1,
				keepWrites: true
			} as unknown as BootPlan,
			'<?php'
		);
		const seen = async () => {
			const out: Record<string, string | null> = {};
			await session.visitChanges!(async (change) => {
				out[change.path] = change.bytes === null ? null : dec.decode(change.bytes);
			});
			return out;
		};
		return { fs, seen };
	}

	it('reports nothing for files the boot left alone, and reports each new, removed or rewritten one', async () => {
		const { fs, seen } = await booted({ 'old.txt': 'kept', 'gone.txt': 'x' });
		fs.put('/project/new.txt', 'hello');
		fs.unlink('/project/gone.txt');
		expect(await seen()).toEqual({ 'new.txt': 'hello', 'gone.txt': null });
		// only the new file is read; the removed one has nothing to read
		expect(fs.reads).toEqual(['/project/new.txt']);
	});

	it('reads no file when PHP wrote nothing, so an untouched file is never read', async () => {
		const { fs, seen } = await booted({ 'a.dat': 'one', 'b.dat': 'two' });
		expect(await seen()).toEqual({});
		expect(fs.reads).toEqual([]);
	});

	it('reports a same-size rewrite in place while the clock is frozen', async () => {
		const { fs, seen } = await booted({ 'a.dat': 'one-two' });
		fs.overwrite('/project/a.dat', 'ONE-TWO');
		expect(await seen()).toEqual({ 'a.dat': 'ONE-TWO' });
	});

	it('reports a file removed and written again at the same size', async () => {
		const { fs, seen } = await booted({ 'a.dat': 'one-two' });
		fs.unlink('/project/a.dat');
		fs.put('/project/a.dat', 'ONE-TWO');
		expect(await seen()).toEqual({ 'a.dat': 'ONE-TWO' });
	});

	it('reports a same-size rewrite of an older file, and an append, and a truncation', async () => {
		const { fs, seen } = await booted({
			'r.dat': 'abcd',
			'ap.dat': 'abcd',
			'tr.dat': 'abcdef'
		});
		fs.overwrite('/project/r.dat', 'WXYZ');
		fs.overwrite('/project/ap.dat', 'EF', { append: true });
		fs.overwrite('/project/tr.dat', 'abc');
		expect(await seen()).toEqual({ 'r.dat': 'WXYZ', 'ap.dat': 'abcdEF', 'tr.dat': 'abc' });
	});

	it('reports a rename as the old path removed and the new one written', async () => {
		const { fs, seen } = await booted({ 'from.txt': 'data' });
		fs.rename('/project/from.txt', '/project/to.txt');
		expect(await seen()).toEqual({ 'from.txt': null, 'to.txt': 'data' });
	});

	it('never follows a symlink and never reports a path outside the root', async () => {
		const { fs, seen } = await booted({ 'real.txt': 'a' });
		fs.symlinkAt('/project/link', 'real.txt');
		fs.put('/outside.txt', 'x');
		expect(await seen()).toEqual({});
	});
});

/**
 * A memfs double. A file's bytes live on its node's `contents` property, and every read or write
 * of the bytes goes through that property, as memfs does: an in-place write reads `contents` and
 * changes the array, a resize or append assigns it. A rename keeps the node. Nothing here stamps a
 * time, so a test that freezes the clock sees the same result as one that does not.
 */
function memFs() {
	type Node = { dir: boolean; mode: number; contents?: Uint8Array; usedBytes?: number };
	const nodes = new Map<string, Node>([['/project', { dir: true, mode: 0o40755 }]]);
	const reads: string[] = [];
	const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));
	const need = (path: string) => {
		const node = nodes.get(path);
		if (!node) throw new Error(`ENOENT ${path}`);
		return node;
	};
	const fs = {
		analyzePath: (path: string) => ({ exists: nodes.has(path) }),
		mkdir: (path: string) => void nodes.set(path, { dir: true, mode: 0o40755 }),
		writeFile: (path: string, data: Uint8Array | string) => {
			const parent = parentOf(path);
			if (parent !== '' && !nodes.has(parent)) throw new Error('ENOENT');
			const bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data);
			const node = nodes.get(path);
			if (node && !node.dir) {
				node.contents = bytes;
				node.usedBytes = bytes.byteLength;
			} else {
				nodes.set(path, {
					dir: false,
					mode: 0o100644,
					contents: bytes,
					usedBytes: bytes.byteLength
				});
			}
		},
		readFile: (path: string) => {
			reads.push(path);
			return need(path).contents!;
		},
		readdir: (path: string) => {
			need(path);
			return [...nodes.keys()]
				.filter((key) => key !== path && parentOf(key) === path)
				.map((key) => key.slice(path.length + 1));
		},
		stat: (path: string) => lstat(path),
		lstat: (path: string) => lstat(path),
		isDir: (mode: number) => (mode & 0o170000) === 0o040000,
		symlink: (target: string, path: string) => {
			const bytes = encoder.encode(target);
			nodes.set(path, {
				dir: false,
				mode: 0o120000,
				contents: bytes,
				usedBytes: bytes.byteLength
			});
		},
		unlink: (path: string) => void nodes.delete(path),
		lookupPath: (path: string) => ({ node: need(path) })
	};
	// memfs reports the size from usedBytes, so a stat does not go through the contents property
	function lstat(path: string) {
		const node = need(path);
		return { mode: node.mode, size: node.usedBytes ?? 0 };
	}
	return {
		fs,
		reads,
		put(path: string, text: string) {
			fs.writeFile(path, encoder.encode(text));
		},
		overwrite(path: string, text: string, options: { append?: boolean } = {}) {
			const node = need(path);
			const next = encoder.encode(text);
			if (!options.append && next.byteLength === node.contents!.byteLength) {
				node.contents!.set(next);
				return;
			}
			const prior = options.append ? node.contents! : new Uint8Array();
			const bytes = new Uint8Array(prior.byteLength + next.byteLength);
			bytes.set(prior);
			bytes.set(next, prior.byteLength);
			node.contents = bytes;
			node.usedBytes = bytes.byteLength;
		},
		unlink(path: string) {
			fs.unlink(path);
		},
		rename(from: string, to: string) {
			const node = need(from);
			nodes.delete(from);
			nodes.set(to, node);
		},
		symlinkAt(path: string, target: string) {
			fs.symlink(target, path);
		}
	};
}

/** An FS double that refuses a write whose parent directory is missing, as emscripten does. */
function dirFs() {
	const dirs = new Set<string>(['']);
	const files = new Map<string, unknown>();
	const links = new Map<string, string>();
	let lookups = 0;
	const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));
	const fs = {
		analyzePath: (path: string) => {
			lookups++;
			return { exists: dirs.has(path) || files.has(path) };
		},
		mkdir: (path: string) => void dirs.add(path),
		writeFile: (path: string, data: unknown) => {
			if (!dirs.has(parentOf(path))) throw new Error('ENOENT');
			files.set(path, data);
		},
		symlink: (target: string, path: string) => {
			if (!dirs.has(parentOf(path))) throw new Error('ENOENT');
			links.set(path, target);
		}
	};
	return { dirs, files, links, fs, lookups: () => lookups };
}

// opt-in: the glue and module of a php-wasm build, such as the worker's .interp pair
const glue = process.env.BUILDSMITH_PHP_GLUE ?? '';
const wasmPath = process.env.BUILDSMITH_PHP_WASM ?? '';
const encoder = new TextEncoder();
const dec = new TextDecoder();

describe.skipIf(!existsSync(glue) || !existsSync(wasmPath))(
	'phpWasmInterpreter over a real build',
	() => {
		async function setup(
			script: string,
			{
				files,
				...extra
			}: {
				shims?: string | string[];
				files?: Record<string, string>;
				readSync?: (entry: TreeEntry) => Uint8Array;
			} = {}
		) {
			const host = createMemoryHost();
			const { handle } = await makeTree(
				host,
				files ?? { 'src/greeting.dat': 'from the tree' }
			);
			const { default: factory } = await import(/* @vite-ignore */ glue);
			const wasm = await (
				WebAssembly as unknown as {
					compile(bytes: Uint8Array): Promise<WebAssembly.Module>;
				}
			).compile(readFileSync(wasmPath));
			const runner = createWasmRunner({
				interpreter: phpWasmInterpreter({ factory, wasm, ...extra }),
				host,
				clock: Date.now,
				sliceMs: 60_000
			});
			const job: ExecutionJob = {
				operation: 'any',
				language: 'php',
				target: { os: 'any', arch: 'any', runtime: { name: 'php', version: '*' } },
				scriptDigest: await putBytes(host.blobs, encoder.encode(script)),
				input: { name: 'world' },
				limits: { memoryBytes: 256 * 1024 * 1024, deadlineMs: 60_000 },
				outputs: []
			};
			return { host, handle, runner, job };
		}
		const signal = () => new AbortController().signal;

		it('reports an append, a truncation, an unlink and a rename, with keepWrites', async () => {
			const { runner, handle, job } = await setup(
				`<?php
				file_put_contents('src/app.log', 'line two', FILE_APPEND);
				$f = fopen('src/trunc.dat', 'r+'); ftruncate($f, 4); fclose($f);
				unlink('src/gone.dat');
				rename('src/moved.dat', 'src/renamed.dat');`,
				{
					files: {
						'src/app.log': 'line one\n',
						'src/trunc.dat': 'long content',
						'src/gone.dat': 'bye',
						'src/moved.dat': 'mv'
					}
				}
			);
			const result = await runner.run({ ...job, keepWrites: true }, handle, signal());
			expect(result.exitCode).toBe(0);
			expect(result.writes).toEqual({
				'src/app.log': digestOf('sha256', encoder.encode('line one\nline two')),
				'src/trunc.dat': digestOf('sha256', encoder.encode('long')),
				'src/gone.dat': null,
				'src/moved.dat': null,
				'src/renamed.dat': digestOf('sha256', encoder.encode('mv'))
			});
		});

		it('reports a same-size rewrite in place and a new file, with keepWrites', async () => {
			const { runner, handle, job } = await setup(
				`<?php $f = fopen('src/greeting.dat', 'r+'); fwrite($f, 'FROM THE TREE'); fclose($f); file_put_contents('made.txt', 'new');`
			);
			const result = await runner.run({ ...job, keepWrites: true }, handle, signal());
			expect(result.exitCode).toBe(0);
			expect(result.writes).toEqual({
				'src/greeting.dat': digestOf('sha256', encoder.encode('FROM THE TREE')),
				'made.txt': digestOf('sha256', encoder.encode('new'))
			});
		});

		it('with a frozen clock, reports a rewrite in place and opens no other tree file', async () => {
			const tree = {
				'src/greeting.dat': 'from the tree',
				'src/other.dat': 'untouched',
				'src/third.dat': 'untouched too'
			};
			const bytesByDigest = new Map(
				Object.values(tree).map((text) => [
					digestOf('sha256', encoder.encode(text)),
					encoder.encode(text)
				])
			);
			const opened: string[] = [];
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(1_000_000);
			try {
				const { runner, handle, job } = await setup(
					`<?php $f = fopen('src/greeting.dat', 'r+'); fwrite($f, 'FROM THE TREE'); fclose($f);`,
					{
						files: tree,
						readSync: (entry) => {
							opened.push(entry.path);
							return bytesByDigest.get(entry.digest!)!;
						}
					}
				);
				const result = await runner.run({ ...job, keepWrites: true }, handle, signal());
				expect(result.exitCode).toBe(0);
				expect(result.writes).toEqual({
					'src/greeting.dat': digestOf('sha256', encoder.encode('FROM THE TREE'))
				});
				expect(opened).toEqual(['src/greeting.dat']);
			} finally {
				vi.useRealTimers();
			}
		});

		it('keeps an in-place write to a tree file that the read cache would otherwise drop', async () => {
			const mega = 2 * 1024 * 1024;
			const tree = {
				'src/a.dat': 'one-two',
				'src/big1.bin': 'x'.repeat(mega),
				'src/big2.bin': 'y'.repeat(mega),
				'src/big3.bin': 'z'.repeat(mega)
			};
			const bytesByDigest = new Map(
				Object.values(tree).map((text) => [
					digestOf('sha256', encoder.encode(text)),
					encoder.encode(text)
				])
			);
			const { runner, handle, job } = await setup(
				`<?php
$f = fopen('src/a.dat', 'r+'); fwrite($f, 'ONE-TWO'); fclose($f);
file_get_contents('src/big1.bin'); file_get_contents('src/big2.bin'); file_get_contents('src/big3.bin');
echo file_get_contents('src/a.dat');`,
				// a fresh copy per read, as a store returns; a shared buffer would keep the write alive
				{ files: tree, readSync: (entry) => bytesByDigest.get(entry.digest!)!.slice() }
			);
			const result = await runner.run({ ...job, keepWrites: true }, handle, signal());
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe('ONE-TWO');
			expect(result.writes).toEqual({
				'src/a.dat': digestOf('sha256', encoder.encode('ONE-TWO'))
			});
		}, 60_000);

		it('runs in the tree, reads the input and hands back declared outputs', async () => {
			const { host, handle, runner, job } = await setup(`<?php
$input = json_decode(file_get_contents(BUILDSMITH_INPUT), true);
mkdir('out');
file_put_contents('out/hello.txt', 'hello ' . $input['name'] . ', ' . file_get_contents('src/greeting.dat'));
echo 'done';`);
			const result = await runner.run({ ...job, outputs: ['out/'] }, handle, signal());
			expect(result).toMatchObject({ exitCode: 0, done: true });
			expect(result.stdout).toContain('done');
			const bytes = await readBytes(host.blobs, result.outputs['out/hello.txt']!);
			expect(new TextDecoder().decode(bytes!)).toBe('hello world, from the tree');
		});

		it('exits 1 when the script calls exit or hits a fatal error, with the reason on stderr', async () => {
			const stopped = await setup(`<?php fwrite(STDERR, 'refusing'); exit(2);`);
			const first = await stopped.runner.run(stopped.job, stopped.handle, signal());
			expect(first.exitCode).toBe(1);
			expect(first.stderr).toContain('refusing');
			const broken = await setup('<?php undefined_function();');
			const second = await broken.runner.run(broken.job, broken.handle, signal());
			expect(second.exitCode).toBe(1);
			expect(second.stderr).toContain('undefined_function');
		});

		it('requires the shims before the script', async () => {
			const { handle, runner, job } = await setup('<?php echo stand_in();', {
				shims: "<?php function stand_in() { return 'from a shim'; }"
			});
			const result = await runner.run(job, handle, signal());
			expect(result.stdout).toBe('from a shim');
		});

		it('requires a list of shims, each a whole file', async () => {
			const { handle, runner, job } = await setup('<?php echo second();', {
				shims: [
					"<?php function first() { return 'one'; }",
					"<?php function second() { return first() . ' two'; }"
				]
			});
			const result = await runner.run(job, handle, signal());
			expect(result.stdout).toBe('one two');
		});

		it('dumps and reads a sqlite database when the build has pdo_sqlite', async (context) => {
			const probe = await setup('<?php echo extension_loaded("pdo_sqlite") ? "yes" : "no";');
			const has = await probe.runner.run(probe.job, probe.handle, signal());
			context.skip(!has.stdout?.includes('yes'));
			const { handle, runner, job } = await setup(`<?php
$db = new PDO('sqlite:site.sqlite');
$db->exec('CREATE TABLE t (v TEXT)');
$db->exec("INSERT INTO t VALUES ('kept')");
echo $db->query('SELECT v FROM t')->fetchColumn();`);
			const result = await runner.run({ ...job, outputs: ['site.sqlite'] }, handle, signal());
			expect(result.stdout).toContain('kept');
			expect(result.outputs['site.sqlite']).toBeDefined();
		});
	}
);
