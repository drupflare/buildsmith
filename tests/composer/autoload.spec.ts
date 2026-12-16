import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateAutoload, type AutoloadInput, type SourceTree } from '../../src/composer/autoload';
import { scanClasses } from '../../src/composer/php-scan';
import { isBuildsmithError } from '../../src/core/errors';
// The anachron package entry cannot load under vitest; its tokenizer module loads directly.
import { tokenize } from '../../node_modules/@drupflare/anachron/dist/php-tokens.js';
import { CLASS_LOADER_PHP } from '../../src/composer/templates/class-loader';
import { INSTALLED_VERSIONS_PHP } from '../../src/composer/templates/installed-versions';
import { COMPOSER_LICENSE } from '../../src/composer/templates/license';

const oracle = join(dirname(fileURLToPath(import.meta.url)), '../../../corpus-native/varbase/site');
const scan = (source: string) => scanClasses(source, tokenize);

function diskTree(root: string): SourceTree {
	const abs = (p: string) => (p === '' ? root : join(root, p));
	const rel = (p: string) => (p === '' ? '' : `${p}/`);
	const walk = (dir: string, prefix: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const path = `${prefix}${entry.name}`;
			if (entry.isDirectory()) return walk(join(dir, entry.name), `${path}/`);
			return [path];
		});
	return {
		kind(p) {
			try {
				return statSync(abs(p)).isDirectory() ? 'dir' : 'file';
			} catch {
				return null;
			}
		},
		read(p) {
			return this.kind(p) === 'file' ? readFileSync(abs(p), 'utf8') : null;
		},
		list(p) {
			return walk(abs(p), rel(p));
		}
	};
}

function memoryTree(files: Record<string, string>): SourceTree {
	const kind = (p: string) => {
		if (p in files) return 'file' as const;
		const prefix = p === '' ? '' : `${p}/`;
		return Object.keys(files).some((f) => f.startsWith(prefix)) ? ('dir' as const) : null;
	};
	return {
		kind,
		read: (p) => (kind(p) === 'file' ? files[p]! : null),
		list: (p) => {
			const prefix = p === '' ? '' : `${p}/`;
			return Object.keys(files).filter((f) => f.startsWith(prefix));
		}
	};
}

function memoryInput(
	files: Record<string, string>,
	overrides: Partial<AutoloadInput> = {}
): AutoloadInput {
	return {
		root: { name: 'acme/app', requires: [] },
		packages: [],
		devMode: true,
		optimize: true,
		platformCheck: false,
		suffix: 'testsuffix',
		tree: memoryTree(files),
		scanClasses: scan,
		...overrides
	};
}

function thrownCode(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : undefined;
	}
	return undefined;
}

/** The first line where two texts differ, with both versions, or null when they match. */
function firstDifference(expected: string, actual: string): string | null {
	const a = expected.split('\n');
	const b = actual.split('\n');
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] !== b[i])
			return `line ${i + 1}: expected ${JSON.stringify(a[i])}, got ${JSON.stringify(b[i])}`;
	}
	return null;
}

describe('Composer autoload generation against the oracle', () => {
	it.skipIf(!existsSync(join(oracle, 'vendor/composer/autoload_classmap.php')))(
		'writes every vendor file of a locked varbase install byte for byte',
		() => {
			const lock = JSON.parse(readFileSync(join(oracle, 'composer.lock'), 'utf8')) as {
				'content-hash': string;
				packages: LockPackage[];
				'packages-dev': LockPackage[];
			};
			const composer = JSON.parse(readFileSync(join(oracle, 'composer.json'), 'utf8')) as {
				require?: Record<string, string>;
			};
			const installed = JSON.parse(
				readFileSync(join(oracle, 'vendor/composer/installed.json'), 'utf8')
			) as {
				packages: { name: string; 'install-path'?: string | null }[];
			};
			const installPaths = new Map(
				installed.packages.map((p) => [
					p.name,
					p['install-path'] ? posix.join('vendor/composer', p['install-path']) : null
				])
			);
			const packages = [...lock.packages, ...lock['packages-dev']].map((pkg) =>
				lockToPackage(pkg, installPaths.get(pkg.name) ?? null)
			);
			const out = generateAutoload({
				root: {
					name: 'drupal/varbase_project',
					requires: Object.keys(composer.require ?? {}),
					autoload: {
						classmap: scaffoldClassmap(new Set(installed.packages.map((p) => p.name)))
					}
				},
				packages,
				devMode: true,
				optimize: true,
				platformCheck: false,
				suffix: lock['content-hash'],
				tree: diskTree(oracle),
				scanClasses: scan
			});
			const failures: string[] = [];
			for (const [path, text] of out) {
				const expected = readFileSync(join(oracle, 'vendor', path), 'utf8');
				// Composer lists include paths in the order packages were installed, which the lock
				// does not record, so this one file is compared as a set of lines
				const sorted = (s: string) => s.split('\n').sort().join('\n');
				const diff =
					path === 'composer/include_paths.php'
						? firstDifference(sorted(expected), sorted(text))
						: firstDifference(expected, text);
				if (diff) failures.push(`${path}: ${diff}`);
			}
			expect(failures).toEqual([]);
			expect([...out.keys()].sort()).toEqual(
				[
					'autoload.php',
					'composer/ClassLoader.php',
					'composer/InstalledVersions.php',
					'composer/LICENSE',
					'composer/autoload_classmap.php',
					'composer/autoload_files.php',
					'composer/autoload_namespaces.php',
					'composer/autoload_psr4.php',
					'composer/autoload_real.php',
					'composer/autoload_static.php',
					'composer/include_paths.php'
				].sort()
			);
		},
		600_000
	);

	it.skipIf(!existsSync(join(oracle, 'vendor/composer/ClassLoader.php')))(
		'keeps the copied Composer files identical to the oracle',
		() => {
			const vendor = join(oracle, 'vendor/composer');
			expect(
				firstDifference(
					readFileSync(join(vendor, 'ClassLoader.php'), 'utf8'),
					CLASS_LOADER_PHP
				)
			).toBeNull();
			expect(
				firstDifference(
					readFileSync(join(vendor, 'InstalledVersions.php'), 'utf8'),
					INSTALLED_VERSIONS_PHP
				)
			).toBeNull();
			expect(
				firstDifference(readFileSync(join(vendor, 'LICENSE'), 'utf8'), COMPOSER_LICENSE)
			).toBeNull();
		}
	);
});

describe('Composer autoload rules', () => {
	it('orders files so dependencies come first, keyed by md5 of name and path', () => {
		const pkg = (name: string, requires: string[]) => ({
			name,
			installPath: `vendor/${name}`,
			requires,
			autoload: { files: [`${name.split('/')[1]}.php`] }
		});
		const out = generateAutoload(
			memoryInput(
				{ 'vendor/a/a.php': '<?php', 'vendor/b/b.php': '<?php', 'vendor/c/c.php': '<?php' },
				{
					root: { name: 'acme/app', requires: ['acme/a'] },
					packages: [
						pkg('acme/a', ['acme/b']),
						pkg('acme/b', ['acme/c']),
						pkg('acme/c', [])
					]
				}
			)
		);
		const id = (name: string, path: string) =>
			createHash('md5').update(`${name}:${path}`).digest('hex');
		const files = out.get('composer/autoload_files.php')!;
		const order = [...files.matchAll(/'([0-9a-f]{32})' => \$vendorDir \. '([^']*)'/g)].map(
			(m) => [m[1], m[2]]
		);
		expect(order).toEqual([
			[id('acme/c', 'c.php'), '/acme/c/c.php'],
			[id('acme/b', 'b.php'), '/acme/b/b.php'],
			[id('acme/a', 'a.php'), '/acme/a/a.php']
		]);
	});

	it('scans classmap directories and honors exclude-from-classmap', () => {
		const out = generateAutoload(
			memoryInput(
				{
					'vendor/acme/lib/src/Keep.php': '<?php namespace Acme; class Keep {}',
					'vendor/acme/lib/src/skip/Drop.php': '<?php namespace Acme; class Drop {}'
				},
				{
					packages: [
						{
							name: 'acme/lib',
							installPath: 'vendor/acme/lib',
							autoload: { classmap: ['src/'], 'exclude-from-classmap': ['src/skip/'] }
						}
					]
				}
			)
		);
		const classmap = out.get('composer/autoload_classmap.php')!;
		expect(classmap).toContain("'Acme\\\\Keep' => $vendorDir . '/acme/lib/src/Keep.php'");
		expect(classmap).not.toContain('Drop');
	});

	it('maps PSR-4 classes whose path matches and drops the rest', () => {
		const out = generateAutoload(
			memoryInput(
				{
					'vendor/acme/lib/src/Good.php': '<?php namespace Acme\\Lib; class Good {}',
					'vendor/acme/lib/src/Wrong.php': '<?php namespace Acme\\Lib; class Other {}'
				},
				{
					packages: [
						{
							name: 'acme/lib',
							installPath: 'vendor/acme/lib',
							autoload: { 'psr-4': { 'Acme\\Lib\\': 'src/' } }
						}
					]
				}
			)
		);
		const classmap = out.get('composer/autoload_classmap.php')!;
		expect(classmap).toContain('Acme\\\\Lib\\\\Good');
		expect(classmap).not.toContain('Other');
		expect(out.get('composer/autoload_psr4.php')).toContain(
			"'Acme\\\\Lib\\\\' => array($vendorDir . '/acme/lib/src')"
		);
		expect(out.get('composer/autoload_static.php')).toContain("'Acme\\\\Lib\\\\' => 9");
	});

	it('writes platform_check.php only when a platform setting is on and something needs checking', () => {
		const root = { name: 'acme/app', requires: [], platform: { require: { php: '>=8.1' } } };
		const on = generateAutoload(memoryInput({}, { root, platformCheck: true }));
		expect(on.get('composer/platform_check.php')).toContain('PHP_VERSION_ID >= 80100');
		const off = generateAutoload(memoryInput({}, { root, platformCheck: false }));
		expect(off.has('composer/platform_check.php')).toBe(false);
		const none = generateAutoload(memoryInput({}, { platformCheck: true }));
		expect(none.has('composer/platform_check.php')).toBe(false);
	});

	it('refuses an autoloader suffix that is not a plain identifier fragment', () => {
		for (const suffix of ["x'); system('id');//", 'a b', 'a\\b', '']) {
			expect(thrownCode(() => generateAutoload(memoryInput({}, { suffix })))).toBe(
				'UnsupportedFeature'
			);
		}
		expect(() => generateAutoload(memoryInput({}, { suffix: 'abc_123' }))).not.toThrow();
	});

	it('refuses a classmap directory that does not exist', () => {
		const input = memoryInput(
			{},
			{
				packages: [
					{
						name: 'acme/gone',
						installPath: 'vendor/acme/gone',
						autoload: { classmap: ['src'] }
					}
				]
			}
		);
		expect(thrownCode(() => generateAutoload(input))).toBe('Unsatisfiable');
	});
});

type LockPackage = {
	name: string;
	type?: string;
	autoload?: AutoloadRules;
	require?: Record<string, string>;
	replace?: Record<string, string>;
	provide?: Record<string, string>;
	'include-path'?: string[];
};
type AutoloadRules = NonNullable<AutoloadInput['packages'][number]['autoload']>;

// The classmap entries drupal/core-composer-scaffold adds to the root package in its pre-autoload-dump
// hook. They are not in composer.json, so the oracle test passes them as root rules.
function scaffoldClassmap(installed: ReadonlySet<string>): string[] {
	const httpFoundation = [
		'Request.php',
		'RequestStack.php',
		'ParameterBag.php',
		'FileBag.php',
		'ServerBag.php',
		'HeaderBag.php',
		'HeaderUtils.php'
	].map((file) => `vendor/symfony/http-foundation/${file}`);
	const httpKernel = ['HttpKernel.php', 'HttpKernelInterface.php', 'TerminableInterface.php'].map(
		(file) => `vendor/symfony/http-kernel/${file}`
	);
	return [
		...(installed.has('symfony/http-foundation') ? httpFoundation : []),
		...(installed.has('symfony/http-kernel') ? httpKernel : []),
		...(installed.has('symfony/dependency-injection')
			? ['vendor/symfony/dependency-injection/ContainerInterface.php']
			: []),
		...(installed.has('psr/container')
			? ['vendor/psr/container/src/ContainerInterface.php']
			: []),
		'vendor/drupal/DrupalInstalled.php'
	];
}

function lockToPackage(pkg: LockPackage, installPath: string | null) {
	return {
		name: pkg.name,
		installPath,
		autoload: pkg.autoload,
		requires: Object.keys(pkg.require ?? {}),
		replaces: Object.keys(pkg.replace ?? {}),
		provides: Object.keys(pkg.provide ?? {}),
		includePaths: pkg['include-path'] ?? []
	};
}
