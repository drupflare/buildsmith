/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { digestOf } from '../../../src/core/hash';
import type { ExecutionJob } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { createNativeRunner } from '../../../src/hosts/node/runner';
import { buildPrelude } from '../../../src/php/runner';
import { putBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';

const hasPhp = spawnSync('php', ['-v']).status === 0;
const SECRET = 'Nat1ve-Secret-77aa';
const enc = new TextEncoder();

async function setup(files: Record<string, string> = { 'a/b.txt': 'tree file' }) {
	const host = createMemoryHost();
	const { handle } = await makeTree(host, files);
	const tmpRoot = mkdtempSync(join(tmpdir(), 'buildsmith-native-test-'));
	const runner = createNativeRunner({ php: 'php', tmpRoot, host });
	const job = async (
		script: string,
		over: Partial<ExecutionJob> = {}
	): Promise<ExecutionJob> => ({
		operation: 'any',
		language: 'php',
		target: { os: 'any', arch: 'any', runtime: { name: 'php', version: '*' } },
		scriptDigest: await putBytes(host.blobs, enc.encode(script)),
		input: { n: 21 },
		limits: { memoryBytes: 128 * 1024 * 1024, deadlineMs: 20_000 },
		outputs: [],
		...over
	});
	return { host, handle, runner, job, tmpRoot };
}

const signal = () => new AbortController().signal;

describe.skipIf(!hasPhp)('createNativeRunner', () => {
	it('runs the script with the input path, the tree as cwd, stdout, stderr and the exit code', async () => {
		const { runner, handle, job } = await setup();
		const script = `<?php
$input = json_decode(file_get_contents(BUILDSMITH_INPUT), true);
echo $input['n'] * 2, '|', file_get_contents('a/b.txt');
fwrite(STDERR, 'to stderr');
exit(3);`;
		const result = await runner.run(await job(script), handle, signal());
		expect(result).toMatchObject({
			exitCode: 3,
			done: true,
			stdout: '42|tree file',
			stderr: 'to stderr'
		});
		expect(result.wallMs).toBeGreaterThanOrEqual(0);
	});

	it('refuses to read a declared output that the script made a link to a file outside the tree', async () => {
		const { runner, handle, job } = await setup();
		const outside = join(mkdtempSync(join(tmpdir(), 'buildsmith-outside-')), 'secret.txt');
		writeFileSync(outside, 'do not read');
		const script = `<?php symlink(${JSON.stringify(outside)}, 'leak.txt');`;
		await expect(
			runner.run(await job(script, { outputs: ['leak.txt'] }), handle, signal())
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('refuses to list a declared output directory that the script made a link outside the tree', async () => {
		const { runner, handle, job } = await setup();
		const outsideDir = mkdtempSync(join(tmpdir(), 'buildsmith-outside-'));
		writeFileSync(join(outsideDir, 'secret.txt'), 'do not read');
		const script = `<?php symlink(${JSON.stringify(outsideDir)}, 'out');`;
		await expect(
			runner.run(await job(script, { outputs: ['out/'] }), handle, signal())
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('kills the process at the deadline and reports exit 124', async () => {
		const { runner, handle, job } = await setup();
		const started = Date.now();
		const result = await runner.run(
			await job('<?php sleep(30);', {
				limits: { memoryBytes: 128 * 1024 * 1024, deadlineMs: 300 }
			}),
			handle,
			signal()
		);
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(result).toMatchObject({ exitCode: 124, done: true, outputs: {} });
		expect(result.stderr).toContain('killed after 300 ms');
	});

	it('kills the process when the caller aborts', async () => {
		const { runner, handle, job } = await setup();
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 200);
		const result = await runner.run(await job('<?php sleep(30);'), handle, controller.signal);
		expect(result.exitCode).toBe(124);
		expect(result.stderr).toContain('abort');
	});

	it('sets memory_limit from the job and stops a script that passes it', async () => {
		const { runner, handle, job } = await setup();
		const limit = 32 * 1024 * 1024;
		const shown = await runner.run(
			await job('<?php echo ini_get("memory_limit");', {
				limits: { memoryBytes: limit, deadlineMs: 20_000 }
			}),
			handle,
			signal()
		);
		expect(shown.stdout).toBe(String(limit));
		const over = await runner.run(
			await job('<?php $x = str_repeat("a", 200 * 1024 * 1024); echo "unreached";', {
				limits: { memoryBytes: limit, deadlineMs: 20_000 }
			}),
			handle,
			signal()
		);
		expect(over.exitCode).not.toBe(0);
		expect(over.stdout).not.toContain('unreached');
		expect((over.stderr ?? '') + (over.stdout ?? '')).toContain('Allowed memory size');
		expect(over.limits.memoryBytes).toBe(limit);
	});

	it('hashes declared outputs and a directory output, with directory markers', async () => {
		const { runner, handle, job, host } = await setup();
		const script = `<?php
mkdir('out/files/empty', 0775, true);
file_put_contents('out/result.json', '{"ok":true}');
file_put_contents('out/files/a.dat', 'aaa');`;
		const result = await runner.run(
			await job(script, { outputs: ['out/result.json', 'out/files/'] }),
			handle,
			signal()
		);
		expect(result.exitCode).toBe(0);
		expect(result.outputs['out/result.json']).toBe(
			digestOf('sha256', enc.encode('{"ok":true}'))
		);
		expect(result.outputs['out/files/a.dat']).toBe(digestOf('sha256', enc.encode('aaa')));
		expect(result.outputs['out/files/empty/']).toBeDefined();
		expect(await host.blobs.has(result.outputs['out/files/a.dat']!)).toBe(true);
	});

	it('fails a clean run that leaves a declared output unwritten', async () => {
		const { runner, handle, job } = await setup();
		await expect(
			runner.run(await job('<?php echo 1;', { outputs: ['nope.json'] }), handle, signal())
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});

	it('redacts secrets and hands the child no environment beyond PATH and the temp dir', async () => {
		const { runner, handle, job } = await setup();
		process.env.BUILDSMITH_TEST_LEAK = 'leaked-value';
		try {
			const script = `<?php
$input = json_decode(file_get_contents(BUILDSMITH_INPUT), true);
echo $input['secrets']['pw'], '|', getenv('BUILDSMITH_TEST_LEAK') ?: 'none';
fwrite(STDERR, $input['secrets']['pw']);`;
			const result = await runner.run(
				await job(script, { input: { secrets: { pw: SECRET } }, secrets: ['pw'] }),
				handle,
				signal()
			);
			expect(result.stdout).toBe('[redacted:pw]|none');
			expect(JSON.stringify(result)).not.toContain(SECRET);
		} finally {
			delete process.env.BUILDSMITH_TEST_LEAK;
		}
	});

	it('keeps the result and removes a tree the script left read-only', async () => {
		const { runner, handle, job, tmpRoot } = await setup();
		const script = `<?php mkdir('locked'); file_put_contents('locked/f', 'x'); chmod('locked', 0555);`;
		const result = await runner.run(await job(script), handle, signal());
		expect(result.exitCode).toBe(0);
		const { readdirSync } = await import('node:fs');
		expect(readdirSync(tmpRoot)).toEqual([]);
	});

	it('removes its temp directory unless asked to keep it, and refuses resume and other languages', async () => {
		const { runner, handle, job, tmpRoot } = await setup();
		await runner.run(await job('<?php echo 1;'), handle, signal());
		const { readdirSync } = await import('node:fs');
		expect(readdirSync(tmpRoot)).toEqual([]);
		await expect(
			runner.run(await job('<?php', { resume: 'x' }), handle, signal())
		).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
		await expect(
			runner.run(await job('<?php', { language: 'python' }), handle, signal())
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});
});

const hasCgi = spawnSync('php-cgi', ['-v']).status === 0;

describe.skipIf(!hasCgi)('prelude under a SAPI that does not define STDERR', () => {
	// the CGI SAPI, like the wasm interpreter, does not define the CLI stream constants
	const script = '<?php fwrite(STDERR, "x\\n"); echo "wrote to STDERR";';

	function cgi(extra: (dir: string) => string[]) {
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-cgi-'));
		const entry = join(dir, 'entry.php');
		writeFileSync(entry, script);
		// xdebug formats errors as html unless told not to
		const flags = ['-q', '-d', 'display_errors=1', '-d', 'html_errors=0'];
		const run = spawnSync('php-cgi', [...flags, ...extra(dir), entry], { encoding: 'utf8' });
		return { status: run.status, out: run.stdout };
	}

	it('fails without the prelude', () => {
		const bare = cgi(() => []);
		expect(bare.status).not.toBe(0);
		expect(bare.out).toContain('Undefined constant "STDERR"');
	});

	it('succeeds with the prelude', () => {
		const withPrelude = cgi((dir) => {
			const preludePath = join(dir, 'prelude.php');
			writeFileSync(preludePath, buildPrelude(join(dir, 'input.json')));
			return ['-d', `auto_prepend_file=${preludePath}`];
		});
		expect(withPrelude).toEqual({ status: 0, out: 'wrote to STDERR' });
	});
});
