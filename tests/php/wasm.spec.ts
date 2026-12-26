import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ExecutionJob } from '../../src/core/types';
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
});

// opt-in: the glue and module of a php-wasm build, such as the worker's .interp pair
const glue = process.env.BUILDSMITH_PHP_GLUE ?? '';
const wasmPath = process.env.BUILDSMITH_PHP_WASM ?? '';
const encoder = new TextEncoder();

describe.skipIf(!existsSync(glue) || !existsSync(wasmPath))(
	'phpWasmInterpreter over a real build',
	() => {
		async function setup(script: string, extra: { shims?: string | string[] } = {}) {
			const host = createMemoryHost();
			const { handle } = await makeTree(host, { 'src/greeting.dat': 'from the tree' });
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
