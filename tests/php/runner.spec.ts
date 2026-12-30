/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isBuildsmithError } from '../../src/core/errors';
import { digestOf } from '../../src/core/hash';
import type { BuildEvent, ExecutionJob, Host } from '../../src/core/types';
import { createMemoryHost } from '../../src/hosts/memory';
import {
	buildPrelude,
	createWasmRunner,
	redact,
	type BootPlan,
	type PhpInterpreter,
	type PhpSession,
	type SliceChange,
	type SliceResult
} from '../../src/php/runner';
import { putBytes, readBytes } from '../../src/storage/cas';
import { makeTree } from '../utils/tree';

const enc = new TextEncoder();
const dec = new TextDecoder();
const SECRET = 'S3cret-Admin-Value-9f2c';

interface Fake extends PhpInterpreter {
	boots: BootPlan[];
	preludes: string[];
	runs: { cursor?: string; sliceMs?: number; aborted: () => boolean }[];
	closed: number;
	files: Map<string, Uint8Array>;
}

/** An interpreter whose slices come from `script`, one call per slice across all boots. */
function fake(script: (n: number, plan: BootPlan) => SliceResult | Promise<SliceResult>): Fake {
	let n = 0;
	const self: Fake = {
		capabilities: [{ language: 'php', operations: ['provision'] }],
		boots: [],
		preludes: [],
		runs: [],
		closed: 0,
		files: new Map(),
		async boot(plan, prelude) {
			self.boots.push(plan);
			self.preludes.push(prelude);
			const session: PhpSession = {
				async run(_entry, _input, options) {
					self.runs.push({
						cursor: options.cursor,
						sliceMs: options.sliceMs,
						aborted: () => options.signal.aborted
					});
					return script(++n, plan);
				},
				async readFile(path) {
					return self.files.get(path) ?? null;
				},
				async listFiles(dir) {
					const files = [...self.files.keys()].filter((p) => p.startsWith(`${dir}/`));
					const dirs = new Set<string>();
					for (const file of files) {
						const parts = file.split('/');
						for (let i = 1; i < parts.length; i++)
							dirs.add(parts.slice(0, i).join('/'));
					}
					return { files, dirs: [...dirs].filter((d) => d.startsWith(`${dir}/`)) };
				},
				async close() {
					self.closed++;
				}
			};
			return session;
		}
	};
	return self;
}

const slice = (over: Partial<SliceResult> = {}): SliceResult => ({
	exit: 0,
	stdout: '',
	stderr: '',
	done: false,
	changed: [],
	...over
});

async function setup(
	interp: Fake,
	files: Record<string, string> = {
		'index.php': '<?php',
		'sites/default/default.settings.php': '<?php'
	},
	options: { clock?: () => number; events?: BuildEvent[]; host?: Host } = {}
) {
	const host = options.host ?? createMemoryHost();
	const { handle } = await makeTree(host, files);
	const scriptDigest = await putBytes(host.blobs, enc.encode('<?php echo 1;'));
	const runner = createWasmRunner({
		interpreter: interp,
		host,
		clock: options.clock ?? ticking(),
		sliceMs: 750,
		carryRoots: ['sites/default/files', '/tmp'],
		onEvent: options.events ? (e) => options.events!.push(e) : undefined
	});
	const job = (over: Partial<ExecutionJob> = {}): ExecutionJob => ({
		operation: 'provision',
		language: 'php',
		target: { os: 'any', arch: 'any', runtime: { name: 'php', version: '*' } },
		scriptDigest,
		input: { webroot: '.' },
		limits: { memoryBytes: 256 * 1024 * 1024, cpuMs: 9000, deadlineMs: 10_000 },
		outputs: [],
		...over
	});
	return { host, handle, runner, job, scriptDigest };
}

const signal = () => new AbortController().signal;

// every read moves time on by 10 ms, so a 1 ms deadline always cuts after the first slice
const ticking = () => {
	let now = 0;
	return () => (now += 10);
};

describe('createWasmRunner slice loop', () => {
	it('boots once, runs slices to the end and passes each interpreter cursor back', async () => {
		const interp = fake((n) =>
			slice({
				done: n === 3,
				cursor: `c${n}`,
				stdout: `out${n};`,
				stderr: n === 3 ? 'warn' : ''
			})
		);
		const { runner, handle, job } = await setup(interp);
		const result = await runner.run(job(), handle, signal());
		expect(interp.boots).toHaveLength(1);
		expect(interp.runs.map((r) => r.cursor)).toEqual([undefined, 'c1', 'c2']);
		expect(interp.runs.every((r) => r.sliceMs === 750)).toBe(true);
		expect(result).toMatchObject({
			done: true,
			exitCode: 0,
			stdout: 'out1;out2;out3;',
			stderr: 'warn'
		});
		expect(result.cursor).toBeUndefined();
		expect(interp.closed).toBe(1);
	});

	it('writes the input as a file next to the entry script and keeps both out of the tree', async () => {
		const interp = fake(() => slice({ done: true }));
		const { runner, handle, job } = await setup(interp);
		await runner.run(
			job({ input: { webroot: 'web', note: "it's `quoted` $(rm)" } }),
			handle,
			signal()
		);
		const [plan] = interp.boots;
		const [entry, input] = plan!.runFiles;
		expect(dec.decode(entry!.bytes)).toBe('<?php echo 1;');
		expect(JSON.parse(dec.decode(input!.bytes))).toEqual({
			webroot: 'web',
			note: "it's `quoted` $(rm)"
		});
		expect(interp.preludes[0]).toContain(JSON.stringify(input!.path));
	});

	it('passes limits to the boot plan and echoes them in the result', async () => {
		const interp = fake(() => slice({ done: true }));
		const { runner, handle, job } = await setup(interp);
		const result = await runner.run(
			job({
				limits: { memoryBytes: 123_456_789, cpuMs: 4321, deadlineMs: 5000 },
				network: { allow: ['example.test'] }
			}),
			handle,
			signal()
		);
		expect(interp.boots[0]).toMatchObject({
			memoryBytes: 123_456_789,
			cpuMs: 4321,
			network: { allow: ['example.test'] }
		});
		expect(result.limits).toEqual({ memoryBytes: 123_456_789, cpuMs: 4321 });
	});

	it('returns a nonzero exit as a result, not an error', async () => {
		const interp = fake(() => slice({ done: true, exit: 3, stderr: 'boom' }));
		const { runner, handle, job } = await setup(interp);
		expect(await runner.run(job(), handle, signal())).toMatchObject({
			exitCode: 3,
			done: true,
			stderr: 'boom'
		});
	});

	it('refuses an operation the interpreter does not list', async () => {
		const interp = fake(() => slice({ done: true }));
		const { runner, handle, job } = await setup(interp);
		await expect(
			runner.run(job({ operation: 'other' }), handle, signal())
		).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
		expect(interp.boots).toHaveLength(0);
	});

	it('lists the interpreter capabilities', async () => {
		const interp = fake(() => slice({ done: true }));
		const { runner } = await setup(interp);
		expect(runner.capabilities).toEqual(interp.capabilities);
	});
});

describe('deadline and resume', () => {
	it('hands each slice its output and waits before it asks for the next', async () => {
		const order: string[] = [];
		const interp = fake((n) => {
			order.push(`run ${n}`);
			return slice({ stdout: `out ${n}`, done: n === 2, cursor: n === 2 ? undefined : 'c' });
		});
		const { runner, handle, job } = await setup(interp);
		await runner.run(
			job({
				onSlice: async ({ stdout }) => {
					await new Promise((resolve) => setTimeout(resolve, 2));
					order.push(stdout);
				}
			}),
			handle,
			signal()
		);
		expect(order).toEqual(['run 1', 'out 1', 'run 2', 'out 2']);
	});

	it('stops at the deadline of the injected clock when the script never finishes', async () => {
		let now = 1000;
		const interp = fake((n) => {
			now += 100;
			return slice({ cursor: `c${n}` });
		});
		const { runner, handle, job } = await setup(interp, undefined, { clock: () => now });
		const result = await runner.run(
			job({ limits: { memoryBytes: 1 << 28, deadlineMs: 350 } }),
			handle,
			signal()
		);
		expect(result.done).toBe(false);
		expect(interp.runs).toHaveLength(4);
		expect(result.cursor).toBeTypeOf('string');
		expect(result.wallMs).toBe(400);
		expect(result.outputs).toEqual({});
	});

	it('resumes from job.resume: interpreter cursor, carried files and slice count come back', async () => {
		let now = 0;
		const interp = fake((n) => {
			now += 100;
			return n === 1
				? slice({
						cursor: 'interp-1',
						changed: [{ path: 'sites/default/files/a.dat', bytes: enc.encode('first') }]
					})
				: slice({ done: true, cursor: undefined });
		});
		const { runner, handle, job, host } = await setup(interp, undefined, { clock: () => now });
		const first = await runner.run(
			job({ limits: { memoryBytes: 1 << 28, deadlineMs: 50 } }),
			handle,
			signal()
		);
		expect(first.done).toBe(false);
		const second = await runner.run(job({ resume: first.cursor }), handle, signal());
		expect(second.done).toBe(true);
		expect(interp.boots).toHaveLength(2);
		expect(interp.boots[1]!.cursor).toBe('interp-1');
		expect(interp.runs[1]!.cursor).toBe('interp-1');
		const carried = interp.boots[1]!.carried;
		expect(carried.map((f) => f.path)).toEqual(['sites/default/files/a.dat']);
		expect(dec.decode(await interp.boots[1]!.read(carried[0]!))).toBe('first');
		expect(JSON.parse(first.cursor!).slice).toBe(1);
		expect(await host.blobs.has(digestOf('sha256', enc.encode('first')))).toBe(true);
	});

	it('carries a declared output written outside every carry root', async () => {
		let now = 0;
		const interp = fake((n) => {
			now += 100;
			return n === 1
				? slice({
						cursor: 'c1',
						changed: [
							{ path: 'out/part-0', bytes: enc.encode('a') },
							{ path: 'report.json', bytes: enc.encode('{}') },
							{ path: 'scratch.txt', bytes: enc.encode('lost') }
						]
					})
				: slice({ done: true, cursor: undefined });
		});
		const { runner, handle, job } = await setup(interp, undefined, { clock: () => now });
		const outputs = ['out/', 'report.json'];
		const first = await runner.run(
			job({ outputs, limits: { memoryBytes: 1 << 28, deadlineMs: 50 } }),
			handle,
			signal()
		);
		interp.files.set('out/part-0', enc.encode('a'));
		interp.files.set('report.json', enc.encode('{}'));
		await runner.run(job({ outputs, resume: first.cursor }), handle, signal());
		expect(interp.boots[1]!.carried.map((f) => f.path).sort()).toEqual([
			'out/part-0',
			'report.json'
		]);
	});

	it('abandons a slice that never returns and reports the last committed state', async () => {
		let calls = 0;
		const interp = fake((n) => {
			calls = n;
			if (n === 1)
				return slice({
					cursor: 'one',
					changed: [{ path: 'sites/default/files/k.dat', bytes: enc.encode('kept') }]
				});
			return new Promise<SliceResult>(() => undefined);
		});
		const { runner, handle, job } = await setup(interp, undefined, { clock: () => Date.now() });
		const started = Date.now();
		const result = await runner.run(
			job({ limits: { memoryBytes: 1 << 28, deadlineMs: 150 } }),
			handle,
			signal()
		);
		expect(Date.now() - started).toBeLessThan(2000);
		expect(calls).toBe(2);
		expect(result.done).toBe(false);
		expect(interp.runs[1]!.aborted()).toBe(true);
		expect(JSON.parse(result.cursor!)).toMatchObject({ slice: 1, interp: 'one' });
		expect(Object.keys(JSON.parse(result.cursor!).carried)).toEqual([
			'sites/default/files/k.dat'
		]);
		expect(interp.closed).toBe(1);
	});

	it('stops between slices when the caller aborts', async () => {
		const controller = new AbortController();
		const interp = fake((n) => {
			if (n === 2) controller.abort();
			return slice({ cursor: `c${n}` });
		});
		const { runner, handle, job } = await setup(interp);
		const result = await runner.run(job(), handle, controller.signal);
		expect(result.done).toBe(false);
		expect(interp.runs).toHaveLength(2);
	});

	it('refuses a cursor from a different input or a cursor it did not write', async () => {
		const interp = fake((n) => slice({ cursor: `c${n}` }));
		const { runner, handle, job } = await setup(interp);
		const cut = await runner.run(
			job({ limits: { memoryBytes: 1 << 28, deadlineMs: 1 } }),
			handle,
			signal()
		);
		const clone = job({ input: { webroot: 'other' }, resume: cut.cursor });
		await expect(runner.run(clone, handle, signal())).rejects.toMatchObject({
			code: 'Conflict'
		});
		await expect(
			runner.run(
				job({ resume: '{"v":1,"bind":"sha256:0","slice":0,"carried":{}}' }),
				handle,
				signal()
			)
		).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
		await expect(
			runner.run(job({ resume: 'not json' }), handle, signal())
		).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
	});
});

describe('mount and carried files', () => {
	it('hands the interpreter every directory even when all of its files are skipped', async () => {
		const interp = fake(() => slice({ done: true }));
		const { runner, handle, job } = await setup(interp, {
			'core/modules/media/images/icons/a.png': 'x',
			'core/modules/media/images/icons/b.jpg': 'x',
			'index.php': '<?php'
		});
		await runner.run(job(), handle, signal());
		const plan = interp.boots[0]!.mount;
		expect(plan.directories).toContain('core/modules/media/images/icons');
		expect(plan.files.map((f) => f.path)).toEqual(['index.php']);
		expect(plan.directories).toContain('sites/default/files');
	});

	it('commits changed files between slices, ignores writes outside the roots and diffs cumulative reports', async () => {
		const interp = fake((n) =>
			n === 1
				? slice({
						cursor: 'a',
						changed: [
							{ path: 'sites/default/files/a.dat', bytes: enc.encode('v1') },
							{ path: 'vendor/leak.php', bytes: enc.encode('no') }
						]
					})
				: slice({
						done: true,
						changed: [
							{ path: 'sites/default/files/a.dat', bytes: enc.encode('v1') },
							{ path: 'sites/default/files/b.dat', bytes: enc.encode('v2') },
							{ path: 'sites/default/files/old.dat', bytes: null }
						]
					})
		);
		const files = {
			'index.php': '<?php',
			'sites/default/files/old.dat': 'from the tree'
		};
		const events: BuildEvent[] = [];
		const { runner, handle, job, host } = await setup(interp, files, { events });
		const cut = await runner.run(
			job({ limits: { memoryBytes: 1 << 28, deadlineMs: 1 } }),
			handle,
			signal()
		);
		const afterFirst = JSON.parse(cut.cursor!).carried;
		expect(Object.keys(afterFirst)).toEqual(['sites/default/files/a.dat']);
		expect(await readBytes(host.blobs, afterFirst['sites/default/files/a.dat'].digest)).toEqual(
			enc.encode('v1')
		);
		expect(afterFirst['sites/default/files/a.dat'].size).toBe(2);
		const done = await runner.run(job({ resume: cut.cursor }), handle, signal());
		expect(done.done).toBe(true);
		const resumed = interp.boots[1]!;
		expect(resumed.carried.map((f) => f.path)).toEqual(['sites/default/files/a.dat']);
		expect(resumed.removed).toEqual([]);
		expect(events.some((e) => e.severity === 'info')).toBe(true);
	});

	it('records a removed tree file in the cursor and restores the removal on resume', async () => {
		const interp = fake((n) =>
			n === 1
				? slice({
						cursor: 'a',
						changed: [{ path: 'sites/default/files/old.dat', bytes: null }]
					})
				: slice({ done: true })
		);
		const { runner, handle, job } = await setup(interp, {
			'index.php': '<?php',
			'sites/default/files/old.dat': 'x'
		});
		const cut = await runner.run(
			job({ limits: { memoryBytes: 1 << 28, deadlineMs: 1 } }),
			handle,
			signal()
		);
		expect(JSON.parse(cut.cursor!).carried).toEqual({ 'sites/default/files/old.dat': null });
		await runner.run(job({ resume: cut.cursor }), handle, signal());
		expect(interp.boots[1]!.removed).toEqual(['sites/default/files/old.dat']);
	});
});

describe('outputs', () => {
	it('hashes declared files into the blob store and expands a directory output', async () => {
		const interp = fake(() => slice({ done: true }));
		interp.files.set('out/result.json', enc.encode('{"ok":true}'));
		interp.files.set('site/files/a/b.dat', enc.encode('bee'));
		const { runner, handle, job, host } = await setup(interp);
		const result = await runner.run(
			job({ outputs: ['out/result.json', 'site/files/'] }),
			handle,
			signal()
		);
		expect(result.outputs['out/result.json']).toBe(
			digestOf('sha256', enc.encode('{"ok":true}'))
		);
		expect(result.outputs['site/files/a/b.dat']).toBe(digestOf('sha256', enc.encode('bee')));
		expect(result.outputs['site/files/a/']).toBe(digestOf('sha256', new Uint8Array(0)));
		expect(await host.blobs.has(result.outputs['out/result.json']!)).toBe(true);
	});

	it('fails when a clean exit leaves a declared output unwritten but not on a failing exit', async () => {
		const clean = fake(() => slice({ done: true }));
		const a = await setup(clean);
		await expect(
			a.runner.run(a.job({ outputs: ['missing.json'] }), a.handle, signal())
		).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
		const failing = fake(() => slice({ done: true, exit: 1 }));
		const b = await setup(failing);
		const result = await b.runner.run(b.job({ outputs: ['missing.json'] }), b.handle, signal());
		expect(result).toMatchObject({ exitCode: 1, outputs: {} });
	});
});

describe('secrets', () => {
	const withSecret = (over: Partial<ExecutionJob> = {}) => ({
		input: { webroot: '.', secrets: { adminPassword: SECRET } },
		secrets: ['adminPassword'],
		...over
	});

	it('reaches PHP through the input file only and never appears in the result or events', async () => {
		const interp = fake(() =>
			slice({ done: true, stdout: `password is ${SECRET}`, stderr: `bad ${SECRET} again` })
		);
		interp.files.set('r.json', enc.encode('{}'));
		const events: BuildEvent[] = [];
		const { runner, handle, job } = await setup(interp, undefined, { events });
		const result = await runner.run(job(withSecret({ outputs: ['r.json'] })), handle, signal());
		const inputFile = dec.decode(interp.boots[0]!.runFiles[1]!.bytes);
		expect(inputFile).toContain(SECRET);
		expect(JSON.stringify(result)).not.toContain(SECRET);
		expect(JSON.stringify(events)).not.toContain(SECRET);
		expect(result.stdout).toBe('password is [redacted:adminPassword]');
		expect(interp.preludes[0]).not.toContain(SECRET);
		expect(JSON.stringify(interp.boots[0]!.mount)).not.toContain(SECRET);
	});

	it('keeps the secret out of the cursor and out of an error thrown by the interpreter', async () => {
		const cutting = fake(() => slice({ cursor: `i-${SECRET.length}`, stdout: SECRET }));
		const a = await setup(cutting);
		const cut = await a.runner.run(
			a.job(withSecret({ limits: { memoryBytes: 1 << 28, deadlineMs: 1 } })),
			a.handle,
			signal()
		);
		expect(cut.cursor).not.toContain(SECRET);

		const throwing = fake(() => {
			throw new Error(`fatal near ${SECRET}`);
		});
		const b = await setup(throwing);
		const error = await b.runner
			.run(b.job(withSecret()), b.handle, signal())
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error)).toBe(true);
		expect(JSON.stringify((error as Error).message)).not.toContain(SECRET);
		expect(JSON.stringify(error)).not.toContain(SECRET);
		expect((error as Error).message).toContain('[redacted:adminPassword]');
	});

	it('refuses a declared secret that has no value', async () => {
		const interp = fake(() => slice({ done: true }));
		const { runner, handle, job } = await setup(interp);
		await expect(
			runner.run(
				job({ secrets: ['adminPassword'], input: { webroot: '.' } }),
				handle,
				signal()
			)
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('does not tie the cursor to secret values, so a resume may use fresh ones', async () => {
		const interp = fake((n) => slice({ cursor: `c${n}`, done: n > 1 }));
		const { runner, handle, job } = await setup(interp);
		const cut = await runner.run(
			job(withSecret({ limits: { memoryBytes: 1 << 28, deadlineMs: 1 } })),
			handle,
			signal()
		);
		const next = withSecret({
			input: { webroot: '.', secrets: { adminPassword: 'another-value' } }
		});
		const done = await runner.run(job({ ...next, resume: cut.cursor }), handle, signal());
		expect(done.done).toBe(true);
	});

	it('redact replaces the longest value first', () => {
		expect(redact('abcd abc', { short: 'abc', long: 'abcd' })).toBe(
			'[redacted:long] [redacted:short]'
		);
	});

	it('redact also replaces the JSON-escaped form of a value', () => {
		const secret = 'a"b\\c';
		const echoed = JSON.stringify({ password: secret });
		expect(redact(echoed, { pw: secret })).toBe('{"password":"[redacted:pw]"}');
		expect(redact('password: "a\\"b\\\\c"', { pw: secret })).toBe('password: "[redacted:pw]"');
	});
});

describe('prelude', () => {
	it('defines the CLI constants only when they are missing and names the input file', () => {
		const prelude = buildPrelude('/.buildsmith/input.json');
		for (const name of ['STDIN', 'STDOUT', 'STDERR']) {
			expect(prelude).toContain(`if (!defined('${name}'))`);
		}
		expect(prelude).toContain('"/.buildsmith/input.json"');
	});
});

describe('keepWrites', () => {
	// a fake whose session visits `changes[boot]` at the end of each call, as a wasm session does
	function visiting(
		script: (n: number) => SliceResult | Promise<SliceResult>,
		changes: SliceChange[][]
	): Fake {
		const interp = fake(script);
		const boot = interp.boot;
		let index = 0;
		interp.boot = async (plan, prelude) => {
			const session = await boot(plan, prelude);
			const mine = changes[index++] ?? [];
			return {
				...session,
				visitChanges: async (visit) => {
					for (const change of mine) await visit(change);
				}
			};
		};
		return interp;
	}
	const tree = { 'src/a.dat': 'one', 'src/b.dat': 'two', 'src/c.dat': 'three' };

	it('writes what differs from the tree: changed, new, removed; not a file back at its tree bytes', async () => {
		const interp = visiting(
			() => slice({ done: true }),
			[
				[
					{ path: 'src/a.dat', bytes: enc.encode('one-changed') },
					{ path: 'src/b.dat', bytes: null },
					{ path: 'src/c.dat', bytes: enc.encode('three') },
					{ path: 'new.txt', bytes: enc.encode('fresh') }
				]
			]
		);
		const { runner, handle, job } = await setup(interp, tree);
		const result = await runner.run(job({ keepWrites: true }), handle, signal());
		expect(interp.boots[0]!.keepWrites).toBe(true);
		expect(result.writes).toEqual({
			'src/a.dat': digestOf('sha256', enc.encode('one-changed')),
			'src/b.dat': null,
			'new.txt': digestOf('sha256', enc.encode('fresh'))
		});
	});

	it('mounts every tree file for a job that asks, archives and images included', async () => {
		const files = {
			'index.php': '<?php',
			'pkg/child.zip': 'zip',
			'media/a.png': 'png',
			'tests/unit.php': '<?php'
		};
		const mounted = async (over: Partial<ExecutionJob>) => {
			const interp = fake(() => slice({ done: true }));
			const { runner, handle, job } = await setup(interp, files);
			await runner.run(job(over), handle, signal());
			return interp.boots[0]!.mount.files.map((entry) => entry.path).sort();
		};
		expect(await mounted({})).toEqual(['index.php']);
		expect(await mounted({ mount: 'assets' })).toEqual([
			'index.php',
			'media/a.png',
			'pkg/child.zip'
		]);
		expect(await mounted({ mount: 'all' })).toEqual(Object.keys(files).sort());
	});

	it('reports no writes for a job that does not keep them, and does not visit its session', async () => {
		const interp = visiting(
			() => slice({ done: true }),
			[[{ path: 'new.txt', bytes: enc.encode('fresh') }]]
		);
		const { runner, handle, job } = await setup(interp, tree);
		const result = await runner.run(job(), handle, signal());
		expect(result.writes).toBeUndefined();
		expect(interp.boots[0]!.keepWrites).toBeFalsy();
	});

	it('folds a cut call into the cursor, and a resumed call carries and removes the same files', async () => {
		let now = 0;
		const interp = visiting(
			(n) => {
				now += 100;
				return n === 1 ? slice({ cursor: 'c1' }) : slice({ done: true });
			},
			[
				[
					{ path: 'new.txt', bytes: enc.encode('fresh') },
					{ path: 'src/b.dat', bytes: null }
				],
				[]
			]
		);
		const { runner, handle, job } = await setup(interp, tree, { clock: () => now });
		const first = await runner.run(
			job({ keepWrites: true, limits: { memoryBytes: 1 << 28, deadlineMs: 50 } }),
			handle,
			signal()
		);
		expect(first.done).toBe(false);
		expect(first.writes).toBeUndefined();
		const second = await runner.run(
			job({ keepWrites: true, resume: first.cursor }),
			handle,
			signal()
		);
		const carried = interp.boots[1]!.carried;
		expect(carried.map((f) => f.path)).toEqual(['new.txt']);
		expect(dec.decode(await interp.boots[1]!.read(carried[0]!))).toBe('fresh');
		expect(interp.boots[1]!.removed).toEqual(['src/b.dat']);
		expect(second.writes).toEqual({
			'new.txt': digestOf('sha256', enc.encode('fresh')),
			'src/b.dat': null
		});
	});

	it('reads no carried blob before the first PHP run of a resumed call, and reads each one when the boot asks', async () => {
		const names = ['a.dat', 'b.dat', 'c.dat'];
		let now = 0;
		const interp = visiting(
			(n) => {
				now += 100;
				return n === 1 ? slice({ cursor: 'c1' }) : slice({ done: true });
			},
			[[...names.map((name) => ({ path: `src/${name}`, bytes: enc.encode(name) }))], []]
		);
		const { host, runner, handle, job } = await setup(interp, tree, { clock: () => now });
		const cut = await runner.run(
			job({ keepWrites: true, limits: { memoryBytes: 1 << 28, deadlineMs: 50 } }),
			handle,
			signal()
		);
		expect(cut.done).toBe(false);
		const digests: string[] = names.map((name) => digestOf('sha256', enc.encode(name)));
		const gets: string[] = [];
		const get = host.blobs.get.bind(host.blobs);
		host.blobs.get = (key, range) => {
			gets.push(key);
			return get(key, range);
		};
		let readsAtBoot: number | undefined;
		const boot = interp.boot;
		interp.boot = async (plan, prelude) => {
			readsAtBoot = gets.filter((key) => digests.includes(key)).length;
			return boot(plan, prelude);
		};
		await runner.run(job({ keepWrites: true, resume: cut.cursor }), handle, signal());
		expect(readsAtBoot).toBe(0);
		const plan = interp.boots[1]!;
		expect(plan.carried.map((f) => f.path).sort()).toEqual(names.map((n) => `src/${n}`).sort());
		for (const entry of plan.carried) await plan.read(entry);
		expect(gets.filter((key) => digests.includes(key))).toHaveLength(3);
	});

	it('mounts a carried file the skip rule would drop, at its carried bytes', async () => {
		const interp = fake((n) =>
			n === 1
				? slice({
						cursor: 'c1',
						changed: [
							{ path: 'sites/default/files/notes.txt', bytes: enc.encode('v2') }
						]
					})
				: slice({ done: true })
		);
		const { runner, handle, job } = await setup(interp, {
			'index.php': '<?php',
			'sites/default/files/notes.txt': 'v1'
		});
		const cut = await runner.run(
			job({ limits: { memoryBytes: 1 << 28, deadlineMs: 1 } }),
			handle,
			signal()
		);
		await runner.run(job({ resume: cut.cursor }), handle, signal());
		const plan = interp.boots[1]!;
		expect(plan.mount.files.map((f) => f.path)).not.toContain('sites/default/files/notes.txt');
		const [carried] = plan.carried;
		expect(carried).toMatchObject({ path: 'sites/default/files/notes.txt', size: 2 });
		expect(dec.decode(await plan.read(carried!))).toBe('v2');
	});

	it('leaves out what an abandoned slice wrote, since its position was never committed', async () => {
		const interp = visiting(
			(n) => (n === 1 ? slice({ cursor: 'one' }) : new Promise<SliceResult>(() => undefined)),
			[[{ path: 'x.txt', bytes: enc.encode('discarded') }]]
		);
		const { runner, handle, job } = await setup(interp, tree, { clock: () => Date.now() });
		const result = await runner.run(
			job({ keepWrites: true, limits: { memoryBytes: 1 << 28, deadlineMs: 150 } }),
			handle,
			signal()
		);
		expect(result.done).toBe(false);
		expect(JSON.parse(result.cursor!).carried).toEqual({});
	});

	it('refuses a keepWrites job on an interpreter that cannot visit the files it wrote', async () => {
		const interp = fake(() => slice({ done: true }));
		const { runner, handle, job } = await setup(interp, tree);
		const error = await runner.run(job({ keepWrites: true }), handle, signal()).catch((e) => e);
		expect(isBuildsmithError(error)).toBe(true);
		expect(error.code).toBe('UnsupportedFeature');
	});
});

describe('import boundary', () => {
	const walk = (dir: string): string[] =>
		readdirSync(dir).flatMap((name) => {
			const path = join(dir, name);
			return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
		});

	it('keeps node modules out of everything that runs in a Worker', () => {
		const files = [
			...['core', 'php', 'cms', 'composer'].flatMap((dir) =>
				walk(join(__dirname, '../../src', dir))
			)
		];
		expect(files.length).toBeGreaterThan(0);
		const offenders = files.filter((file) =>
			/(from\s+|import\(\s*|require\(\s*)['"]node:/.test(readFileSync(file, 'utf8'))
		);
		expect(offenders).toEqual([]);
	});
});
