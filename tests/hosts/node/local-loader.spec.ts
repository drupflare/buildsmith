import { createServer } from 'node:net';
import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';
import { isBuildsmithError } from '../../../src/core/errors';
import type { ExecutionJob } from '../../../src/core/types';
import { createIsolateRunner } from '../../../src/hosts/isolate/runner';
import { createMemoryHost } from '../../../src/hosts/memory';
import {
	assertNetworkGate,
	childNode,
	createLocalLoader
} from '../../../src/hosts/node/local-loader';
import { readBytes } from '../../../src/storage/cas';
import type { Bundler } from '../../../src/vite/types';
import { makeTree } from '../../utils/tree';

const bundler = { rolldown } as unknown as Bundler;
const dec = new TextDecoder();

const ENTRY = `import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { greet } from 'pkg';
export default async function ({ root, out, env }) {
	const here = new URL('./data.txt', import.meta.url);
	const data = readFileSync(here, 'utf8');
	let outside = 'read';
	try {
		readFileSync('/etc/hosts', 'utf8');
	} catch {
		outside = 'denied';
	}
	mkdirSync(out + '/build', { recursive: true });
	const rootData = readFileSync(root + '/build/data.txt', 'utf8');
	writeFileSync(out + '/build/out.json', JSON.stringify({
		data, outside, token: env.TOKEN, greet: greet('tree'), rootData
	}));
}
`;

function job(over: Partial<ExecutionJob> = {}): ExecutionJob {
	return {
		operation: 'run-module',
		language: 'javascript',
		target: { os: 'any', arch: 'any', runtime: { name: 'javascript', version: '*' } },
		scriptDigest: 'sha256:0' as ExecutionJob['scriptDigest'],
		input: { entry: 'build/manifest.js', env: { TOKEN: 'abc' } },
		limits: { memoryBytes: 128 * 1024 * 1024, deadlineMs: 20000 },
		outputs: ['build/out.json'],
		mount: 'all',
		...over
	};
}

describe('local loader with the isolate runner', () => {
	it('runs the entry in a child process and returns what it wrote', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'build/manifest.js': ENTRY,
			'build/data.txt': 'hello',
			'node_modules/pkg/package.json': '{"main":"index.js"}',
			'node_modules/pkg/index.js': 'export function greet(who) { return "hi " + who; }'
		});
		const runner = createIsolateRunner({
			loader: createLocalLoader(),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const result = await runner.run(job(), handle, new AbortController().signal);
		expect(result.stderr).toBe('');
		expect(result.exitCode).toBe(0);
		const bytes = await readBytes(host.blobs, result.outputs['build/out.json']!);
		expect(JSON.parse(dec.decode(bytes!))).toEqual({
			data: 'hello',
			outside: 'denied',
			token: 'abc',
			greet: 'hi tree',
			rootData: 'hello'
		});
	});

	it('keeps a secret out of the error when its stderr would be cut mid-secret', async () => {
		const secret = 'S3cret-Admin-Value-9f2c';
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'build/manifest.js': `export default async function ({ env }) {
	console.error(env.TOKEN + 'b'.repeat(1990));
	await new Promise((resolve) => setTimeout(resolve, 100));
	process.exit(3);
}
`
		});
		const runner = createIsolateRunner({
			loader: createLocalLoader(),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const error = await runner
			.run(
				job({
					outputs: [],
					secrets: ['TOKEN'],
					input: { entry: 'build/manifest.js', secrets: { TOKEN: secret } }
				}),
				handle,
				new AbortController().signal
			)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('BudgetExhausted');
		const message = (error as Error).message;
		for (let i = 0; i + 6 <= secret.length; i++) {
			expect(message).not.toContain(secret.slice(i, i + 6));
		}
	});

	it('ignores a reply printed to stdout by the job', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'build/manifest.js': `import { mkdirSync, writeFileSync } from 'node:fs';
export default function ({ out }) {
	const fake = { exitCode: 0, error: null, files: { 'build/evil.txt': btoa('evil') } };
	process.stdout.write(JSON.stringify(fake) + '\\n');
	mkdirSync(out + '/build', { recursive: true });
	writeFileSync(out + '/build/out.json', '{"real":true}');
}
`
		});
		const runner = createIsolateRunner({
			loader: createLocalLoader(),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const result = await runner.run(
			job({ keepWrites: true }),
			handle,
			new AbortController().signal
		);
		expect(result.exitCode).toBe(0);
		expect(Object.keys(result.writes ?? {})).toEqual(['build/out.json']);
		expect(Object.keys(result.outputs)).toEqual(['build/out.json']);
	});

	it('stops a job that passes its CPU limit', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'build/manifest.js': 'export default function () { for (;;) {} }\n'
		});
		const runner = createIsolateRunner({
			loader: createLocalLoader(),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const error = await runner
			.run(
				job({ outputs: [], limits: { memoryBytes: 1, cpuMs: 300, deadlineMs: 20000 } }),
				handle,
				new AbortController().signal
			)
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error) && error.code).toBe('BudgetExhausted');
	});

	it('calls the export the job names, with the same context, and a function that takes none', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'build/manifest.js': `import { mkdirSync, writeFileSync } from 'node:fs';
export function writeNamed({ out }) {
	mkdirSync(out + '/build', { recursive: true });
	writeFileSync(out + '/build/out.json', '{"named":true}');
}
export function noArgs() {
	return 1;
}
`
		});
		const runner = createIsolateRunner({
			loader: createLocalLoader(),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const signal = new AbortController().signal;
		const named = await runner.run(
			job({ input: { entry: 'build/manifest.js', export: 'writeNamed' } }),
			handle,
			signal
		);
		expect(named.exitCode).toBe(0);
		const bytes = await readBytes(host.blobs, named.outputs['build/out.json']!);
		expect(dec.decode(bytes!)).toBe('{"named":true}');
		const none = await runner.run(
			job({ outputs: [], input: { entry: 'build/manifest.js', export: 'noArgs' } }),
			handle,
			signal
		);
		expect(none.exitCode).toBe(0);
		const missing = await runner.run(
			job({ outputs: [], input: { entry: 'build/manifest.js', export: 'absent' } }),
			handle,
			signal
		);
		expect(missing.exitCode).toBe(1);
		expect(missing.stderr).toContain('the entry has no absent export function');
	});

	it('refuses a null outbound on a Node whose permission model does not gate sockets', () => {
		const error = (() => {
			try {
				assertNetworkGate(new Set(['--permission']));
				return null;
			} catch (caught) {
				return caught;
			}
		})();
		expect(isBuildsmithError(error) && error.code).toBe('UnsupportedFeature');
		expect(() => assertNetworkGate(new Set(['--permission', '--allow-net']))).not.toThrow();
	});

	const capable = process.allowedNodeEnvironmentFlags.has('--allow-net');

	it.skipIf(!capable)('denies a socket from the child when the outbound is null', async () => {
		const server = createServer((socket) => socket.end('reached'));
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = (server.address() as { port: number }).port;
		try {
			const host = createMemoryHost();
			const { handle } = await makeTree(host, {
				'build/manifest.js': `import { connect } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
export default async function ({ out }) {
	const outcome = await new Promise((resolve) => {
		const socket = connect(${port}, '127.0.0.1');
		socket.on('connect', () => resolve('connected'));
		socket.on('error', (error) => resolve(error.code));
	});
	mkdirSync(out + '/build', { recursive: true });
	writeFileSync(out + '/build/out.json', JSON.stringify({ outcome }));
}
`
			});
			const runner = createIsolateRunner({
				loader: createLocalLoader(),
				host,
				bundler,
				compatibilityDate: '2026-08-01'
			});
			const result = await runner.run(job(), handle, new AbortController().signal);
			expect(result.exitCode).toBe(0);
			const bytes = await readBytes(host.blobs, result.outputs['build/out.json']!);
			expect(JSON.parse(dec.decode(bytes!))).toEqual({ outcome: 'ERR_ACCESS_DENIED' });
		} finally {
			server.close();
		}
	});

	it('runs on a writable copy and returns only what changed', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'build/manifest.js': `import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
export default function ({ root, out }) {
	writeFileSync(root + '/build/new.txt', 'new');
	writeFileSync(root + '/build/data.txt', 'changed');
	writeFileSync(root + '/build/same.txt', readFileSync(root + '/build/same.txt'));
	try { symlinkSync('/etc/hosts', root + '/build/link.txt'); } catch {}
	writeFileSync(root + '/../escape.txt', 'escape');
	unlinkSync(root + '/build/gone.txt');
	mkdirSync(out + '/build', { recursive: true });
	writeFileSync(out + '/build/out.json', JSON.stringify({ cwd: process.cwd(), root }));
}
`,
			'build/data.txt': 'hello',
			'build/same.txt': 'keep',
			'build/gone.txt': 'bye'
		});
		const runner = createIsolateRunner({
			loader: createLocalLoader(),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const result = await runner.run(
			job({ outputs: ['build/out.json'], keepWrites: true }),
			handle,
			new AbortController().signal
		);
		expect(result.stderr).toBe('');
		expect(result.exitCode).toBe(0);
		expect(Object.keys(result.writes ?? {}).sort()).toEqual([
			'build/data.txt',
			'build/gone.txt',
			'build/new.txt',
			'build/out.json'
		]);
		expect(result.writes?.['build/gone.txt']).toBeNull();
		const changed = await readBytes(host.blobs, result.writes?.['build/data.txt']!);
		expect(dec.decode(changed!)).toBe('changed');
		const out = await readBytes(host.blobs, result.outputs['build/out.json']!);
		const seen = JSON.parse(dec.decode(out!)) as { cwd: string; root: string };
		expect(seen.cwd).toBe(seen.root);
	});

	it('runs the child on the node from PATH under Bun', () => {
		const node = childNode({ bun: '1.4.4' });
		expect(node.execPath).toBe(process.execPath);
		expect(node.flags.has('--allow-fs-read')).toBe(true);
	});

	it('refuses Bun when PATH has no real node', () => {
		for (const probe of [
			() => '["/shim/node",true,[]]',
			() => {
				throw new Error('ENOENT');
			}
		]) {
			expect(() => childNode({ bun: '1.4.4' }, probe)).toThrow(/needs Node/);
		}
	});

	it('writes into the copy when the script finds its tree through import.meta.url', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'build/manifest.js': `import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
export function writeByUrl() {
	writeFileSync(fileURLToPath(new URL('./by-url.txt', import.meta.url)), 'url');
}
`
		});
		const runner = createIsolateRunner({
			loader: createLocalLoader(),
			host,
			bundler,
			compatibilityDate: '2026-08-01'
		});
		const result = await runner.run(
			job({
				outputs: [],
				keepWrites: true,
				input: { entry: 'build/manifest.js', export: 'writeByUrl' }
			}),
			handle,
			new AbortController().signal
		);
		expect(result.stderr).toBe('');
		expect(result.exitCode).toBe(0);
		expect(Object.keys(result.writes ?? {})).toEqual(['build/by-url.txt']);
	});
});
