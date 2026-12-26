import { describe, expect, it } from 'vitest';
import { isLockFresh } from '../../../src/composer/content-hash';
import { defaultBudget } from '../../../src/core/budget';
import type { Policy, Request, Target, TreeEntry } from '../../../src/core/types';
import { plan, run } from '../../../src/engine';
import { createMemoryHost } from '../../../src/hosts/memory';
// the anachron package entry cannot load under vitest; its tokenizer module loads directly
import { tokenize } from '../../../node_modules/@drupflare/anachron/dist/php-tokens.js';
import {
	PROFILE_DIR,
	packageProject,
	profileProject,
	repositoryProject,
	stockProject,
	tolerantPatches,
	withRequire
} from '../../../src/cms/drupal/project/build';
import { PACKAGE_DIR, enablesOf } from '../../../src/cms/drupal/project/package';
import {
	STOCK_COMMIT,
	STOCK_PACKAGE,
	STOCK_VERSION,
	stockComposerJson,
	stockEntryId,
	stockLock
} from '../../../src/cms/drupal/project/stock';
import { projectTree } from '../../../src/cms/drupal/project/tree';
import { putBytes, readBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const target: Target = { os: 'linux', arch: 'x64', runtime: { name: 'php', version: '8.5.12' } };
const policy: Policy = {
	lock: 'prefer',
	objective: 'latency',
	compression: { mode: 'none' },
	trustScope: 'project-test',
	budget: defaultBudget('latency')
};
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

async function fileOf(
	host: ReturnType<typeof createMemoryHost>,
	entries: readonly TreeEntry[],
	path: string
) {
	const entry = entries.find((e) => e.path === path);
	if (!entry?.digest) throw new Error(`no file ${path}`);
	return dec((await readBytes(host.blobs, entry.digest)) ?? new Uint8Array());
}

describe('stock project', () => {
	it('is the recommended project with core pinned', () => {
		const json = stockComposerJson();
		expect(json.name).toBe(STOCK_PACKAGE);
		expect(json.require).toEqual({
			'composer/installers': '^2.3',
			'drupal/core-composer-scaffold': STOCK_VERSION,
			'drupal/core-project-message': STOCK_VERSION,
			'drupal/core-recipe-unpack': STOCK_VERSION,
			'drupal/core-recommended': STOCK_VERSION
		});
		expect(json.extra).toMatchObject({
			'drupal-scaffold': { locations: { 'web-root': 'web/' } }
		});
	});

	it('follows the requested core release and replays the lock only for the shipped one', () => {
		expect(stockProject('11.4').lock).toBeDefined();
		expect(stockProject('11.3.2').lock).toBeUndefined();
		expect(stockComposerJson('11.3.2').require).toMatchObject({
			'drupal/core-recommended': '11.3.2'
		});
		expect(stockComposerJson('12').require).toMatchObject({ 'drupal/core-recommended': '^12' });
	});

	it('ships a lock that matches its composer.json', () => {
		expect(isLockFresh(stockComposerJson(), stockLock()).fresh).toBe(true);
	});

	it('locks the pinned core release', () => {
		const core = stockLock().packages.find((p) => p.name === 'drupal/core');
		expect(core?.version).toBe(STOCK_VERSION);
	});

	it('allows every composer plugin the lock holds', () => {
		const config = stockComposerJson().config as { 'allow-plugins': Record<string, boolean> };
		for (const pkg of stockLock().packages) {
			if (pkg.type === 'composer-plugin')
				expect(config['allow-plugins'][pkg.name]).toBe(true);
		}
	});

	it('names each stock profile with its own entry id', () => {
		expect(stockEntryId('standard')).toBe('stock-standard');
		expect(stockEntryId('demo_umami')).toBe('stock-demo-umami');
	});

	it('takes the lock as installed, so the build needs no solve', () => {
		const project = stockProject();
		expect(project.lock).toBeDefined();
		expect(project.relaxations).toEqual([]);
		expect(isLockFresh(project.composerJson, stockLock()).fresh).toBe(true);
	});
});

const profileJson = {
	name: 'acme/profile',
	type: 'drupal-profile',
	repositories: [{ type: 'vcs', url: 'https://example.test/acme.git' }],
	require: { 'drupal/core': '^11' }
};

const templateJson = {
	name: 'drupal/recommended-project',
	type: 'project',
	require: {
		'drupal/recommended-project': '11.1.0',
		'drupal/core-recommended': '11.1.0',
		'drupal/core-composer-scaffold': '11.1.0',
		'drupal/core-project-message': '*'
	},
	repositories: [
		{ type: 'path', url: 'elsewhere' },
		{ type: 'composer', url: 'https://repo.example.test' }
	]
};

describe('profile repository', () => {
	it('requires the profile at @dev and relaxes core companion pins to *', () => {
		const result = profileProject({ profile: profileJson, template: templateJson });
		expect(result.composerJson.require).toMatchObject({
			'acme/profile': '@dev',
			'drupal/core-recommended': '*',
			'drupal/core-composer-scaffold': '*',
			'drupal/core-project-message': '*'
		});
		expect(result.relaxations.map((r) => r.subject).sort()).toEqual([
			'drupal/core-composer-scaffold',
			'drupal/core-recommended'
		]);
		expect(result.relaxations[0]).toMatchObject({
			effective: '*',
			rule: 'project:core-companion'
		});
	});

	it('orders repositories: the clone, the profile, asset-packagist, then the template', () => {
		const result = profileProject({ profile: profileJson, template: templateJson });
		expect(result.composerJson.repositories).toEqual([
			{ type: 'path', url: 'profile', options: { symlink: false } },
			{ type: 'vcs', url: 'https://example.test/acme.git' },
			{ type: 'composer', url: 'https://asset-packagist.org' },
			{ type: 'composer', url: 'https://repo.example.test' }
		]);
	});

	it('keeps one asset-packagist entry when the template already has it', () => {
		const template = {
			...templateJson,
			repositories: [{ type: 'composer', url: 'https://asset-packagist.org' }]
		};
		const urls = profileProject({ profile: profileJson, template }).composerJson
			.repositories as { url: string }[];
		expect(urls.filter((r) => r.url === 'https://asset-packagist.org')).toHaveLength(1);
	});

	it('adds drush when the template does not require it, unless drush is off', () => {
		expect(profileProject({ profile: profileJson }).composerJson.require).toMatchObject({
			'drush/drush': '*'
		});
		expect(
			profileProject({ profile: profileJson, drush: false }).composerJson.require as object
		).not.toHaveProperty('drush/drush');
	});

	it('sets the stability a dev clone needs', () => {
		const root = profileProject({ profile: profileJson }).composerJson;
		expect(root['minimum-stability']).toBe('dev');
		expect(root['prefer-stable']).toBe(true);
	});

	it('refuses a profile composer.json with no name', () => {
		expect(() => profileProject({ profile: { require: {} } })).toThrow(/no name/);
	});
});

describe('repository project', () => {
	const composerJson = {
		name: 'acme/site',
		require: { 'drupal/core-recommended': '^11', 'acme/extra': '^1', 'drush/drush': '^13' },
		repositories: [
			{
				type: 'package',
				package: {
					name: 'acme/extra',
					version: '1.0.0',
					type: 'library',
					dist: { type: 'zip', url: 'https://example.test/a.zip' }
				}
			},
			{ type: 'composer', url: 'https://repo.example.test' }
		]
	};
	const lock = JSON.stringify({
		packages: [{ name: 'acme/extra', version: '1.0.0' }],
		'packages-dev': []
	});

	it('leaves out an omitted package, its package repository, and drops the lock', () => {
		const result = repositoryProject({ composerJson, lock, omit: ['acme/extra'] });
		expect(result.composerJson.require).not.toHaveProperty('acme/extra');
		expect(result.composerJson.repositories).toEqual([
			{ type: 'composer', url: 'https://repo.example.test' }
		]);
		expect(result.lock).toBeUndefined();
		expect(result.warnings).toEqual(
			expect.arrayContaining([
				'omit: acme/extra left out of the project',
				'omit: repository for acme/extra left out'
			])
		);
	});

	it('keeps the lock when nothing changes', () => {
		const result = repositoryProject({
			composerJson: { name: 'acme/site', require: { 'drush/drush': '^13' } },
			lock
		});
		expect(result.lock).toBe(lock);
		expect(result.warnings).toEqual([]);
	});

	it('adds drush and keeps the lock for the solve to prefer', () => {
		const result = repositoryProject({
			composerJson: { name: 'acme/site', require: {} },
			lock
		});
		expect(result.composerJson.require).toEqual({ 'drush/drush': '*' });
		expect(result.lock).toBe(lock);
	});

	it('adds asked packages to the root require and keeps the lock', () => {
		const stock = stockProject();
		const added = withRequire(stock, { 'drupflare/rom': '^0.5' });
		expect(added.composerJson.require).toMatchObject({
			...(stock.composerJson.require as object),
			'drupflare/rom': '^0.5'
		});
		expect(added.lock).toBe(stock.lock);
		expect(withRequire(stock)).toBe(stock);
	});

	it('warns and keeps the lock when an omitted name is not in the project', () => {
		const result = repositoryProject({
			composerJson,
			lock,
			omit: ['acme/nothing'],
			drush: false
		});
		expect(result.warnings).toEqual(['omit: acme/nothing is not in the project']);
	});
});

describe('tolerant patches', () => {
	it('records a failed patch and goes on, with the default apply mode', () => {
		expect(tolerantPatches(policy).patches).toEqual({ mode: 'apply', onFailure: 'tolerate' });
	});

	it('keeps the rules a policy already names', () => {
		const named: Policy = {
			...policy,
			patches: { mode: 'skip', onFailure: 'exit', skipPackages: ['drupal/core'] }
		};
		expect(tolerantPatches(named).patches).toEqual({
			mode: 'skip',
			onFailure: 'tolerate',
			skipPackages: ['drupal/core']
		});
	});
});

describe('project tree', () => {
	it('writes the stock composer.json and composer.lock', async () => {
		const host = createMemoryHost();
		const manifest = await projectTree(host, stockProject(), undefined, {});
		expect(manifest.entries.map((e) => e.path).sort()).toEqual([
			'composer.json',
			'composer.lock'
		]);
		const json = JSON.parse(await fileOf(host, manifest.entries, 'composer.json'));
		expect(json).toEqual(stockComposerJson());
	});

	it('moves a profile repository under profile/ and replaces the root composer.json', async () => {
		const host = createMemoryHost();
		const base = await buildManifest([
			{
				path: 'composer.json',
				mode: '100644',
				size: 0,
				digest: await putBytes(host.blobs, enc(JSON.stringify(profileJson)))
			},
			{
				path: 'src/a.php',
				mode: '100644',
				size: 0,
				digest: await putBytes(host.blobs, enc('<?php'))
			}
		]);
		const result = profileProject({ profile: profileJson, template: templateJson });
		const manifest = await projectTree(host, result, base, { dir: PROFILE_DIR });
		const paths = manifest.entries.map((e) => e.path).sort();
		expect(paths).toEqual(['composer.json', 'profile/composer.json', 'profile/src/a.php']);
		const root = JSON.parse(await fileOf(host, manifest.entries, 'composer.json'));
		expect(root.repositories[0]).toEqual({
			type: 'path',
			url: 'profile',
			options: { symlink: false }
		});
	});

	it('keeps the base files of a repository project and drops its old root lock', async () => {
		const host = createMemoryHost();
		const base = await buildManifest([
			{
				path: 'composer.json',
				mode: '100644',
				size: 0,
				digest: await putBytes(host.blobs, enc('{}'))
			},
			{
				path: 'composer.lock',
				mode: '100644',
				size: 0,
				digest: await putBytes(host.blobs, enc('{}'))
			},
			{
				path: 'web/index.php',
				mode: '100644',
				size: 0,
				digest: await putBytes(host.blobs, enc('<?php'))
			}
		]);
		const result = repositoryProject({
			composerJson: { name: 'acme/site', require: {} },
			omit: []
		});
		const manifest = await projectTree(host, result, base, {});
		expect(manifest.entries.map((e) => e.path).sort()).toEqual([
			'composer.json',
			'web/index.php'
		]);
	});
});

describe('provision plan for a project', () => {
	const provision = (extra: Partial<Request & { kind: 'provision' }>): Request =>
		({
			kind: 'provision',
			cms: { name: 'drupal', version: STOCK_VERSION },
			target,
			input: { site: { name: 'Site' }, project: { kind: 'stock', profile: 'minimal' } },
			...extra
		}) as Request;

	it('plans a stock build with no source and pins the stock commit', async () => {
		const built = await plan(provision({}), { host: createMemoryHost(), policy });
		expect(built.tasks.map((t) => t.id)).toEqual([
			'project.inputs',
			'provision.prepare',
			'provision.install'
		]);
		expect(built.tasks[0]!.needs).toEqual([]);
		expect(built.tasks[1]!.needs).toEqual(['project.inputs']);
		expect(built.pins['project.commit']).toBe(STOCK_COMMIT);
		expect(built.tasks[2]!.idempotencyKey).toContain('drupal:minimal:');
	});

	it('refuses a source on a stock project', async () => {
		const request = provision({ source: { kind: 'tree', digest: 'sha1:00' as never } });
		await expect(plan(request, { host: createMemoryHost(), policy })).rejects.toThrow(
			/takes no source/
		);
	});

	it('refuses a request with neither a source nor a stock project', async () => {
		const request = provision({ input: { site: { name: 'Site' } } });
		await expect(plan(request, { host: createMemoryHost(), policy })).rejects.toThrow(
			/needs a source/
		);
	});

	it('plans a profile repository from its commit and seals the tolerant patch policy', async () => {
		const request = provision({
			source: { kind: 'git', remote: 'https://github.com/acme/profile', ref: COMMIT },
			input: { site: { name: 'Site' }, project: { kind: 'profile', template: templateJson } }
		});
		const built = await plan(request, { host: createMemoryHost(), policy });
		expect(built.tasks.map((t) => t.id)).toEqual([
			'source.tree',
			'project.inputs',
			'provision.prepare',
			'provision.install'
		]);
		expect(built.tasks[1]!.needs).toEqual(['source.tree']);
		expect(built.policy.patches).toEqual({ mode: 'apply', onFailure: 'tolerate' });
	});

	it('leaves drush out when the added requirement is what cannot be solved', async () => {
		const fetched: string[] = [];
		const offline = (async (input: unknown) => {
			fetched.push(String(input));
			throw new Error(`offline: ${String(input)}`);
		}) as typeof fetch;
		const host = { ...createMemoryHost(), tokenize, fetch: offline };
		const composerJson = {
			name: 'acme/site',
			require: { 'acme/core': '1.0.0' },
			repositories: [
				{ 'packagist.org': false },
				{
					type: 'package',
					package: { name: 'acme/core', version: '1.0.0', type: 'metapackage' }
				},
				{
					type: 'package',
					package: {
						name: 'drush/drush',
						version: '1.0.0',
						type: 'metapackage',
						conflict: { 'acme/core': '*' }
					}
				}
			]
		};
		const tree = await buildManifest([
			{
				path: 'composer.json',
				mode: '100644',
				size: 0,
				digest: await putBytes(host.blobs, enc(JSON.stringify(composerJson)))
			}
		]);
		await host.trees.put(tree.entries);
		const request = provision({
			source: { kind: 'tree', digest: tree.digest },
			input: { site: { name: 'Site' }, project: { kind: 'repository' } }
		});
		const receipt = await run(await plan(request, { host, policy }), host);
		expect(fetched).toEqual([]);
		// the solve passed; the run stops at the install step, which this host has no runner for
		expect(receipt.error?.code).toBe('ExecutionRequired');
		expect(receipt.relaxations).toContainEqual(
			expect.objectContaining({ subject: 'drush/drush', rule: 'project:drush' })
		);
		const built = await host.trees.get(receipt.tree!);
		const written = JSON.parse(await fileOf(host, built!.entries, 'composer.json'));
		expect(written.require).toEqual({ 'acme/core': '1.0.0' });
	});

	it('plans a package from its commit and leaves the patch policy as given', async () => {
		const request = provision({
			source: { kind: 'git', remote: 'https://github.com/acme/mod', ref: COMMIT },
			input: { site: { name: 'Site' }, project: { kind: 'package' } }
		});
		const built = await plan(request, { host: createMemoryHost(), policy });
		expect(built.tasks.map((t) => t.id)).toEqual([
			'source.tree',
			'project.inputs',
			'provision.prepare',
			'provision.install'
		]);
		expect(built.policy.patches).toBeUndefined();
	});

	it('refuses a package request with no source', async () => {
		const request = provision({
			input: { site: { name: 'Site' }, project: { kind: 'package' } }
		});
		await expect(plan(request, { host: createMemoryHost(), policy })).rejects.toThrow(
			/needs a source/
		);
	});
});

const moduleInfo = (name: string, type = 'module') =>
	`name: ${name}\ntype: ${type}\ndependencies:\n  - 'token:token'\n  - 'drupal:views'\n  - node\n`;

describe('package repository', () => {
	const template = stockComposerJson(STOCK_VERSION);

	it('requires the package at @dev and keeps the template core pins', () => {
		const result = packageProject({
			composerJson: { name: 'acme/mod', type: 'drupal-module', require: {} },
			infos: [],
			template,
			drush: false
		});
		expect(result.composerJson.require).toMatchObject({
			'acme/mod': '@dev',
			'drupal/core-recommended': STOCK_VERSION
		});
		expect(result.composerJson.repositories).toEqual([
			{ type: 'path', url: PACKAGE_DIR, options: { symlink: false } },
			{ type: 'composer', url: 'https://packages.drupal.org/8' }
		]);
		expect(result.relaxations).toEqual([]);
		expect(result.synthesized).toBe(false);
	});

	it('synthesises a module composer.json from its info file and records it', () => {
		const result = packageProject({
			infos: [{ path: 'foo.info.yml', text: moduleInfo('foo') }],
			template,
			drush: false
		});
		expect(result.packageJson).toEqual({
			name: 'drupal/foo',
			type: 'drupal-module',
			require: { 'drupal/token': '*' }
		});
		expect(result.synthesized).toBe(true);
		expect(result.composerJson.require).toMatchObject({ 'drupal/foo': '@dev' });
		expect(result.relaxations).toEqual([
			expect.objectContaining({
				subject: 'drupal/foo',
				rule: 'package:synthesized-composer',
				evidence: expect.stringContaining('foo.info.yml')
			})
		]);
		expect(result.warnings.join('\n')).toContain('node');
	});

	it('synthesises a theme as drupal-theme', () => {
		const result = packageProject({
			infos: [{ path: 'bar.info.yml', text: moduleInfo('bar', 'theme') }],
			template,
			drush: false
		});
		expect(result.packageJson).toMatchObject({ name: 'drupal/bar', type: 'drupal-theme' });
	});

	it('takes a suite as one package named after its shallowest module', () => {
		const result = packageProject({
			infos: [
				{ path: 'modules/foo_x/foo_x.info.yml', text: moduleInfo('foo_x') },
				{ path: 'foo.info.yml', text: moduleInfo('foo') }
			],
			template,
			drush: false
		});
		expect(result.packageJson).toMatchObject({ name: 'drupal/foo' });
		expect(result.warnings.some((w) => w.includes('foo_x'))).toBe(true);
	});

	it('adds a composer plugin to allow-plugins and keeps the template entries', () => {
		const result = packageProject({
			composerJson: { name: 'acme/plugin', type: 'composer-plugin', require: {} },
			infos: [],
			template,
			drush: false
		});
		expect(result.composerJson.config).toMatchObject({
			'allow-plugins': { 'acme/plugin': true, 'composer/installers': true }
		});
	});

	it('refuses a repository with no composer.json and no info file', () => {
		expect(() => packageProject({ infos: [], template, drush: false })).toThrow(
			/no composer.json/
		);
	});

	it('refuses a composer.json with no name', () => {
		expect(() =>
			packageProject({ composerJson: { require: {} }, infos: [], template, drush: false })
		).toThrow(/no name/);
	});

	it('adds drush unless drush is off', () => {
		const composerJson = { name: 'acme/mod', require: {} };
		expect(
			packageProject({ composerJson, infos: [], template }).composerJson.require
		).toMatchObject({ 'drush/drush': '*' });
		expect(
			packageProject({ composerJson, infos: [], template, drush: false }).composerJson
				.require as object
		).not.toHaveProperty('drush/drush');
	});

	it('adds asset-packagist only when the package requires an npm or bower asset', () => {
		const withAsset = packageProject({
			composerJson: { name: 'acme/mod', require: { 'npm-asset/x': '^1' } },
			infos: [],
			template,
			drush: false
		});
		const without = packageProject({
			composerJson: { name: 'acme/mod', require: {} },
			infos: [],
			template,
			drush: false
		});
		expect(withAsset.composerJson.repositories).toContainEqual({
			type: 'composer',
			url: 'https://asset-packagist.org'
		});
		expect(without.composerJson.repositories).not.toContainEqual({
			type: 'composer',
			url: 'https://asset-packagist.org'
		});
	});
});

describe('package enables', () => {
	it('enables the modules and themes outside test, fixture and vendor directories', () => {
		const result = enablesOf([
			{ path: 'foo.info.yml', text: 'name: foo\ntype: module\n' },
			{ path: 'themes/bar/bar.info.yml', text: 'name: bar\ntype: theme\n' },
			{
				path: 'tests/modules/foo_test/foo_test.info.yml',
				text: 'name: foo_test\ntype: module\n'
			},
			{ path: 'vendor/x/x.info.yml', text: 'name: x\ntype: module\n' },
			{ path: 'profiles/p/p.info.yml', text: 'name: p\ntype: profile\n' }
		]);
		expect(result).toEqual({ modules: ['foo'], themes: ['bar'], warnings: [] });
	});

	it('skips a name that is not a machine name and says so', () => {
		const result = enablesOf([
			{ path: 'Bad-Name.info.yml', text: 'name: Bad-Name\ntype: module\n' }
		]);
		expect(result.modules).toEqual([]);
		expect(result.warnings).toHaveLength(1);
	});
});

describe('package tree', () => {
	it('moves a package under package/ and replaces the root composer.json', async () => {
		const host = createMemoryHost();
		const base = await buildManifest([
			{
				path: 'composer.json',
				mode: '100644',
				size: 0,
				digest: await putBytes(
					host.blobs,
					enc(JSON.stringify({ name: 'acme/mod', require: {} }))
				)
			},
			{
				path: 'src/a.php',
				mode: '100644',
				size: 0,
				digest: await putBytes(host.blobs, enc('<?php'))
			}
		]);
		const result = packageProject({
			composerJson: { name: 'acme/mod', require: {} },
			infos: [],
			template: stockComposerJson(STOCK_VERSION),
			drush: false
		});
		const manifest = await projectTree(host, result, base, { dir: PACKAGE_DIR });
		expect(manifest.entries.map((e) => e.path).sort()).toEqual([
			'composer.json',
			'package/composer.json',
			'package/src/a.php'
		]);
		const root = JSON.parse(await fileOf(host, manifest.entries, 'composer.json'));
		expect(root.repositories[0]).toEqual({
			type: 'path',
			url: 'package',
			options: { symlink: false }
		});
	});
});
