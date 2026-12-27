import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';
import { isBuildsmithError } from '../../../src/core/errors';
import type { BuildEvent, ExecutionJob } from '../../../src/core/types';
import { createIsolateRunner } from '../../../src/hosts/isolate/runner';
import { createMemoryHost } from '../../../src/hosts/memory';
import type { Bundler, IsolateCode, IsolateLoader } from '../../../src/vite/types';
import { makeTree } from '../../utils/tree';

const SECRET = 'S3cret-Admin-Value-9f2c';
const bundler = { rolldown } as unknown as Bundler;

interface Seen {
	codes: IsolateCode[];
	bodies: { root: string; out: string; env: Record<string, string> }[];
}

/** A loader that answers every request with `reply`, and records what it was given. */
function fakeLoader(reply: (signal: AbortSignal) => Promise<Response>, seen: Seen): IsolateLoader {
	return {
		load(code) {
			seen.codes.push(code);
			return {
				getEntrypoint: () => ({
					fetch: async (request: Request) => {
						seen.bodies.push(JSON.parse(await request.text()));
						return reply(request.signal);
					}
				})
			};
		}
	};
}

const answer =
	(exitCode: number, files: Record<string, string> = {}, error: string | null = null) =>
	async () =>
		Response.json({
			exitCode,
			error,
			files: Object.fromEntries(
				Object.entries(files).map(([path, text]) => [path, btoa(text)])
			)
		});

function job(over: Partial<ExecutionJob> = {}): ExecutionJob {
	return {
		operation: 'run-module',
		language: 'javascript',
		target: { os: 'any', arch: 'any', runtime: { name: 'javascript', version: '*' } },
		scriptDigest: 'sha256:0' as ExecutionJob['scriptDigest'],
		input: { entry: 'build/manifest.js' },
		limits: { memoryBytes: 128 * 1024 * 1024, deadlineMs: 5000 },
		outputs: ['build/out.json'],
		...over
	};
}

const ENTRY = `import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
export default async function ({ root, out, env }) {
	const data = readFileSync(root + '/build/data.txt', 'utf8');
	mkdirSync(out + '/build', { recursive: true });
	writeFileSync(out + '/build/out.json', JSON.stringify({ data, token: env.TOKEN }));
}
`;

async function setup(files: Record<string, string> = {}) {
	const host = createMemoryHost();
	const { handle } = await makeTree(host, {
		'build/manifest.js': ENTRY,
		'build/data.txt': 'hello',
		...files
	});
	const seen: Seen = { codes: [], bodies: [] };
	return { host, handle, seen };
}

describe('createIsolateRunner', () => {
	it('refuses other operations and languages', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const error = await runner
			.run(job({ operation: 'compile' }), handle, new AbortController().signal)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('UnsupportedFeature');
		expect(seen.codes).toHaveLength(0);
	});

	it('refuses an outbound allow list, since none is built', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const error = await runner
			.run(
				job({ network: { allow: ['api.example.com'] } }),
				handle,
				new AbortController().signal
			)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('UnsupportedFeature');
	});

	it('refuses an export name that is not an identifier', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const error = await runner
			.run(
				job({ input: { entry: 'build/manifest.js', export: 'write-blocks' } }),
				handle,
				new AbortController().signal
			)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('IntegrityMismatch');
		expect(seen.codes).toHaveLength(0);
	});

	it('names the missing entry', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const error = await runner
			.run(
				job({ input: { entry: 'build/missing.js' } }),
				handle,
				new AbortController().signal
			)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('IntegrityMismatch');
	});

	it('bundles the entry, mounts tree files, and keeps secrets out of the code', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0, { 'build/out.json': '{"ok":true}' }), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const result = await runner.run(
			job({
				mount: 'all',
				secrets: ['TOKEN'],
				input: { entry: 'build/manifest.js', secrets: { TOKEN: SECRET } }
			}),
			handle,
			new AbortController().signal
		);
		const [code] = seen.codes;
		expect(code?.globalOutbound).toBeNull();
		expect(code?.compatibilityFlags).toContain('nodejs_compat');
		expect(code?.mainModule).toBe('__buildsmith/buildsmith-entry.js');
		expect(Object.keys(code?.modules ?? {})).toEqual(
			expect.arrayContaining([
				'build/manifest.js',
				'build/data.txt',
				'__buildsmith/buildsmith-entry.js'
			])
		);
		expect(JSON.stringify(code?.modules)).not.toContain(SECRET);
		expect(seen.bodies[0]).toEqual({
			root: '/bundle',
			work: '/tmp/work',
			out: '/tmp/out',
			env: { TOKEN: SECRET }
		});
		expect(result.outputs['build/out.json']).toBeDefined();
		expect(result.exitCode).toBe(0);
	});

	it('loads one isolate per job and passes the CPU limit through', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0, { 'build/out.json': '{}' }), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		await runner.run(
			job({ limits: { memoryBytes: 1, cpuMs: 250, deadlineMs: 5000 } }),
			handle,
			new AbortController().signal
		);
		expect(seen.codes).toHaveLength(1);
		expect(seen.codes[0]?.limits).toEqual({ cpuMs: 250 });
	});

	it('reports writes over the tree only with keepWrites', async () => {
		const { host, handle, seen } = await setup({ 'build/out.json': 'old' });
		const runner = createIsolateRunner({
			loader: fakeLoader(
				answer(0, { 'build/out.json': 'new', 'build/extra.txt': 'x' }),
				seen
			),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const signal = new AbortController().signal;
		const plain = await runner.run(job(), handle, signal);
		expect(plain.writes).toBeUndefined();
		const kept = await runner.run(job({ keepWrites: true }), handle, signal);
		expect(Object.keys(kept.writes ?? {}).sort()).toEqual([
			'build/extra.txt',
			'build/out.json'
		]);
	});

	it('fails a clean exit that left a declared output unwritten', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0, {}), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const error = await runner
			.run(job(), handle, new AbortController().signal)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('IntegrityMismatch');
	});

	it('returns a throwing entry as its exit code and stderr', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(1, {}, 'Error: boom'), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const result = await runner.run(job(), handle, new AbortController().signal);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain('boom');
	});

	it('refuses output over the size cap', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0, { 'build/out.json': 'x'.repeat(2000) }), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01',
			maxOutputBytes: 1000
		});
		const error = await runner
			.run(job(), handle, new AbortController().signal)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('BudgetExhausted');
	});

	it('fails the job when the isolate stops without a result', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(async () => {
				throw new Error('CPU time limit exceeded');
			}, seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const error = await runner
			.run(
				job({ limits: { memoryBytes: 1, cpuMs: 50, deadlineMs: 5000 } }),
				handle,
				new AbortController().signal
			)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('BudgetExhausted');
	});

	it('stops at the deadline with exit code 124', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(
				(signal) =>
					new Promise<Response>((_, reject) =>
						signal.addEventListener('abort', () => reject(new Error('aborted')))
					),
				seen
			),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const result = await runner.run(
			job({ limits: { memoryBytes: 1, deadlineMs: 20 } }),
			handle,
			new AbortController().signal
		);
		expect(result.exitCode).toBe(124);
		expect(result.done).toBe(true);
	});

	it('keeps a secret out of the error when the isolate fails', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(async () => {
				throw new Error(`crash after printing ${SECRET}`);
			}, seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const error = await runner
			.run(
				job({
					secrets: ['TOKEN'],
					input: { entry: 'build/manifest.js', secrets: { TOKEN: SECRET } }
				}),
				handle,
				new AbortController().signal
			)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('BudgetExhausted');
		expect((error as Error).message).not.toContain(SECRET);
		expect((error as Error).message).toContain('[redacted:TOKEN]');
	});

	it('refuses a reported path that could leave the output directory', async () => {
		const bad = [
			'/etc/passwd',
			'../x',
			'a/../b',
			'a\\b',
			'a\0b',
			'.git/config',
			'a/.GIT/x',
			'a//b',
			'a/./b'
		];
		for (const path of bad) {
			const { host, handle, seen } = await setup();
			const runner = createIsolateRunner({
				loader: fakeLoader(answer(0, { [path]: 'x' }), seen),
				host,
				bundler,
				compatibilityDate: '2026-08-01'
			});
			const error = await runner
				.run(job({ outputs: [] }), handle, new AbortController().signal)
				.catch((e: unknown) => e);
			expect(isBuildsmithError(error) && error.code, path).toBe('PolicyDenied');
		}
	});

	it('fails with a fixed message when the isolate reply is not JSON', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			loader: fakeLoader(
				async () => new Response('<html>isolate body SECRET-LIKE</html>'),
				seen
			),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const error = await runner
			.run(job({ outputs: [] }), handle, new AbortController().signal)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('IntegrityMismatch');
		expect((error as Error).message).not.toContain('isolate body');
		expect((error as Error).message).not.toContain('SyntaxError');
	});

	it('keeps a path named __proto__ as a write, not as the prototype', async () => {
		const { host, handle, seen } = await setup();
		const runner = createIsolateRunner({
			// an object literal would drop the key; JSON.parse makes it an own property
			loader: fakeLoader(answer(0, JSON.parse('{"__proto__":"x"}')), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const result = await runner.run(
			job({ outputs: [], keepWrites: true }),
			handle,
			new AbortController().signal
		);
		expect(Object.getOwnPropertyNames(result.writes)).toEqual(['__proto__']);
		expect(Object.getPrototypeOf(result.writes)).toBe(Object.prototype);
	});

	it('reports a bundle error as a failed job, not a thrown one', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'build/manifest.js': "import './missing-module.js';\nexport default () => {};\n"
		});
		const seen: Seen = { codes: [], bodies: [] };
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const result = await runner.run(job({ outputs: [] }), handle, new AbortController().signal);
		expect(result.exitCode).toBe(1);
		expect(seen.codes).toHaveLength(0);
	});

	it('emits loading, running and output events in order, without secrets or contents', async () => {
		const { host, handle, seen } = await setup();
		const events: BuildEvent[] = [];
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0, { 'build/out.json': '{"ok":true}' }), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01',
			onEvent: (event) => events.push(event)
		});
		await runner.run(
			job({
				mount: 'all',
				secrets: ['TOKEN'],
				input: { entry: 'build/manifest.js', secrets: { TOKEN: SECRET } }
			}),
			handle,
			new AbortController().signal
		);
		const info = events.filter((event) => event.severity === 'info');
		expect(info.map((event) => event.message)).toEqual([
			'loading modules',
			'running the plugin',
			'writing outputs'
		]);
		expect(info[0]?.sub).toMatchObject({ key: 'modules', unit: 'modules' });
		expect(events.at(-1)?.sub).toMatchObject({
			key: 'outputs',
			done: 1,
			total: 1,
			unit: 'files'
		});
		expect(events.map((event) => event.seq)).toEqual(events.map((_, i) => i + 1));
		const text = JSON.stringify(events);
		expect(text).not.toContain(SECRET);
		expect(text).not.toContain('hello');
	});

	it('ends a failed job with one error event carrying the plain reason', async () => {
		const { host, handle, seen } = await setup();
		const events: BuildEvent[] = [];
		const runner = createIsolateRunner({
			loader: fakeLoader(answer(0, {}), seen),
			host,
			bundler,
			compatibilityDate: '2026-08-01',
			onEvent: (event) => events.push(event)
		});
		const error = await runner
			.run(job(), handle, new AbortController().signal)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('IntegrityMismatch');
		const last = events.at(-1);
		expect(last?.severity).toBe('error');
		expect(last?.message).toBe('the job finished and did not write build/out.json');
	});
});
