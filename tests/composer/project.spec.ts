import { zipSync } from 'fflate';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { anachronBootstrap } from '../../src/cms/drupal/bootstrap';
import { contentHash } from '../../src/composer/content-hash';
import { installPath } from '../../src/composer/installers';
import { lockedPackages, parseLock, type LockedPackage } from '../../src/composer/lock';
import { autoloadRuntimeOf, prepareProject, type PrepareOptions } from '../../src/composer/project';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import type { Policy } from '../../src/core/types';
import { createMemoryHost } from '../../src/hosts/memory';
import { readBytes } from '../../src/storage/cas';
// The anachron package entry cannot load under vitest; its tokenizer module loads directly.
import { tokenize } from '../../node_modules/@drupflare/anachron/dist/php-tokens.js';

const ORACLE = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site';
const ORACLE_PRESENT = existsSync(join(ORACLE, 'composer.lock'));
const enc = (text: string) => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array | null) => (bytes ? new TextDecoder().decode(bytes) : null);

interface Pkg {
	name: string;
	type?: string;
	require?: Record<string, string>;
	autoload?: Record<string, unknown>;
	extra?: Record<string, unknown>;
	dist?: { type: string; url: string; reference?: string };
}

// a path dist has no archive, so no download and no digest; its files come from `pathSources`
const pathDist = (name: string) => ({ type: 'path', url: `path://${name}` });

// the raw composer.lock object, as prepareProject takes it
function rawLock(hash: string, packages: Pkg[], dev: Pkg[] = []): Record<string, unknown> {
	const shape = (p: Pkg) => ({
		name: p.name,
		version: '1.0.0',
		type: p.type ?? 'library',
		...(p.dist ? { dist: p.dist } : {}),
		require: p.require ?? {},
		autoload: p.autoload ?? {},
		...(p.extra ? { extra: p.extra } : {})
	});
	return { 'content-hash': hash, packages: packages.map(shape), 'packages-dev': dev.map(shape) };
}

const lockFor = (root: Record<string, unknown>, packages: Pkg[], dev: Pkg[] = []) =>
	rawLock(contentHash(root), packages, dev);

function policy(patches?: Policy['patches']): Policy {
	return {
		lock: 'prefer',
		objective: 'latency',
		compression: { mode: 'auto' },
		trustScope: 'test',
		budget: defaultBudget('latency'),
		...(patches ? { patches } : {})
	};
}

// serves patch files by URL; anything unserved is a 404
function fetchOf(served: Map<string, string | Uint8Array>): typeof fetch {
	return async (input) => {
		const item = served.get(String(input));
		const body = typeof item === 'string' ? enc(item) : item;
		return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
	};
}

// one host per test, so the bytes a run committed can be read back from its blob store
function optionsFor(
	composerJson: string | Record<string, unknown>,
	lock: PrepareOptions['lock'],
	files: Map<string, Map<string, Uint8Array>>,
	overrides: Partial<PrepareOptions> = {}
): PrepareOptions {
	return {
		composerJson,
		lock,
		host: createMemoryHost(),
		meter: new BudgetMeter(defaultBudget('latency')),
		policy: policy(),
		pathSources: async (url) => files.get(url) ?? new Map(),
		tokenize,
		...overrides
	};
}

const libFiles = new Map<string, Map<string, Uint8Array>>([
	[
		'path://acme/lib',
		new Map([['src/Thing.php', enc('<?php\nnamespace Acme\\Lib;\nclass Thing {}\n')]])
	]
]);

const composerJson = {
	name: 'acme/site',
	require: { 'acme/lib': '^1.0' },
	config: { 'optimize-autoloader': true }
};
const LIB: Pkg = {
	name: 'acme/lib',
	require: {},
	autoload: { 'psr-4': { 'Acme\\Lib\\': 'src/' } },
	dist: pathDist('acme/lib')
};

describe('prepareProject', () => {
	it('writes the autoload, installed and classmap files and commits one manifest', async () => {
		const result = await prepareProject(
			optionsFor(composerJson, lockFor(composerJson, [LIB]), libFiles)
		);
		const paths = result.manifest.entries.map((e) => e.path);
		for (const path of [
			'vendor/autoload.php',
			'vendor/composer/autoload_psr4.php',
			'vendor/composer/autoload_classmap.php',
			'vendor/composer/installed.json',
			'vendor/composer/installed.php',
			'vendor/acme/lib/src/Thing.php'
		]) {
			expect(paths).toContain(path);
		}
		expect(result.generated).toContain('vendor/composer/installed.json');
		expect(result.selected.map((s) => s.name)).toEqual(['acme/lib']);
	});

	it('installs no files for a metapackage, whether or not its lock entry has a dist', async () => {
		const root = { ...composerJson, require: { 'acme/lib': '^1.0', 'acme/meta': '^1.0' } };
		const meta: Pkg = {
			name: 'acme/meta',
			type: 'metapackage',
			require: { 'acme/lib': '^1.0' },
			dist: pathDist('acme/meta')
		};
		const result = await prepareProject(optionsFor(root, lockFor(root, [LIB, meta]), libFiles));
		expect(result.manifest.entries.some((e) => e.path.startsWith('vendor/acme/meta'))).toBe(
			false
		);
	});

	it('writes the composer.json and composer.lock text exactly as given', async () => {
		const rootText = JSON.stringify(composerJson, null, 2);
		const lockText = JSON.stringify({
			'content-hash': contentHash(composerJson),
			packages: [],
			'packages-dev': []
		});
		const host = createMemoryHost();
		const result = await prepareProject(optionsFor(rootText, lockText, new Map(), { host }));
		const root = result.manifest.entries.find((e) => e.path === 'composer.json');
		const lock = result.manifest.entries.find((e) => e.path === 'composer.lock');
		expect(dec(await readBytes(host.blobs, root!.digest!))).toBe(rootText);
		expect(dec(await readBytes(host.blobs, lock!.digest!))).toBe(lockText);
	});

	it('runs the Drupal scaffold when the lock has drupal/core-composer-scaffold', async () => {
		const root = {
			name: 'acme/site',
			require: { 'drupal/core': '^11' },
			extra: { 'drupal-scaffold': { locations: { 'web-root': 'web/' } } }
		};
		const files = new Map<string, Map<string, Uint8Array>>([
			['path://drupal/core', new Map([['assets/robots.txt', enc('User-agent: *\n')]])],
			['path://drupal/core-composer-scaffold', new Map()]
		]);
		const core: Pkg = {
			name: 'drupal/core',
			extra: {
				'drupal-scaffold': {
					'file-mapping': { '[web-root]/robots.txt': 'assets/robots.txt' }
				}
			},
			dist: pathDist('drupal/core')
		};
		const scaffold: Pkg = {
			name: 'drupal/core-composer-scaffold',
			dist: pathDist('drupal/core-composer-scaffold')
		};
		const host = createMemoryHost();
		const result = await prepareProject(
			optionsFor(root, lockFor(root, [core, scaffold]), files, { host })
		);
		const robots = result.manifest.entries.find((e) => e.path === 'web/robots.txt');
		expect(robots).toBeDefined();
		expect(dec(await readBytes(host.blobs, robots!.digest!))).toBe('User-agent: *\n');
		expect(result.generated).toContain('web/robots.txt');
	});

	it('applies a served patch to the package file and reports it applied', async () => {
		const patchUrl = 'https://packages.test/thing.patch';
		const patch = [
			'--- a/src/Thing.php',
			'+++ b/src/Thing.php',
			'@@ -1,3 +1,3 @@',
			' <?php',
			' namespace Acme\\Lib;',
			'-class Thing {}',
			'+class Thing { const PATCHED = true; }',
			''
		].join('\n');
		const root = {
			...composerJson,
			extra: { patches: { 'acme/lib': { 'Make Thing patched': patchUrl } } }
		};
		const host = createMemoryHost({ fetch: fetchOf(new Map([[patchUrl, patch]])) });
		const result = await prepareProject(
			optionsFor(root, lockFor(root, [LIB]), libFiles, { host })
		);
		expect(result.patches).toEqual([
			expect.objectContaining({ package: 'acme/lib', status: 'applied' })
		]);
		const thing = result.manifest.entries.find(
			(e) => e.path === 'vendor/acme/lib/src/Thing.php'
		);
		expect(dec(await readBytes(host.blobs, thing!.digest!))).toContain('PATCHED');
	});

	it('reports a plugin without a declarative handler as requiring execution', async () => {
		// a path dist skips the plugin check in installLock, so the plugin ships as a zip here
		const url = 'https://packages.test/plugin.zip';
		const plugin: Pkg = {
			name: 'acme/plugin',
			type: 'composer-plugin',
			dist: { type: 'zip', url }
		};
		const host = createMemoryHost({
			fetch: fetchOf(new Map([[url, zipSync({ 'plugin-1/src/P.php': enc('<?php\n') })]]))
		});
		const result = await prepareProject(
			optionsFor(composerJson, lockFor(composerJson, [LIB, plugin]), libFiles, { host })
		);
		expect(result.requiresExecution.map((s) => s.name)).toEqual(['acme/plugin']);
	});

	it('gives the same manifest digest when run twice on the same inputs', async () => {
		const lock = lockFor(composerJson, [LIB]);
		const first = await prepareProject(optionsFor(composerJson, lock, libFiles));
		const second = await prepareProject(optionsFor(composerJson, lock, libFiles));
		expect(second.manifest.digest).toBe(first.manifest.digest);
	});

	it('writes bootstrap files and lists them in autoload_files', async () => {
		const host = createMemoryHost();
		const result = await prepareProject(
			optionsFor(composerJson, lockFor(composerJson, [LIB]), libFiles, {
				host,
				bootstrapFiles: [{ path: 'bootstrap/boot.php', contents: '<?php\n' }]
			})
		);
		const autoloadFiles = result.manifest.entries.find(
			(e) => e.path === 'vendor/composer/autoload_files.php'
		);
		expect(dec(await readBytes(host.blobs, autoloadFiles!.digest!))).toContain(
			'bootstrap/boot.php'
		);
	});

	it('repairs an invalid root composer.json, warns, and writes the repaired text to the tree', async () => {
		const host = createMemoryHost();
		const broken = `{\n\t"name": "acme/site",\n\t"require": {},\n}\n`;
		const result = await prepareProject(
			optionsFor(broken, lockFor({ name: 'acme/site', require: {} }, []), libFiles, { host })
		);
		expect(result.warnings).toEqual([expect.stringContaining('composer.json: ')]);
		expect(result.composerJson).toEqual({ name: 'acme/site', require: {} });
		const entry = result.manifest.entries.find((e) => e.path === 'composer.json');
		const text = dec(await readBytes(host.blobs, entry!.digest!)) ?? '';
		expect(JSON.parse(text)).toEqual({ name: 'acme/site', require: {} });
	});

	it('loads bootstrap files in the order given, and writes none when given none', async () => {
		const host = createMemoryHost();
		const widened = await prepareProject(
			optionsFor(composerJson, lockFor(composerJson, [LIB]), libFiles, {
				host,
				bootstrapFiles: [
					anachronBootstrap([{ ruleId: 'relax:core-gate' }])!,
					{ path: 'bootstrap/boot.php', contents: '<?php\n' }
				]
			})
		);
		const entry = widened.manifest.entries.find(
			(e) => e.path === 'vendor/composer/autoload_files.php'
		);
		const text = dec(await readBytes(host.blobs, entry!.digest!)) ?? '';
		expect(text.indexOf('buildsmith-bootstrap.php')).toBeGreaterThan(-1);
		expect(text.indexOf('buildsmith-bootstrap.php')).toBeLessThan(
			text.indexOf('bootstrap/boot.php')
		);
		const written = widened.manifest.entries.find((e) => e.path === 'buildsmith-bootstrap.php');
		expect(dec(await readBytes(host.blobs, written!.digest!))).toContain(
			"$GLOBALS['conf']['anachron_ignore_core_requirement'] = true;"
		);

		const plain = await prepareProject(
			optionsFor(composerJson, lockFor(composerJson, [LIB]), libFiles)
		);
		expect(plain.manifest.entries.some((e) => e.path === 'buildsmith-bootstrap.php')).toBe(
			false
		);
	});

	it('sends a stale lock to the resolver, and refuses it under the frozen policy', async () => {
		const stale = rawLock('stale', [LIB]);
		const fresh = parseLock(lockFor(composerJson, [LIB]));
		const resolved = await prepareProject(
			optionsFor(composerJson, stale, libFiles, { resolve: async () => fresh })
		);
		expect(resolved.lock.contentHash).toBe(contentHash(composerJson));
		await expect(
			prepareProject(
				optionsFor(composerJson, stale, libFiles, {
					policy: { ...policy(), lock: 'frozen' },
					resolve: async () => fresh
				})
			)
		).rejects.toMatchObject({ code: 'LockMismatch' });
	});

	it('refuses to run with no lock and no resolver, with LockMismatch', async () => {
		await expect(
			prepareProject(optionsFor(composerJson, undefined, libFiles))
		).rejects.toMatchObject({ code: 'LockMismatch' });
	});

	it('refuses a vendor directory other than vendor, with UnsupportedFeature', async () => {
		try {
			await prepareProject(
				optionsFor(composerJson, lockFor(composerJson, [LIB]), libFiles, {
					vendorDir: 'lib'
				})
			);
			expect.unreachable();
		} catch (error) {
			expect(isBuildsmithError(error, 'UnsupportedFeature')).toBe(true);
		}
	});

	describe('merge-plugin section', () => {
		const webformLibraries = readFileSync(
			join(
				dirname(fileURLToPath(import.meta.url)),
				'../composer/fixtures/webform-6.2.composer.libraries.json'
			),
			'utf8'
		);
		const WEBFORM: Pkg = {
			name: 'drupal/webform',
			type: 'library',
			dist: pathDist('drupal/webform')
		};
		const POPPER: Pkg = {
			name: 'popperjs/popperjs',
			type: 'library',
			dist: pathDist('popperjs/popperjs')
		};
		const modules = new Map<string, Map<string, Uint8Array>>([
			[
				'path://drupal/webform',
				new Map([['composer.libraries.json', enc(webformLibraries)]])
			],
			['path://popperjs/popperjs', new Map([['popper.js', enc('// popper\n')]])]
		]);
		const siteJson = {
			name: 'acme/site',
			require: { 'drupal/webform': '^6.2' },
			extra: {
				'merge-plugin': { include: ['vendor/drupal/webform/composer.libraries.json'] }
			}
		};
		// the fake resolver locks every name the composer.json requires; only popperjs has files
		const resolve = async ({ composerJson }: { composerJson: Record<string, unknown> }) => {
			const required = Object.keys(composerJson.require as object).filter((name) =>
				name.includes('/')
			);
			const packages = required.map((name) =>
				name === 'popperjs/popperjs'
					? POPPER
					: name === 'drupal/webform'
						? WEBFORM
						: { name, dist: pathDist(name) }
			);
			return parseLock(lockFor(composerJson, packages));
		};

		it('installs the package an included file requires, and writes the lock for the root hash', async () => {
			const host = createMemoryHost();
			const result = await prepareProject(
				optionsFor(siteJson, undefined, modules, { host, resolve })
			);
			expect(result.merged).toEqual(['vendor/drupal/webform/composer.libraries.json']);
			expect(result.lock.packages.map((p) => p.name)).toContain('popperjs/popperjs');
			expect(result.manifest.entries.map((e) => e.path)).toContain(
				'vendor/popperjs/popperjs/popper.js'
			);
			expect(result.warnings).toEqual([]);
			const entry = result.manifest.entries.find((e) => e.path === 'composer.lock');
			const written = parseLock(
				JSON.parse(dec(await readBytes(host.blobs, entry!.digest!))!)
			);
			expect(written.contentHash).toBe(contentHash(siteJson));
			expect(written.packages.map((p) => p.name)).toEqual(
				expect.arrayContaining(['drupal/webform', 'popperjs/popperjs'])
			);
		});

		it('warns and leaves the package out when no resolver is set', async () => {
			const lock = lockFor(siteJson, [WEBFORM]);
			const result = await prepareProject(optionsFor(siteJson, lock, modules));
			expect(result.merged).toEqual(['vendor/drupal/webform/composer.libraries.json']);
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]).toMatch(
				/^merge-plugin: vendor\/drupal\/webform\/composer\.libraries\.json requires .*popperjs\/popperjs.*; no resolver is set/
			);
			expect(result.lock.packages.map((p) => p.name)).not.toContain('popperjs/popperjs');
		});
	});
});

// the slice is 12 library and drupal-module packages from the real lock, served from their installed trees
describe.skipIf(!ORACLE_PRESENT)(
	'prepareProject against a 12-package slice of the Varbase oracle',
	() => {
		if (!ORACLE_PRESENT) return;
		const realText = readFileSync(join(ORACLE, 'composer.lock'), 'utf8');
		const real = parseLock(realText);
		const root = JSON.parse(readFileSync(join(ORACLE, 'composer.json'), 'utf8')) as Record<
			string,
			unknown
		>;

		function walk(dir: string, prefix = ''): string[] {
			return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
				const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
				return entry.isDirectory() ? walk(dir, rel) : [rel];
			});
		}

		it('installs the slice with the same paths, modes and bytes as the real site', async () => {
			const pick: LockedPackage[] = lockedPackages(real)
				.filter((pkg) => pkg.type === 'library' || pkg.type === 'drupal-module')
				.filter((pkg) => existsSync(join(ORACLE, installPath(pkg, root))))
				.sort((a, b) => a.name.localeCompare(b.name))
				.slice(0, 12);
			const files = new Map<string, Map<string, Uint8Array>>();
			const packages: Pkg[] = pick.map((pkg) => {
				const dir = join(ORACLE, installPath(pkg, root));
				const map = new Map<string, Uint8Array>();
				for (const rel of walk(dir)) map.set(rel, readFileSync(join(dir, rel)));
				files.set(`path://${pkg.name}`, map);
				return {
					name: pkg.name,
					type: pkg.type,
					require: pkg.require,
					autoload: pkg.autoload,
					extra: pkg.extra,
					dist: pathDist(pkg.name)
				};
			});
			const host = createMemoryHost();
			const result = await prepareProject(
				optionsFor(root, rawLock(real.contentHash, packages), files, {
					host,
					policy: policy({ mode: 'skip', onFailure: 'exit' })
				})
			);
			const mismatches: string[] = [];
			// pathSources carries bytes only, so an executable bit from the real tree is not reproduced
			const modeMismatches: string[] = [];
			for (const pkg of pick) {
				const dir = installPath(pkg, root);
				const oracle = walk(join(ORACLE, dir)).sort();
				const ours = result.manifest.entries.filter((e) => e.path.startsWith(`${dir}/`));
				const oursRel = ours.map((e) => e.path.slice(dir.length + 1)).sort();
				if (JSON.stringify(oursRel) !== JSON.stringify(oracle)) {
					mismatches.push(`${pkg.name}: path set differs`);
					continue;
				}
				for (const entry of ours) {
					const rel = entry.path.slice(dir.length + 1);
					const want = readFileSync(join(ORACLE, dir, rel));
					const got = await readBytes(host.blobs, entry.digest!);
					const wantExec = (lstatSync(join(ORACLE, dir, rel)).mode & 0o111) !== 0;
					if (!got || Buffer.compare(Buffer.from(got), want) !== 0) {
						mismatches.push(`${entry.path}: bytes differ`);
					} else if ((entry.mode === '100755') !== wantExec) {
						modeMismatches.push(entry.path);
					}
				}
			}
			expect(mismatches).toEqual([]);
			expect(modeMismatches.sort()).toEqual([
				'vendor/chi-teck/drupal-code-generator/bin/dcg',
				'vendor/composer/composer/bin/compile'
			]);
			expect(result.selected.length).toBe(pick.length);
		});
	}
);

// opt-in: BUILDSMITH_FULL_ORACLE=1 runs every locked package from the real trees (about 700 MB of web/ and vendor/)
describe.skipIf(!ORACLE_PRESENT || process.env.BUILDSMITH_FULL_ORACLE !== '1')(
	'prepareProject against the full Varbase oracle (opt-in)',
	() => {
		if (!ORACLE_PRESENT) return;
		const realText = readFileSync(join(ORACLE, 'composer.lock'), 'utf8');
		const real = parseLock(realText);
		const rootText = readFileSync(join(ORACLE, 'composer.json'), 'utf8');
		const root = JSON.parse(rootText) as Record<string, unknown>;

		function walk(dir: string, prefix = ''): string[] {
			return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
				const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
				return entry.isDirectory() ? walk(dir, rel) : [rel];
			});
		}

		it('writes the generated vendor and scaffold files the real site has', async () => {
			// every dist becomes a path source read from the installed tree, so nothing is downloaded
			const dirs = new Map(
				[...lockedPackages(real), ...real.packagesDev].map((pkg) => [
					pkg.name,
					installPath(pkg, root)
				])
			);
			const files = new Map<string, Map<string, Uint8Array>>();
			const swap = (pkg: Record<string, unknown>) => {
				const name = String(pkg.name);
				const dir = join(ORACLE, dirs.get(name) ?? '');
				const map = new Map<string, Uint8Array>();
				if (existsSync(dir))
					for (const rel of walk(dir)) map.set(rel, readFileSync(join(dir, rel)));
				files.set(`path://${name}`, map);
				return pkg.dist ? { ...pkg, dist: pathDist(name) } : pkg;
			};
			const raw = JSON.parse(realText) as Record<string, unknown> & {
				packages: Record<string, unknown>[];
				'packages-dev': Record<string, unknown>[];
			};
			const lock = {
				...raw,
				packages: raw.packages.map(swap),
				'packages-dev': raw['packages-dev'].map(swap)
			};
			const host = createMemoryHost();
			const result = await prepareProject({
				composerJson: rootText,
				lock,
				host,
				meter: new BudgetMeter(defaultBudget('latency')),
				policy: policy({ mode: 'skip', onFailure: 'exit' }),
				pathSources: async (url) => files.get(url) ?? new Map(),
				dev: true,
				tokenize
			});
			const differs: string[] = [];
			for (const path of result.generated) {
				const want = existsSync(join(ORACLE, path))
					? readFileSync(join(ORACLE, path))
					: null;
				const entry = result.manifest.entries.find((e) => e.path === path);
				const got = entry ? await readBytes(host.blobs, entry.digest!) : null;
				if (want === null || !got || Buffer.compare(Buffer.from(got), want) !== 0) {
					differs.push(path);
				}
			}
			expect(differs).toEqual([]);
		});
	}
);

describe('autoloadRuntimeOf', () => {
	const template = [
		"$runtime = new $_SERVER['APP_RUNTIME'](%runtime_options%);",
		'$app = $runtime->getResolver(%runtime_class%);',
		'require %project_dir%;',
		''
	].join('\n');

	it('fills the project dir, the default runtime and the empty option list', () => {
		expect(autoloadRuntimeOf(template, undefined)).toBe(
			[
				"$runtime = new $_SERVER['APP_RUNTIME']([  'project_dir' => dirname(__DIR__, 1),\n]);",
				"$app = $runtime->getResolver('Symfony\\\\Runtime\\\\SymfonyRuntime');",
				'require dirname(__DIR__, 1);',
				''
			].join('\n')
		);
	});

	it('writes extra.runtime.class as a single-quoted PHP string', () => {
		const text = autoloadRuntimeOf(template, { class: 'Drupal\\Core\\Runtime\\DrupalRuntime' });
		expect(text).toContain("getResolver('Drupal\\\\Core\\\\Runtime\\\\DrupalRuntime');");
	});

	it('refuses an option it does not render, rather than guessing its PHP', () => {
		expect(() => autoloadRuntimeOf(template, { project_dir: 'web' })).toThrow(
			'extra.runtime.project_dir is not supported'
		);
	});
});
