import { describe, expect, it } from 'vitest';
import {
	INSTALL_OPERATION,
	installJoomla,
	JOOMLA_INSTALL_SCRIPT,
	resolveExtension
} from '../../../src/cms/joomla';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { Digest } from '../../../src/core/hash';
import type { Runner } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes, readBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';
import { ANACHRON_TREE, enc, fakeRunner, JOOMLA_TREE, PROBE_FILES } from './fixtures';

/** A fake runner whose two jobs report the given writes, as a runner with keepWrites does. */
function runnerWriting(
	host: ReturnType<typeof createMemoryHost>,
	writes: [Record<string, string | null>, Record<string, string | null>]
) {
	const base = fakeRunner(host, {
		joomla: '6.2.0',
		phpVersion: '8.5.0',
		tables: 3,
		extensions: []
	});
	const runner: Runner = {
		capabilities: base.runner.capabilities,
		async run(job, tree, signal) {
			const result = await base.runner.run(job, tree, signal);
			const set = writes[base.jobs.length - 1] ?? {};
			const out: Record<string, Digest | null> = {};
			for (const [path, text] of Object.entries(set)) {
				out[path] = text === null ? null : await putBytes(host.blobs, enc.encode(text));
			}
			return { ...result, writes: out };
		}
	};
	return { ...base, runner };
}

const EMPTY_SCRIPTFILE = '<extension type="plugin"><scriptfile></scriptfile></extension>';
const PACKAGE_XML = '<extension type="package" method="upgrade"><name>pkg_bs</name></extension>';

describe('installJoomla', () => {
	async function packageOf() {
		return resolveExtension(
			{
				kind: 'directory',
				files: Object.entries(PROBE_FILES).map(([path, text]) => ({
					path,
					bytes: enc.encode(text)
				}))
			},
			{ host: createMemoryHost(), meter: new BudgetMeter(defaultBudget()), major: 6 }
		);
	}

	const SITE = {
		name: 'Test',
		adminName: 'Admin',
		adminUser: 'admin',
		adminEmail: 'a@example.test'
	};
	const DB = {
		host: 'db.internal',
		port: 3306,
		name: 'joomla',
		user: 'joomla',
		password: 'pw-1234567890',
		prefix: 'jos_'
	};

	it('runs one install job with the packages written under tmp and no secret in the input', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, { ...JOOMLA_TREE, ...ANACHRON_TREE });
		const { runner, jobs, trees } = fakeRunner(host, {
			joomla: '6.2.0',
			phpVersion: '8.5.0',
			tables: 3,
			extensions: []
		});
		const pkg = await packageOf();
		const outcome = await installJoomla({
			tree: handle,
			host,
			runner,
			meter: new BudgetMeter(defaultBudget()),
			site: SITE,
			database: DB,
			extensions: [pkg]
		});
		expect(outcome.report.joomla).toBe('6.2.0');
		const job = jobs[0]!;
		expect(job.operation).toBe(INSTALL_OPERATION);
		expect(job.secrets).toEqual(['adminPassword', 'dbPassword']);
		const { secrets, ...publicInput } = job.input as { secrets: Record<string, string> };
		expect(secrets).toEqual({ adminPassword: outcome.adminPassword, dbPassword: DB.password });
		const input = JSON.stringify(publicInput);
		expect(input).not.toContain(DB.password);
		expect(input).not.toContain(outcome.adminPassword);
		expect(job.input).toMatchObject({
			phase: 'install',
			database: { type: 'mysqli', host: 'db.internal:3306', name: 'joomla', prefix: 'jos_' }
		});
		expect(jobs).toHaveLength(2);
		expect(jobs[1]!.input).toMatchObject({
			phase: 'extensions',
			rewriter: 'vendor/drupflare/anachron',
			extensions: [
				{
					path: 'tmp/buildsmith-extensions/0',
					roots: ['components/com_bsprobe'],
					scripts: ['script.php']
				}
			]
		});
		const paths = (await host.trees.get(outcome.tree.digest))!.entries.map((e) => e.path);
		expect(paths).not.toContain('tmp/buildsmith-extensions/0/bsprobe.xml');
		expect(paths).toContain('installation/src/Model/SetupModel.php');
		// with installation/ left in, joomla sends every later request to its installer and exits
		const second = (await host.trees.get(trees[1]!.digest))!.entries.map((e) => e.path);
		expect(second.filter((path) => path.startsWith('installation/'))).toEqual([]);
		expect(second).toContain('libraries/vendor/autoload.php');
		expect(jobs[1]!.mount).toBe('all');
	});

	it('writes the scriptfile fill into the copy and leaves the package as it was', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, { ...JOOMLA_TREE, ...ANACHRON_TREE });
		const { runner, jobs, trees } = fakeRunner(host, { joomla: '6.2.0', extensions: [] });
		const pkg = await resolveExtension(
			{
				kind: 'directory',
				files: [
					{ path: 'pkg.xml', bytes: enc.encode(PACKAGE_XML) },
					{ path: 'plugin/foo.xml', bytes: enc.encode(EMPTY_SCRIPTFILE) },
					{ path: 'plugin/script.php', bytes: enc.encode('<?php') }
				]
			},
			{ host: createMemoryHost(), meter: new BudgetMeter(defaultBudget()), major: 6 }
		);
		const outcome = await installJoomla({
			tree: handle,
			host,
			runner,
			meter: new BudgetMeter(defaultBudget()),
			site: SITE,
			database: DB,
			extensions: [pkg]
		});
		const copy = (await host.trees.get(trees[1]!.digest))!.entries.find(
			(e) => e.path === 'tmp/buildsmith-extensions/0/plugin/foo.xml'
		)!;
		const copied = await readBytes(host.blobs, copy.digest!);
		expect(new TextDecoder().decode(copied!)).toContain('<scriptfile>script.php</scriptfile>');
		const original = pkg.files.find((f) => f.path === 'plugin/foo.xml');
		expect(new TextDecoder().decode(original!.bytes)).toContain('<scriptfile></scriptfile>');
		expect(jobs[1]!.input).toMatchObject({
			extensions: [
				{ scripts: ['plugin/script.php'], notes: [expect.stringContaining('filled')] }
			]
		});
	});

	it('refuses packages when the tree has no anachron rewriter', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, JOOMLA_TREE);
		await expect(
			installJoomla({
				tree: handle,
				host,
				runner: fakeRunner(host, {}).runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: DB,
				extensions: [await packageOf()]
			})
		).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});

	it('loads the extension namespace map before the first package installs', () => {
		const load = JOOMLA_INSTALL_SCRIPT.indexOf('$app->createExtensionNamespaceMap();');
		const install = JOOMLA_INSTALL_SCRIPT.indexOf('$installer->install(');
		expect(load).toBeGreaterThan(-1);
		expect(load).toBeLessThan(install);
	});

	it('loads the system plugins before each package, so it sees an earlier one', () => {
		const loop = JOOMLA_INSTALL_SCRIPT.indexOf("foreach ($input['extensions'] as");
		const plugins = JOOMLA_INSTALL_SCRIPT.indexOf("PluginHelper::importPlugin('system'", loop);
		expect(plugins).toBeGreaterThan(loop);
		expect(plugins).toBeLessThan(JOOMLA_INSTALL_SCRIPT.indexOf('$installer->install('));
	});

	it('gives the application its language before an install script asks for it', () => {
		const language = JOOMLA_INSTALL_SCRIPT.indexOf('$app->loadLanguage();');
		expect(language).toBeGreaterThan(-1);
		expect(language).toBeLessThan(JOOMLA_INSTALL_SCRIPT.indexOf('$installer->install('));
	});

	it('refuses a Joomla 3 tree as unsupported until its installer is written', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'installation/model/database.php': '<?php',
			'libraries/vendor/autoload.php': '<?php'
		});
		await expect(
			installJoomla({
				tree: handle,
				host,
				runner: fakeRunner(host, {}).runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: DB
			})
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});

	it('refuses a tree that already has a configuration', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, { ...JOOMLA_TREE, 'configuration.php': '<?php' });
		await expect(
			installJoomla({
				tree: handle,
				host,
				runner: fakeRunner(host, {}).runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: DB
			})
		).rejects.toMatchObject({ code: 'Conflict' });
	});

	it('refuses an empty database password before it reaches the runner', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, JOOMLA_TREE);
		const { runner, jobs } = fakeRunner(host, {});
		await expect(
			installJoomla({
				tree: handle,
				host,
				runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: { ...DB, password: '' }
			})
		).rejects.toMatchObject({ code: 'PolicyDenied' });
		expect(jobs).toHaveLength(0);
	});

	it('reports a non-zero exit as an execution failure with the stderr tail', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, JOOMLA_TREE);
		const { runner } = fakeRunner(host, {}, 1);
		await expect(
			installJoomla({
				tree: handle,
				host,
				runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: DB
			})
		).rejects.toMatchObject({ code: 'ExecutionRequired' });
	});

	it('returns the input tree plus what both jobs wrote, without tmp, the configuration or the logs', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			...JOOMLA_TREE,
			...ANACHRON_TREE,
			'tmp/index.html': 'guard',
			'administrator/logs/index.html': 'guard'
		});
		const { runner } = runnerWriting(host, [
			{
				'configuration.php': '<?php public $secret = "s";',
				'installation/src/Model/SetupModel.php': null,
				'administrator/logs/boot.log': 'log',
				'media/new.txt': 'media',
				'tmp/buildsmith-result.json': '{}'
			},
			{
				'components/com_bsprobe/bsprobe.xml': '<extension/>',
				'tmp/buildsmith-extensions-rw/0/x.php': '<?php',
				'libraries/vendor/autoload.php': null
			}
		]);
		const outcome = await installJoomla({
			tree: handle,
			host,
			runner,
			meter: new BudgetMeter(defaultBudget()),
			site: SITE,
			database: DB,
			extensions: [await packageOf()]
		});
		const paths = (await host.trees.get(outcome.tree.digest))!.entries.map((e) => e.path);
		expect(paths).toContain('media/new.txt');
		expect(paths).toContain('components/com_bsprobe/bsprobe.xml');
		expect(paths).toContain('installation/src/Model/SetupModel.php');
		expect(paths).not.toContain('libraries/vendor/autoload.php');
		// the distribution's own files in those directories stay: a site needs tmp/ and logs/
		expect(paths.filter((p) => p.startsWith('tmp/'))).toEqual(['tmp/index.html']);
		expect(paths).toContain('administrator/logs/index.html');
		expect(paths).not.toContain('configuration.php');
		expect(paths).not.toContain('administrator/logs/boot.log');
	});

	it('refuses a kept file that holds the database password', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, JOOMLA_TREE);
		const { runner } = runnerWriting(host, [{ 'media/leak.txt': `dsn=${DB.password}` }, {}]);
		await expect(
			installJoomla({
				tree: handle,
				host,
				runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: DB
			})
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});
});
