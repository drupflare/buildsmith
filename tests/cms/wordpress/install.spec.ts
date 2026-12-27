import { describe, expect, it } from 'vitest';
import {
	installWordPress,
	requestVariables,
	type WordPressLayout
} from '../../../src/cms/wordpress';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import { isBuildsmithError } from '../../../src/core/errors';
import type { Digest } from '../../../src/core/hash';
import type { ExecutionJob, ExecutionResult, Runner, TreeHandle } from '../../../src/core/types';
import { createMemoryBlobStore, putBytes, readBytes } from '../../../src/storage/cas';
import { createMemoryTreeStore } from '../../../src/storage/manifest';
import { dec, enc, ORIGIN } from './fixtures';

describe('installWordPress', () => {
	/**
	 * A runner that writes the report and database each script would. With `cut`, the first call
	 * of the first job stops early and hands back a cursor.
	 */
	function fakeRunner(
		blobs: ReturnType<typeof createMemoryBlobStore>,
		options: {
			cut?: boolean;
			exitCode?: number;
			/** Files the activation job writes, by path; null removes a tree file. */
			writes?: Record<string, string | null>;
			muPlugins?: string[];
		} = {}
	) {
		const jobs: { job: ExecutionJob; tree: TreeHandle; resume?: string; script: string }[] = [];
		const runner: Runner = {
			capabilities: [{ language: 'php', operations: ['*'] }],
			async run(job, tree): Promise<ExecutionResult> {
				jobs.push({
					job,
					tree,
					resume: job.resume,
					script: dec(await readBytes(blobs, job.scriptDigest))
				});
				if (options.cut && jobs.length === 1) {
					return {
						exitCode: 0,
						done: false,
						cursor: '{"v":1}',
						outputs: {},
						wallMs: 1,
						limits: { memoryBytes: 1 }
					};
				}
				const installing = job.operation === 'install-wordpress';
				const report = installing
					? { userId: 1 }
					: {
							activated: ['beta/beta.php'],
							phpVersion: '8.5.12',
							blogInstalled: true,
							...(options.muPlugins ? { muPlugins: options.muPlugins } : {})
						};
				const writes: Record<string, Digest | null> = {};
				if (!installing) {
					for (const [path, text] of Object.entries(options.writes ?? {})) {
						writes[path] = text === null ? null : await putBytes(blobs, enc(text));
					}
				}
				return {
					exitCode: options.exitCode ?? 0,
					done: true,
					outputs: {
						[installing
							? 'tmp/buildsmith-install.json'
							: 'tmp/buildsmith-activate.json']: await putBytes(
							blobs,
							enc(JSON.stringify(report))
						)
					},
					writes,
					wallMs: 1,
					limits: { memoryBytes: 1 },
					stderr: options.exitCode ? 'activation failed' : ''
				};
			}
		};
		return { runner, jobs };
	}

	async function setup(
		options: { cut?: boolean; exitCode?: number; writes?: Record<string, string | null> } = {}
	) {
		const blobs = createMemoryBlobStore();
		const trees = createMemoryTreeStore();
		const prepared = await trees.put([
			{
				path: 'wp-load.php',
				mode: '100644',
				size: 3,
				digest: await putBytes(blobs, enc('<?p'))
			},
			{
				path: 'wp-content/plugins/beta/old.php',
				mode: '100644',
				size: 3,
				digest: await putBytes(blobs, enc('<?p'))
			}
		]);
		const tree: TreeHandle = { digest: prepared.digest };
		const { runner, jobs } = fakeRunner(blobs, options);
		const run = () =>
			installWordPress({
				tree,
				activate: ['beta/beta.php', 'alpha/alpha.php'],
				site: { name: 'Example', origin: ORIGIN, adminName: 'owner' },
				host: { blobs, trees },
				runner,
				meter: new BudgetMeter(defaultBudget('economy'))
			});
		return { run, jobs, trees };
	}

	it('runs core from its layout directory and passes the environment to both jobs as secrets', async () => {
		const blobs = createMemoryBlobStore();
		const trees = createMemoryTreeStore();
		const prepared = await trees.put([
			{
				path: 'web/wp/wp-load.php',
				mode: '100644',
				size: 3,
				digest: await putBytes(blobs, enc('<?p'))
			}
		]);
		const { runner, jobs } = fakeRunner(blobs, { muPlugins: ['bedrock-autoloader.php'] });
		const env = { WP_HOME: ORIGIN, AUTH_KEY: 'key-material' };
		const outcome = await installWordPress({
			tree: { digest: prepared.digest },
			activate: [],
			site: { name: 'Example', origin: ORIGIN },
			host: { blobs, trees },
			runner,
			meter: new BudgetMeter(defaultBudget('economy')),
			layout: { web: 'web', core: 'web/wp', content: 'web/app' },
			env
		});
		const names = ['WP_HOME', 'AUTH_KEY'];
		expect(jobs.map((j) => j.job.secrets)).toEqual([['adminPassword', ...names], names]);
		for (const { job, script } of jobs) {
			expect((job.input as { core: string }).core).toBe('web/wp');
			expect((job.input as { env: string[] }).env).toEqual(names);
			expect((job.input as { secrets: object }).secrets).toMatchObject(env);
			expect(script).toContain('putenv(');
		}
		expect(outcome.report.muPlugins).toEqual(['bedrock-autoloader.php']);
	});

	it('installs with a generated password, then activates in order on the installed tree', async () => {
		const { run, jobs, trees } = await setup();
		const outcome = await run();
		expect(jobs.map((j) => j.job.operation)).toEqual([
			'install-wordpress',
			'activate-wordpress'
		]);
		const install = jobs[0]!.job;
		expect(install.secrets).toEqual(['adminPassword']);
		const installInput = install.input as {
			adminName: string;
			secrets: { adminPassword: string };
		};
		expect(installInput.adminName).toBe('owner');
		expect(installInput.secrets.adminPassword.length).toBeGreaterThanOrEqual(24);
		const activate = jobs[1]!.job;
		expect(activate.secrets).toBeUndefined();
		const script = jobs[1]!.script;
		expect(script.indexOf("$_GET['activate-multi']")).toBeGreaterThan(-1);
		expect(script.indexOf("$_GET['activate-multi']")).toBeLessThan(
			script.indexOf('activate_plugin(')
		);
		expect((activate.input as { activate: string[] }).activate).toEqual([
			'beta/beta.php',
			'alpha/alpha.php'
		]);
		expect(outcome.calls).toBe(2);
		expect(outcome.report).toEqual({
			userId: 1,
			activated: ['beta/beta.php'],
			phpVersion: '8.5.12',
			blogInstalled: true
		});
	});

	it('sets PHP_SELF before WordPress loads, since a CLI run has none', async () => {
		const { run, jobs } = await setup();
		await run();
		for (const job of jobs) {
			expect(job.script.indexOf("$_SERVER['PHP_SELF']")).toBeGreaterThan(-1);
			expect(job.script.indexOf("$_SERVER['PHP_SELF']")).toBeLessThan(
				job.script.indexOf(
					"require_once getcwd() . '/' . ($core === '' ? '' : $core . '/') . 'wp-load.php'"
				)
			);
		}
	});

	it('installs the network before the main site when the config declares multisite', async () => {
		const { run, jobs } = await setup();
		await run();
		const install = jobs.find((j) => j.job.operation === 'install-wordpress')!;
		const network = install.script.indexOf('install_network()');
		expect(network).toBeGreaterThan(-1);
		expect(network).toBeLessThan(install.script.indexOf('wp_install('));
		expect(install.script).toContain('populate_network(');
		expect(install.script).toContain('$wpdb->insert($wpdb->blogs');
		expect(install.script).toContain("'main_site'");
	});

	it('reports a fatal error at shutdown, and no plain warning', async () => {
		const { run, jobs } = await setup();
		await run();
		for (const job of jobs) {
			expect(job.script).toContain('register_shutdown_function');
			expect(job.script).toContain('error_get_last()');
			expect(job.script).toContain('E_ERROR | E_PARSE');
			expect(job.script).not.toContain('E_WARNING');
		}
	});

	it('mounts every file and keeps what each job writes, in both jobs', async () => {
		const { run, jobs } = await setup();
		await run();
		expect(jobs.map((j) => j.job.keepWrites)).toEqual([true, true]);
		expect(jobs.map((j) => j.job.mount)).toEqual(['assets', 'all']);
	});

	it('applies the writes of the activation job to the installed site', async () => {
		const { run, trees } = await setup({
			writes: {
				'wp-content/uploads/2026/12/style.css': 'a{}',
				'wp-content/plugins/beta/old.php': null
			}
		});
		const outcome = await run();
		const paths = (await trees.get(outcome.tree.digest))!.entries.map((e) => e.path);
		expect(paths).toContain('wp-content/uploads/2026/12/style.css');
		expect(paths).not.toContain('wp-content/plugins/beta/old.php');
	});

	it('asks each job for its report only, since the database lives on the translator', async () => {
		const { run, jobs } = await setup();
		await run();
		expect(jobs.map((j) => j.job.outputs)).toEqual([
			['tmp/buildsmith-install.json'],
			['tmp/buildsmith-activate.json']
		]);
	});

	it('resumes a cut job with the cursor the runner returned', async () => {
		const { run, jobs } = await setup({ cut: true });
		const outcome = await run();
		expect(outcome.calls).toBe(3);
		expect(jobs[1]!.resume).toBe('{"v":1}');
	});

	it('refuses a non-zero exit as an execution failure', async () => {
		const { run } = await setup({ exitCode: 3 });
		const error = await run().catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'ExecutionRequired')).toBe(true);
	});

	it('names the stderr of a cut call in the failure of the job it resumed', async () => {
		const blobs = createMemoryBlobStore();
		const trees = createMemoryTreeStore();
		const prepared = await trees.put([
			{
				path: 'wp-load.php',
				mode: '100644',
				size: 3,
				digest: await putBytes(blobs, enc('<?p'))
			}
		]);
		let calls = 0;
		const runner: Runner = {
			capabilities: [{ language: 'php', operations: ['*'] }],
			async run(): Promise<ExecutionResult> {
				calls++;
				const cut = calls === 1;
				return {
					exitCode: cut ? 0 : 1,
					done: !cut,
					...(cut ? { cursor: '{"v":1}' } : {}),
					outputs: {},
					stderr: cut ? 'Fatal error: in the first slice' : '',
					wallMs: 1,
					limits: { memoryBytes: 1 }
				};
			}
		};
		const error = (await installWordPress({
			tree: { digest: prepared.digest },
			activate: [],
			site: { name: 'Example', origin: ORIGIN },
			host: { blobs, trees },
			runner,
			meter: new BudgetMeter(defaultBudget('economy'))
		}).catch((e: unknown) => e)) as Error;
		expect(calls).toBe(2);
		expect(error.message).toContain('Fatal error: in the first slice');
	});

	it('says an activation that ends with no fatal error and no report ended early', async () => {
		const { run, jobs } = await setup();
		await run();
		const activation = jobs.find((j) => j.job.operation === 'activate-wordpress')!;
		expect(activation.script).toContain('the script ended before its report was written');
	});

	it('says an install that ends with no fatal error and no report ended early', async () => {
		const { run, jobs } = await setup();
		await run();
		const install = jobs.find((j) => j.job.operation === 'install-wordpress')!;
		expect(install.script).toContain('the script ended before its report was written');
	});

	async function failingRun(result: Partial<ExecutionResult>) {
		const blobs = createMemoryBlobStore();
		const trees = createMemoryTreeStore();
		const prepared = await trees.put([
			{
				path: 'wp-load.php',
				mode: '100644',
				size: 3,
				digest: await putBytes(blobs, enc('<?p'))
			}
		]);
		const runner: Runner = {
			capabilities: [{ language: 'php', operations: ['*'] }],
			async run(): Promise<ExecutionResult> {
				return {
					exitCode: 1,
					done: true,
					outputs: {},
					wallMs: 1,
					limits: { memoryBytes: 1 },
					...result
				};
			}
		};
		return (await installWordPress({
			tree: { digest: prepared.digest },
			activate: [],
			site: { name: 'Example', origin: ORIGIN },
			host: { blobs, trees },
			runner,
			meter: new BudgetMeter(defaultBudget('economy'))
		}).catch((e: unknown) => e)) as Error;
	}

	it('gives both jobs the request variables of the origin, so a multisite network finds its host', async () => {
		const { run, jobs } = await setup();
		await run();
		expect(jobs.length).toBe(2);
		for (const { job } of jobs) {
			expect((job.input as { server: Record<string, string> }).server).toMatchObject({
				HTTP_HOST: 'example.test',
				SERVER_NAME: 'example.test',
				HTTPS: 'on'
			});
		}
	});

	it('sends the host with its port, as a browser does for a non-default port', () => {
		expect(requestVariables('http://localhost:8799').HTTP_HOST).toBe('localhost:8799');
		expect(requestVariables('http://localhost:8799').SERVER_PORT).toBe('8799');
	});

	it('uses the stdout of a job that exits with no stderr, so the reason is never empty', async () => {
		const error = await failingRun({
			stdout: 'Sorry, this site is not installed.',
			stderr: ''
		});
		expect(error.message).toContain('Sorry, this site is not installed.');
		expect(error.message).not.toMatch(/: $/);
	});

	it('says a job that exits with no output at all, rather than ending in an empty reason', async () => {
		const error = await failingRun({ stdout: '', stderr: '' });
		expect(error.message).toMatch(/exited with code 1 and printed nothing$/);
	});

	it('keeps the last step marker in the failure when more than eight stderr lines follow it', async () => {
		const noise = Array.from({ length: 10 }, (_, i) => `Warning: noise ${i}`).join('\n');
		const error = await failingRun({
			stderr: `buildsmith step: activate plugins\n${noise}\n`
		});
		expect(error.message).toContain('buildsmith step: activate plugins');
	});

	describe('the theme the site switches to', () => {
		async function themed(files: Record<string, string>, layout?: WordPressLayout) {
			const blobs = createMemoryBlobStore();
			const trees = createMemoryTreeStore();
			const entries = await Promise.all(
				Object.entries({ 'wp-load.php': '<?p', ...files }).map(async ([path, text]) => ({
					path,
					mode: '100644' as const,
					size: enc(text).byteLength,
					digest: await putBytes(blobs, enc(text))
				}))
			);
			const prepared = await trees.put(entries);
			const { runner, jobs } = fakeRunner(blobs);
			const run = () =>
				installWordPress({
					tree: { digest: prepared.digest },
					activate: [],
					site: { name: 'Example', origin: ORIGIN },
					host: { blobs, trees },
					runner,
					meter: new BudgetMeter(defaultBudget('economy')),
					...(layout ? { layout } : {})
				});
			return { run, jobs };
		}

		it("switches to the project's only theme when core's default is not in the tree", async () => {
			const { run, jobs } = await themed({
				'wp-content/themes/obel/style.css': 'Theme Name: Obel',
				'wp-content/themes/obel/index.php': '<?php // theme'
			});
			await run();
			expect((jobs[1]!.job.input as { theme?: string }).theme).toBe('obel');
		});

		it("keeps core's default theme when the tree has it", async () => {
			const { run, jobs } = await themed({
				'wp-content/themes/twentytwentyfive/style.css': 'Theme Name: Twenty',
				'wp-content/themes/obel/style.css': 'Theme Name: Obel'
			});
			await run();
			expect((jobs[1]!.job.input as { theme?: string }).theme).toBeUndefined();
		});

		it('switches to a child theme over its one parent', async () => {
			const { run, jobs } = await themed({
				'wp-content/themes/obel/style.css': 'Theme Name: Obel',
				'wp-content/themes/obel-child/style.css': 'Theme Name: Obel Child\nTemplate: obel'
			});
			await run();
			expect((jobs[1]!.job.input as { theme?: string }).theme).toBe('obel-child');
		});

		it('names the themes it found rather than guessing between unrelated ones', async () => {
			const { run } = await themed({
				'wp-content/themes/alpha/style.css': 'Theme Name: Alpha',
				'wp-content/themes/beta/style.css': 'Theme Name: Beta'
			});
			await expect(run()).rejects.toThrow('alpha, beta');
		});

		it('looks for the theme under the layout content directory', async () => {
			const { run, jobs } = await themed(
				{ 'web/app/themes/obel/style.css': 'Theme Name: Obel' },
				{ web: 'web', core: 'web/wp', content: 'web/app' }
			);
			await run();
			expect((jobs[1]!.job.input as { theme?: string }).theme).toBe('obel');
		});
	});
});
