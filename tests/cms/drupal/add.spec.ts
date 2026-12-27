import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { addPackages, type AddOptions } from '../../../src/cms/drupal/add';
import type { AnachronPackage } from '../../../src/cms/drupal/anachron-asset';
import { deliveryPackages } from '../../../src/cms/drupal/delivery';
import { parseLock } from '../../../src/composer/lock';
import { prepareProject } from '../../../src/composer/project';
import { composerLockText } from '../../../src/composer/resolver';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import { createMemoryBlobStore } from '../../../src/storage/cas';

const REPO = 'https://repo.test';
const enc = (text: string) => new TextEncoder().encode(text);

interface Fake {
	version: string;
	type?: string;
	require?: Record<string, string>;
	files?: Record<string, string>;
	shasum?: string;
}

// a fake Composer repository: metadata and dist archives, every request logged
function repo(packages: Record<string, Fake[]>, log: string[] = []): typeof fetch {
	const served = new Map<string, Uint8Array>([
		[`${REPO}/packages.json`, enc(JSON.stringify({ 'metadata-url': '/p2/%package%.json' }))]
	]);
	for (const [name, versions] of Object.entries(packages)) {
		const list = versions.map(
			({ version, type = 'drupal-module', require = {}, files, shasum }) => {
				const url = `${REPO}/dist/${name.replace('/', '-')}-${version}.zip`;
				const body = files ?? {
					[`${name.split('/')[1]}.info.yml`]: `name: ${name}\ncore_version_requirement: ^11.4\n`
				};
				served.set(
					url,
					zipSync(
						Object.fromEntries(Object.entries(body).map(([p, t]) => [p, [enc(t), {}]]))
					)
				);
				return {
					name,
					version,
					version_normalized: `${version}.0`,
					type,
					dist: { type: 'zip', url, ...(shasum ? { shasum } : {}) },
					require
				};
			}
		);
		served.set(`${REPO}/p2/${name}.json`, enc(JSON.stringify({ packages: { [name]: list } })));
	}
	const fetch = async (input: string | URL | Request) => {
		const key = String(input);
		log.push(key);
		const bytes = served.get(key);
		if (!bytes) return new Response(null, { status: 404 });
		return new Response(bytes as BodyInit, { status: 200 });
	};
	return fetch as unknown as typeof fetch;
}

const CORE_FILES = { 'core/lib/Drupal.php': "<?php\nclass Drupal { const VERSION = '11.4.1'; }\n" };

const ROOT = {
	require: { 'drupal/core': '^11.4', 'drupal/token': '^1.15' },
	extra: {
		'installer-paths': {
			'web/core': ['type:drupal-core'],
			'web/modules/contrib/{$name}': ['type:drupal-module']
		}
	},
	repositories: [{ type: 'composer', url: REPO }, { 'packagist.org': false }]
};

// the site as it stands: core 11.4.1 and token 1.15.0, locked
const OLD_REPO: Record<string, Fake[]> = {
	'drupal/core': [{ version: '11.4.1', type: 'drupal-core', files: CORE_FILES }],
	'drupal/token': [{ version: '1.15.0' }]
};

// the repository after the site was locked: token has a newer release, pathauto is new
const PATHAUTO = {
	'drupal/pathauto': [
		{
			version: '1.13.0',
			require: { 'drupal/core': '^11.4', 'drupal/token': '^1.15' },
			files: {
				'pathauto.info.yml': 'name: Pathauto\ncore_version_requirement: ^11.4\n',
				'pathauto.module': '<?php\nfunction pathauto_help() {}\n'
			}
		}
	]
};
const NEW_REPO: Record<string, Fake[]> = {
	...OLD_REPO,
	'drupal/core': [...OLD_REPO['drupal/core']!],
	'drupal/token': [{ version: '1.15.0' }, { version: '1.16.0' }],
	...PATHAUTO
};

async function lockFor(repository: Record<string, Fake[]>, root = ROOT): Promise<string> {
	const text = await composerLockText({
		host: {
			fetch: repo(repository),
			blobs: createMemoryBlobStore(),
			credentials: { lease: async () => null }
		},
		meter: new BudgetMeter(defaultBudget('latency')),
		platform: { php: '8.3.0' }
	})(root);
	return text;
}

function optionsFor(repository: Record<string, Fake[]>, log: string[] = [], lock?: string) {
	return {
		composerJson: JSON.stringify(ROOT),
		lock: lock ?? '',
		add: {},
		platform: { php: '8.3.0' },
		host: {
			fetch: repo(repository, log),
			blobs: createMemoryBlobStore(),
			credentials: { lease: async () => null }
		},
		meter: new BudgetMeter(defaultBudget('latency'))
	} satisfies Partial<AddOptions>;
}

const ANACHRON: AnachronPackage = {
	version: '1.0.0',
	autoload: { 'psr-4': { 'Drupflare\\Anachron\\': 'src/' }, files: [] },
	sources: [{ path: 'src/Shim.php', source: '<?php\nfunction drupflare_shim($x) {}\n' }]
};

describe('addPackages', () => {
	it('delivers only the new package and keeps the locked versions', async () => {
		const lock = await lockFor(OLD_REPO);
		const log: string[] = [];
		const result = await addPackages({
			...optionsFor(NEW_REPO, log, lock),
			add: { 'drupal/pathauto': '^1.13' }
		});
		expect(result.error).toBeUndefined();
		expect(result.ok).toBe(true);
		expect(result.added).toEqual(['drupal/pathauto']);
		expect(result.updated).toEqual([]);
		expect(result.packages.map((p) => p.name)).toEqual(['drupal/pathauto']);
		const lockedNow = parseLock(result.lock!);
		expect(lockedNow.packages.find((p) => p.name === 'drupal/token')?.version).toBe('1.15.0');
		expect(JSON.parse(result.composerJson!).require['drupal/pathauto']).toBe('^1.13');
		expect(log.filter((url) => url.includes('/dist/'))).toEqual([
			`${REPO}/dist/drupal-pathauto-1.13.0.zip`
		]);
	});

	it('lays out the same bytes a full build of the new composer.json lays out', async () => {
		const lock = await lockFor(OLD_REPO);
		const options = optionsFor(NEW_REPO, [], lock);
		const { host } = options;
		const add = await addPackages({ ...options, add: { 'drupal/pathauto': '^1.13' } });
		const full = await prepareProject({
			composerJson: add.composerJson!,
			lock: add.lock!,
			host,
			meter: new BudgetMeter(defaultBudget('latency')),
			policy: {
				lock: 'frozen',
				objective: 'latency',
				compression: { mode: 'none' },
				trustScope: 'test',
				budget: defaultBudget('latency')
			}
		});
		const fullDelivery = await deliveryPackages(
			{ manifest: full.manifest, lock: full.lock, selected: full.selected },
			host.blobs
		);
		const expected = fullDelivery.packages.find((p) => p.name === 'drupal/pathauto');
		const got = add.packages.find((p) => p.name === 'drupal/pathauto');
		expect(got?.files).toEqual(expected?.files);
		expect(got?.files.map((f) => f.hash)).toEqual(expected?.files.map((f) => f.hash));
	});

	it('returns a package whose archive fails its digest as not delivered, and delivers nothing for it', async () => {
		const lock = await lockFor(OLD_REPO);
		const bad = {
			'drupal/pathauto': [{ ...PATHAUTO['drupal/pathauto'][0]!, shasum: '0'.repeat(40) }]
		};
		const result = await addPackages({
			...optionsFor({ ...OLD_REPO, ...bad }, [], lock),
			add: { 'drupal/pathauto': '^1.13' }
		});
		expect(result.ok).toBe(false);
		expect(result.packages).toEqual([]);
		expect(result.added).toEqual([]);
		expect(result.notDelivered).toEqual([
			{ name: 'drupal/pathauto', reason: expect.stringMatching(/^[A-Za-z]+: /) }
		]);
		expect(result.notDelivered[0]!.reason).toMatch(/Mismatch|Integrity|Digest/);
	});

	it('solves against the stock platform defaults when only php is given', async () => {
		const lock = await lockFor(OLD_REPO);
		const repository = {
			...NEW_REPO,
			'drupal/needs_ext': [
				{
					version: '1.0.0',
					require: { 'ext-json': '*', 'composer-plugin-api': '^2.0' },
					files: { 'needs_ext.info.yml': 'name: x\ncore_version_requirement: ^11.4\n' }
				}
			]
		};
		const result = await addPackages({
			...optionsFor(repository, [], lock),
			add: { 'drupal/needs_ext': '^1.0' }
		});
		expect(result.error).toBeUndefined();
		expect(result.ok).toBe(true);
		expect(result.relaxations).toEqual([]);
	});

	it('reports a changed locked package as updated, with its old and new version', async () => {
		const lock = await lockFor(OLD_REPO);
		const result = await addPackages({
			...optionsFor(NEW_REPO, [], lock),
			add: { 'drupal/token': '^1.16' }
		});
		expect(result.error).toBeUndefined();
		expect(result.updated).toEqual([{ name: 'drupal/token', from: '1.15.0', to: '1.16.0' }]);
		expect(result.added).toEqual([]);
	});

	it('delivers a module that needs a newer core, with the relaxation and its reason', async () => {
		const lock = await lockFor(OLD_REPO);
		const needsNewer = {
			'drupal/pathauto': [
				{
					version: '1.14.0',
					require: { 'drupal/core': '^11.5' },
					files: {
						'pathauto.info.yml': 'name: Pathauto\ncore_version_requirement: ^11.5\n',
						'pathauto.module': '<?php\n'
					}
				}
			]
		};
		const result = await addPackages({
			...optionsFor({ ...OLD_REPO, ...needsNewer }, [], lock),
			add: { 'drupal/pathauto': '^1.14' }
		});
		expect(result.ok).toBe(true);
		expect(result.packages.map((p) => p.name)).toEqual(['drupal/pathauto']);
		expect(result.relaxations.map((r) => r.ruleId)).toContain('relax:core-gate');
		const core = parseLock(result.lock!).packages.find((p) => p.name === 'drupal/core');
		expect(core?.version).toBe('11.4.1');
	});

	it('returns a package no repository offers as data, and leaves it out of composer.json', async () => {
		const lock = await lockFor(OLD_REPO);
		const result = await addPackages({
			...optionsFor(NEW_REPO, [], lock),
			add: { 'drupal/nothere': '^1.0' }
		});
		expect(result.notDelivered).toEqual([
			{ name: 'drupal/nothere', reason: 'no repository offers this package' }
		]);
		expect(result.ok).toBe(false);
		expect(JSON.parse(result.composerJson!).require['drupal/nothere']).toBeUndefined();
	});

	it('returns a solve that cannot succeed as data with the reason', async () => {
		const lock = await lockFor(OLD_REPO);
		const result = await addPackages({
			...optionsFor(NEW_REPO, [], lock),
			add: { 'drupal/pathauto': '^9.0' }
		});
		expect(result.ok).toBe(false);
		expect(result.error).toEqual(expect.any(String));
		expect(result.packages).toEqual([]);
		expect(result.composerJson).toBeUndefined();
	});

	it('keeps drupal/core where it is when a core package is named', async () => {
		const lock = await lockFor(OLD_REPO);
		const result = await addPackages({
			...optionsFor(NEW_REPO, [], lock),
			add: { 'drupal/core': '^11.5' }
		});
		expect(result.notDelivered[0]).toEqual({
			name: 'drupal/core',
			reason: 'drupal/core stays at 11.4.1; core is not added this way'
		});
		expect(result.packages.some((p) => p.name === 'drupal/core')).toBe(false);
	});

	it('reads the anachron calls of the new modules and says what it did not read', async () => {
		const lock = await lockFor(OLD_REPO);
		const calling = {
			'drupal/pathauto': [
				{
					version: '1.13.0',
					files: {
						'pathauto.info.yml': 'name: Pathauto\ncore_version_requirement: ^11.4\n',
						'pathauto.module': '<?php\nfunction pathauto_x() { drupflare_shim(1); }\n'
					}
				}
			]
		};
		const result = await addPackages({
			...optionsFor({ ...OLD_REPO, ...calling }, [], lock),
			add: { 'drupal/pathauto': '^1.13' },
			anachron: ANACHRON
		});
		expect(result.anachron?.needed).toBe(true);
		expect(result.anachron?.reasons.join(' ')).toContain('calls drupflare_shim()');
		expect(result.notChecked).toEqual([
			'core functions: no core tree was given, so a function anachron defines counts as a polyfill'
		]);
	});

	it('says anachron was not read when no package is given', async () => {
		const lock = await lockFor(OLD_REPO);
		const result = await addPackages({
			...optionsFor(NEW_REPO, [], lock),
			add: { 'drupal/pathauto': '^1.13' }
		});
		expect(result.anachron).toBeUndefined();
		expect(result.notChecked).toEqual([
			'anachron: no package was given, so calls to its functions were not read'
		]);
	});
});
