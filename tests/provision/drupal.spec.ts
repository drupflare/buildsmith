/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import type { ExecutionJob, ExecutionResult, Runner } from '../../src/core/types';
import { createMemoryHost } from '../../src/hosts/memory';
import {
	drupalCarryRoots,
	PROVISION_OPERATION,
	provisionDrupal,
	type ProvisionDrupalOptions
} from '../../src/provision/drupal';
import { putBytes, readBytes } from '../../src/storage/cas';
import { makeTree } from '../utils/tree';

const enc = new TextEncoder();
const DB = 'web/sites/default/files/.ht.sqlite';
const REPORT = {
	phpVersion: '8.5.7',
	tables: 32,
	installTasks: 12,
	extraModules: [],
	database: 'sites/default/files/.ht.sqlite'
};
const hasPhp = spawnSync('php', ['-v']).status === 0;

const DRUPAL: Record<string, string> = {
	'web/autoload.php': '<?php',
	'web/core/includes/install.core.inc': '<?php',
	'composer.json': '{}'
};

interface Seen {
	jobs: ExecutionJob[];
	script?: string;
}

/** A runner that cuts the job `cuts` times, then finishes with a report and a database output. */
function fakeRunner(
	host: ReturnType<typeof createMemoryHost>,
	seen: Seen,
	cuts = 0,
	exit = 0
): Runner {
	return {
		capabilities: [{ language: 'php', operations: [PROVISION_OPERATION] }],
		async run(job) {
			seen.jobs.push(job);
			if (seen.script === undefined) {
				seen.script = new TextDecoder().decode(
					(await readBytes(host.blobs, job.scriptDigest))!
				);
			}
			const base = {
				exitCode: 0,
				wallMs: 5,
				limits: { memoryBytes: job.limits.memoryBytes }
			};
			if (seen.jobs.length <= cuts) {
				return {
					...base,
					done: false,
					cursor: `cursor-${seen.jobs.length}`,
					outputs: {}
				} as ExecutionResult;
			}
			const input = job.input as { secrets: Record<string, string>; webroot: string };
			const prefix = input.webroot === '.' ? '' : `${input.webroot}/`;
			return {
				...base,
				exitCode: exit,
				done: true,
				stderr:
					exit === 0 ? '' : `line1\nInstall failed for ${input.secrets.adminPassword}`,
				outputs: {
					'tmp/buildsmith-result.json': await putBytes(
						host.blobs,
						enc.encode(JSON.stringify(REPORT))
					),
					[`${prefix}${REPORT.database}`]: await putBytes(
						host.blobs,
						enc.encode('sqlite bytes')
					),
					[`${prefix}sites/default/files/`]: await putBytes(host.blobs, new Uint8Array(0))
				}
			} as ExecutionResult;
		}
	};
}

async function setup(files: Record<string, string> = DRUPAL, cuts = 0, exit = 0) {
	const host = createMemoryHost();
	const { handle } = await makeTree(host, files);
	const seen: Seen = { jobs: [] };
	const options: ProvisionDrupalOptions = {
		tree: handle,
		profile: 'minimal',
		site: { name: 'Oracle site' },
		modules: ['block'],
		runner: fakeRunner(host, seen, cuts, exit),
		host,
		meter: new BudgetMeter(defaultBudget())
	};
	return { host, seen, options };
}

describe('provisionDrupal', () => {
	it('builds one php job with the script by digest and structured input', async () => {
		const { options, seen } = await setup();
		const outcome = await provisionDrupal(options);
		const [job] = seen.jobs;
		expect(job).toMatchObject({
			operation: PROVISION_OPERATION,
			language: 'php',
			scriptDigest: outcome.scriptDigest,
			secrets: ['adminPassword', 'hashSalt', 'cronKey']
		});
		expect(job!.input).toMatchObject({
			webroot: 'web',
			siteDir: 'default',
			profile: 'minimal',
			siteName: 'Oracle site',
			modules: ['block']
		});
		expect(job!.outputs).toContain('web/sites/default/files/');
		expect(outcome).toMatchObject({
			webroot: 'web',
			filesRoot: 'web/sites/default/files',
			databasePath: DB,
			calls: 1,
			report: { tables: 32, phpVersion: '8.5.7' }
		});
	});

	it('draws fresh secrets each time and keeps their values out of the outcome', async () => {
		const first = await setup();
		const a = await provisionDrupal(first.options);
		const second = await setup();
		await provisionDrupal(second.options);
		const one = (first.seen.jobs[0]!.input as { secrets: Record<string, string> }).secrets;
		const two = (second.seen.jobs[0]!.input as { secrets: Record<string, string> }).secrets;
		for (const name of ['adminPassword', 'hashSalt', 'cronKey']) {
			expect(one[name]!.length).toBeGreaterThanOrEqual(32);
			expect(one[name]).not.toBe(two[name]);
			expect(JSON.stringify(a)).not.toContain(one[name]!);
			expect(first.seen.script).not.toContain(one[name]!);
		}
		expect(Object.keys(a)).not.toContain('secrets');
	});

	it('resumes a cut job with the cursor of the previous call', async () => {
		const { options, seen } = await setup(DRUPAL, 2);
		const outcome = await provisionDrupal(options);
		expect(outcome.calls).toBe(3);
		expect(seen.jobs.map((j) => j.resume)).toEqual([undefined, 'cursor-1', 'cursor-2']);
	});

	it('gives up after maxCalls and says how to continue', async () => {
		const { options } = await setup(DRUPAL, 50);
		await expect(provisionDrupal({ ...options, maxCalls: 3 })).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
	});

	it('throws with the stderr tail on a failed install and does not echo the secret', async () => {
		const { options, seen } = await setup(DRUPAL, 0, 1);
		const error = (await provisionDrupal(options).catch((e: unknown) => e)) as Error;
		expect(error).toMatchObject({ code: 'ExecutionRequired' });
		expect(error.message).toContain('exited with code 1');
		const secret = (seen.jobs[0]!.input as { secrets: Record<string, string> }).secrets
			.adminPassword!;
		// the runner redacts; this fake does not, so the library output must still not add its own copy
		expect(error.message.split(secret).length - 1).toBeLessThanOrEqual(1);
	});

	it('refuses names that are not machine names and trees that are not Drupal', async () => {
		const { options } = await setup();
		for (const bad of [{ profile: 'Standard Profile' }, { modules: ['ok', 'a;b'] }]) {
			await expect(provisionDrupal({ ...options, ...bad })).rejects.toMatchObject({
				code: 'PolicyDenied'
			});
		}
		await expect(
			provisionDrupal({ ...options, site: { name: 'x', dir: '../../etc' } })
		).rejects.toMatchObject({ code: 'PolicyDenied' });
		const noCore = await setup({ 'composer.json': '{}' });
		await expect(provisionDrupal(noCore.options)).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
		const noAutoload = await setup({ 'web/core/includes/install.core.inc': '<?php' });
		await expect(provisionDrupal(noAutoload.options)).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});

	it('finds docroot and a web root at the tree root', async () => {
		const docroot = await setup({
			'docroot/autoload.php': '<?php',
			'docroot/core/includes/install.core.inc': '<?php'
		});
		expect((await provisionDrupal(docroot.options)).webroot).toBe('docroot');
		expect((docroot.seen.jobs[0]!.input as { webroot: string }).webroot).toBe('docroot');
		const flat = await setup({
			'autoload.php': '<?php',
			'core/includes/install.core.inc': '<?php'
		});
		expect((await provisionDrupal(flat.options)).webroot).toBe('.');
		expect((flat.seen.jobs[0]!.input as { webroot: string }).webroot).toBe('.');
		expect(flat.seen.jobs[0]!.outputs).toContain('sites/default/files/');
	});

	it('places the post-install script in the entry and leaves nothing of the shipping pack in it', async () => {
		const plain = await setup();
		await provisionDrupal(plain.options);
		expect(plain.seen.script).not.toContain('POST_INSTALL');
		expect(plain.seen.script).not.toContain('system.performance');
		const extra = await setup();
		await provisionDrupal({ ...extra.options, postInstall: '$ran = "post-hook-marker";' });
		expect(extra.seen.script).toContain('post-hook-marker');
		expect(extra.seen.script).not.toContain('POST_INSTALL');
	});

	it('counts the output files against the meter', async () => {
		const { options } = await setup();
		const meter = new BudgetMeter({ ...defaultBudget(), maxFiles: 1 });
		await expect(provisionDrupal({ ...options, meter })).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
	});

	it('lists the carry roots a run needs, including the settings file', () => {
		expect(drupalCarryRoots('web')).toEqual([
			'web/sites/default/files',
			'web/sites/default/settings.php',
			'/tmp'
		]);
		expect(drupalCarryRoots('.', 'build')[0]).toBe('sites/build/files');
	});

	it.skipIf(!hasPhp)('ships an entry script that php parses', async () => {
		const { options, seen } = await setup();
		await provisionDrupal({ ...options, postInstall: '$note = "ok";' });
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-lint-'));
		const file = join(dir, 'entry.php');
		writeFileSync(file, seen.script!);
		const lint = spawnSync('php', ['-l', file], { encoding: 'utf8' });
		expect(lint.stdout).toContain('No syntax errors');
	});
});
