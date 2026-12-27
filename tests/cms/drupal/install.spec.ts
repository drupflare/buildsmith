/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	drupalCarryRoots,
	PROVISION_OPERATION,
	provisionDrupal,
	REDACT_CONNECTIONS_PHP,
	type ProvisionDrupalOptions
} from '../../../src/cms/drupal/install';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { Digest } from '../../../src/core/hash';
import type { ExecutionJob, ExecutionResult, Runner } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { buildPrelude } from '../../../src/php/runner';
import { putBytes, readBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';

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
			const input = job.input as {
				secrets: Record<string, string>;
				webroot: string;
				database: object | null;
			};
			const prefix = input.webroot === '.' ? '' : `${input.webroot}/`;
			const report = input.database === null ? REPORT : { ...REPORT, database: '' };
			const database: Record<string, Digest> =
				input.database === null
					? {
							[`${prefix}${REPORT.database}`]: await putBytes(
								host.blobs,
								enc.encode('sqlite bytes')
							)
						}
					: {};
			return {
				...base,
				exitCode: exit,
				done: true,
				stderr:
					exit === 0 ? '' : `line1\nInstall failed for ${input.secrets.adminPassword}`,
				outputs: {
					'tmp/buildsmith-result.json': await putBytes(
						host.blobs,
						enc.encode(JSON.stringify(report))
					),
					...database,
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

describe('the redacted database settings', () => {
	it.runIf(hasPhp)('blanks a password that holds a quote and a backslash', () => {
		const code = String.raw`${REDACT_CONNECTIONS_PHP}
$c = bs_redact_connections(['default' => ['default' => ['driver' => 'x', 'password' => 'p"a\'\\s']]]);
echo var_export($c, true);`;
		const out = spawnSync('php', ['-r', code], { encoding: 'utf8' }).stdout;
		expect(out).toContain("'password' => ''");
		expect(out).toContain("'driver' => 'x'");
		expect(out).not.toContain(String.raw`p"a'\s`);
	});
});

describe('provisionDrupal', () => {
	it('reports each installer task a sliced run prints, forward only', async () => {
		const { options } = await setup();
		const inner = options.runner;
		const seen: [number, number, string | undefined][] = [];
		const logs: string[] = [];
		await provisionDrupal({
			...options,
			runner: {
				capabilities: inner.capabilities,
				async run(job, tree, signal) {
					for (const stderr of [
						'',
						'@buildsmith-task 2/9 Choose language\n@buildsmith-task 3/9 Install site\n',
						'a warning\n',
						'@buildsmith-task 3/9 Install site\n@buildsmith-module views\n',
						'@buildsmith-theme olivero\n@buildsmith-task 7/9\n'
					]) {
						await job.onSlice!({ stdout: '', stderr });
					}
					return inner.run(job, tree, signal);
				}
			},
			onProgress: (done, total, task) => void seen.push([done, total, task]),
			onLog: (message) => void logs.push(message)
		});
		expect(seen).toEqual([
			[2, 9, 'Choose language'],
			[3, 9, 'Install site'],
			[7, 9, undefined]
		]);
		expect(logs.filter((line) => !line.startsWith('Drupal installer running'))).toEqual([
			'Installing views module',
			'Installing olivero theme'
		]);
		expect(logs.filter((line) => line.startsWith('Drupal installer running'))).toHaveLength(5);
	});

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
		expect(job!.outputs).toContain('installed-settings.php');
		expect(job!.outputs).not.toContain('web/sites/default/settings.php');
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

	it('keeps the exception line when the trace runs past the last eight lines', async () => {
		const { options } = await setup();
		const trace = [
			'PHP Fatal error:  Uncaught RuntimeException: theme.manager is missing',
			'Stack trace:',
			...Array.from({ length: 12 }, (_, index) => `#${index} frame`)
		].join('\n');
		const runner: Runner = {
			capabilities: [{ language: 'php', operations: [PROVISION_OPERATION] }],
			async run(job) {
				return {
					exitCode: 255,
					done: true,
					stderr: trace,
					outputs: {},
					wallMs: 1,
					limits: { memoryBytes: job.limits.memoryBytes }
				} as ExecutionResult;
			}
		};
		const error = (await provisionDrupal({ ...options, runner }).catch(
			(e: unknown) => e
		)) as Error;
		expect(error.message).toContain('Uncaught RuntimeException: theme.manager is missing');
		expect(error.message).toContain('#11 frame');
	});

	it('names the exception that ended the job, not an earlier warning or a trace frame', async () => {
		const { options } = await setup();
		const trace = [
			'Warning: SqlException: table missing, ignored',
			'UnknownExtensionException: The module nope does not exist.',
			'Stack trace:',
			...Array.from({ length: 12 }, (_, index) => `#${index} Exception->frame()`)
		].join('\n');
		const runner: Runner = {
			capabilities: [{ language: 'php', operations: [PROVISION_OPERATION] }],
			async run(job) {
				return {
					exitCode: 1,
					done: true,
					stderr: trace,
					outputs: {},
					wallMs: 1,
					limits: { memoryBytes: job.limits.memoryBytes }
				} as ExecutionResult;
			}
		};
		const error = (await provisionDrupal({ ...options, runner }).catch(
			(e: unknown) => e
		)) as Error;
		expect(error.message).toContain('The module nope does not exist.');
		expect(error.message).not.toContain('table missing');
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
		expect(flat.seen.jobs[0]!.mount).toBe('assets');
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

	const DATABASE = {
		driver: 'Drupal\\mydriver\\Driver\\Database\\mydriver',
		form: { database: 'label' },
		settingsPhp: '// driver autoload lines'
	};

	it('installs through another driver with no database file in the outcome', async () => {
		const { options, seen } = await setup();
		const outcome = await provisionDrupal({ ...options, database: DATABASE });
		expect(seen.jobs[0]!.input).toMatchObject({ database: DATABASE });
		expect(outcome.databasePath).toBe('');
		expect(outcome.report.database).toBe('');
		await expect(
			provisionDrupal({ ...options, database: { ...DATABASE, driver: "x'; exit" } })
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it.skipIf(!hasPhp)('appends the driver lines to settings.php', async () => {
		const { options, seen } = await setup();
		await provisionDrupal({ ...options, database: DATABASE });
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-entry-'));
		const site = join(dir, 'web/sites/default');
		mkdirSync(site, { recursive: true });
		writeFileSync(join(site, 'default.settings.php'), '<?php\n');
		// returns no class loader, so the script stops right after it has written settings.php
		writeFileSync(join(dir, 'web/autoload.php'), '<?php');
		writeFileSync(join(dir, 'entry.php'), seen.script!);
		writeFileSync(join(dir, 'input.json'), JSON.stringify(seen.jobs[0]!.input));
		writeFileSync(join(dir, 'prelude.php'), buildPrelude(join(dir, 'input.json')));
		writeFileSync(
			join(dir, 'run.php'),
			"<?php require 'prelude.php'; require __DIR__ . '/entry.php';"
		);
		const run = spawnSync('php', ['run.php'], { cwd: dir, encoding: 'utf8' });
		expect(run.stderr).toContain('no ClassLoader');
		expect(readFileSync(join(site, 'settings.php'), 'utf8')).toContain(
			'// driver autoload lines'
		);
	});

	it.skipIf(!hasPhp)('gives the install a private file path under the tree', async () => {
		const { options, seen } = await setup();
		await provisionDrupal({ ...options });
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-entry-'));
		const site = join(dir, 'web/sites/default');
		mkdirSync(site, { recursive: true });
		writeFileSync(join(site, 'default.settings.php'), '<?php\n');
		writeFileSync(join(dir, 'web/autoload.php'), '<?php');
		writeFileSync(join(dir, 'entry.php'), seen.script!);
		writeFileSync(join(dir, 'input.json'), JSON.stringify(seen.jobs[0]!.input));
		writeFileSync(join(dir, 'prelude.php'), buildPrelude(join(dir, 'input.json')));
		writeFileSync(
			join(dir, 'run.php'),
			"<?php require 'prelude.php'; require __DIR__ . '/entry.php';"
		);
		const run = spawnSync('php', ['run.php'], { cwd: dir, encoding: 'utf8' });
		expect(run.stderr).toContain('no ClassLoader');
		expect(readFileSync(join(site, 'settings.php'), 'utf8')).toMatch(
			/\$settings\['file_private_path'\] = '.+\/tmp\/private';/
		);
		expect(existsSync(join(dir, 'tmp/private'))).toBe(true);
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

	it('gives the CLI install request a host before the installer runs', async () => {
		const { options, seen } = await setup();
		await provisionDrupal(options);
		expect(seen.script).toMatch(
			/\$_SERVER\['HTTP_HOST'\] \?\?= 'localhost';[\s\S]*install_drupal\(/
		);
	});

	it('uses a chosen admin password and keeps it out of the outcome', async () => {
		const { options, seen } = await setup();
		const outcome = await provisionDrupal({
			...options,
			site: { name: 'Oracle site', adminPassword: 'chosen-pass-123' }
		});
		const input = seen.jobs[0]!.input as { secrets: Record<string, string> };
		expect(input.secrets.adminPassword).toBe('chosen-pass-123');
		expect(JSON.stringify(outcome)).not.toContain('chosen-pass-123');
		await expect(
			provisionDrupal({ ...options, site: { name: 'x', adminPassword: '' } })
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('applies recipes after the modules and needs a recipe.yml in each', async () => {
		const { options, seen } = await setup({
			...DRUPAL,
			'recipes/site-base/recipe.yml': 'name: base'
		});
		await provisionDrupal({ ...options, recipes: ['recipes/site-base'] });
		expect(seen.jobs[0]!.input).toMatchObject({ recipes: ['recipes/site-base'] });
		expect(seen.script).toContain('RecipeRunner::processRecipe');
		expect(seen.script).not.toContain('class_alias(Fiber::class');
		await expect(
			provisionDrupal({ ...options, recipes: ['recipes/missing'] })
		).rejects.toMatchObject({ code: 'Unsatisfiable' });
		await expect(provisionDrupal({ ...options, recipes: ['../escape'] })).rejects.toMatchObject(
			{ code: 'PolicyDenied' }
		);
	});

	it('passes install form values to the entry and refuses names that are not machine names', async () => {
		const { options, seen } = await setup();
		await provisionDrupal({
			...options,
			profile: 'farm',
			forms: { openy_select_content: { content: '0' } }
		});
		expect(seen.jobs[0]!.input).toMatchObject({
			forms: { openy_select_content: { content: '0' } }
		});
		expect(seen.script).toContain("array_replace_recursive($input['forms']");
		await expect(
			provisionDrupal({ ...options, forms: { 'Bad-Id': { content: '0' } } })
		).rejects.toMatchObject({ code: 'PolicyDenied' });
		await expect(
			provisionDrupal({
				...options,
				forms: {
					openy_select_content: { content: 0 }
				} as unknown as ProvisionDrupalOptions['forms']
			})
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('installs from existing configuration that has core.extension.yml', async () => {
		const { options, seen } = await setup({
			...DRUPAL,
			'config/sync/core.extension.yml': 'profile: standard\nmodule:\n  system: 0\n'
		});
		await provisionDrupal({ ...options, profile: 'standard', existingConfig: 'config/sync' });
		expect(seen.jobs[0]!.input).toMatchObject({ existingConfig: 'config/sync' });
		expect(seen.script).toContain("$parameters['existing_config'] = TRUE");
		await expect(
			provisionDrupal({ ...options, profile: 'standard', existingConfig: 'config/none' })
		).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});

	it('keeps the config sync copy out of the served files and removes it after the install', async () => {
		const { options, seen } = await setup({
			...DRUPAL,
			'config/sync/core.extension.yml': 'profile: standard\nmodule:\n  system: 0\n'
		});
		await provisionDrupal({ ...options, profile: 'standard', existingConfig: 'config/sync' });
		expect(seen.script).not.toContain('files/config-sync');
		expect(seen.script).toContain("$projectRoot . '/tmp/config-sync'");
		expect(seen.script).toContain('bs_remove_tree($syncDir);');
		expect(seen.script).toContain('config_sync_directory');
	});

	it('registers the drupflare and stream-http roots the module install loads', async () => {
		const { options, seen } = await setup({ ...DRUPAL });
		await provisionDrupal({ ...options, profile: 'standard' });
		expect(seen.script).toContain(
			"$classLoader->addPsr4('Drupal\\\\drupflare\\\\', $drupflareRoot);"
		);
		expect(seen.script).toContain(
			"$classLoader->addPsr4('Drupflare\\\\StreamHttp\\\\', $library);"
		);
	});

	it.skipIf(!hasPhp)(
		'ships the install entry with recipes and existing config that php parses',
		async () => {
			const { options, seen } = await setup({
				...DRUPAL,
				'recipes/site-base/recipe.yml': 'name: base',
				'config/sync/core.extension.yml': 'profile: standard\nmodule: {}\n'
			});
			await provisionDrupal({
				...options,
				profile: 'standard',
				recipes: ['recipes/site-base'],
				existingConfig: 'config/sync'
			});
			const dir = mkdtempSync(join(tmpdir(), 'buildsmith-lint-'));
			const file = join(dir, 'entry.php');
			writeFileSync(file, seen.script!);
			const lint = spawnSync('php', ['-l', file], { encoding: 'utf8' });
			expect(lint.stdout).toContain('No syntax errors');
		}
	);
});
