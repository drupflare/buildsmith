import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installPath } from '../../src/composer/installers';
import { parseLock } from '../../src/composer/lock';
import { applyScaffold, type ScaffoldPackage } from '../../src/composer/scaffold';

const SITE = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site';
const INSTALL_LOG = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/install.log';
const ORACLE_PRESENT = existsSync(join(SITE, 'composer.lock')) && existsSync(INSTALL_LOG);

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

function pkg(name: string, path: string, scaffold?: Record<string, unknown>): ScaffoldPackage {
	return {
		name,
		version: '1.0.0',
		type: 'library',
		require: {},
		autoload: {},
		bin: [],
		extra: scaffold ? { 'drupal-scaffold': scaffold } : {},
		raw: {},
		installPath: path
	};
}

function site(scaffold: Record<string, unknown> = {}): Record<string, unknown> {
	return { name: 'acme/site', extra: { 'drupal-scaffold': scaffold } };
}

function memoryTree(files: Record<string, string>) {
	const tree = new Map<string, Uint8Array>(
		Object.entries(files).map(([path, text]) => [path, enc(text)] as const)
	);
	return {
		tree,
		read: async (path: string) => tree.get(path) ?? null,
		write: (path: string, bytes: Uint8Array) => {
			tree.set(path, bytes);
		}
	};
}

describe('applyScaffold', () => {
	it('copies a string mapping into the interpolated web root', async () => {
		const fs = memoryTree({ 'web/core/assets/robots.txt': 'User-agent: *\n' });
		const result = await applyScaffold({
			root: { composerJson: site({ locations: { 'web-root': 'web/' } }) },
			packages: [
				pkg('drupal/core', 'web/core', {
					'file-mapping': { '[web-root]/robots.txt': 'assets/robots.txt' }
				})
			],
			...fs
		});
		expect(dec(fs.tree.get('web/robots.txt'))).toBe('User-agent: *\n');
		expect(result.copied).toEqual([
			expect.objectContaining({
				destination: 'web/robots.txt',
				source: 'web/core/assets/robots.txt',
				package: 'drupal/core',
				mode: 'replace'
			})
		]);
	});

	it('keeps an existing file when overwrite is false', async () => {
		const fs = memoryTree({ 'web/robots.txt': 'kept', 'web/core/assets/robots.txt': 'new' });
		const result = await applyScaffold({
			root: { composerJson: site({ locations: { 'web-root': 'web/' } }) },
			packages: [
				pkg('drupal/core', 'web/core', {
					'file-mapping': {
						'[web-root]/robots.txt': { path: 'assets/robots.txt', overwrite: false }
					}
				})
			],
			...fs
		});
		expect(dec(fs.tree.get('web/robots.txt'))).toBe('kept');
		expect(result.copied).toEqual([]);
		expect(result.skipped).toEqual([
			expect.objectContaining({
				destination: 'web/robots.txt',
				reason: expect.stringContaining('overwrite')
			})
		]);
	});

	it('reports false and skip-mode mappings without writing', async () => {
		const fs = memoryTree({});
		const result = await applyScaffold({
			root: { composerJson: site() },
			packages: [
				pkg('drupal/core', 'web/core', {
					'file-mapping': {
						'[project-root]/a.txt': false,
						'[project-root]/b.txt': { mode: 'skip', path: 'assets/b.txt' }
					}
				})
			],
			...fs
		});
		expect([...fs.tree.keys()].sort()).toEqual(['autoload.php', 'autoload_runtime.php']);
		expect(result.skipped.map((s) => s.destination)).toEqual(['a.txt', 'b.txt']);
	});

	it('prepends and appends around an existing file that force-append allows', async () => {
		const fs = memoryTree({
			'web/settings.php': 'orig',
			'web/core/assets/head.php': 'head',
			'web/core/assets/foot.php': 'foot'
		});
		await applyScaffold({
			root: { composerJson: site({ locations: { 'web-root': 'web/' } }) },
			packages: [
				pkg('drupal/core', 'web/core', {
					'file-mapping': {
						'[web-root]/settings.php': {
							prepend: 'assets/head.php',
							append: 'assets/foot.php',
							'force-append': true
						}
					}
				})
			],
			...fs
		});
		expect(dec(fs.tree.get('web/settings.php'))).toBe('head\norig\nfoot');
	});

	it('skips an append onto a file no package scaffolds unless force-append is set', async () => {
		const fs = memoryTree({ 'web/settings.php': 'orig', 'web/core/assets/foot.php': 'foot' });
		const result = await applyScaffold({
			root: { composerJson: site({ locations: { 'web-root': 'web/' } }) },
			packages: [
				pkg('drupal/core', 'web/core', {
					'file-mapping': { '[web-root]/settings.php': { append: 'assets/foot.php' } }
				})
			],
			...fs
		});
		expect(dec(fs.tree.get('web/settings.php'))).toBe('orig');
		expect(result.skipped).toEqual([
			expect.objectContaining({ reason: expect.stringContaining('force-append') })
		]);
	});

	it('uses the default file when appending to a missing target', async () => {
		const fs = memoryTree({
			'web/core/assets/default.php': 'DEFAULT',
			'web/core/assets/foot.php': 'foot'
		});
		const result = await applyScaffold({
			root: { composerJson: site({ locations: { 'web-root': 'web/' } }) },
			packages: [
				pkg('drupal/core', 'web/core', {
					'file-mapping': {
						'[web-root]/settings.php': {
							append: 'assets/foot.php',
							default: 'assets/default.php'
						}
					}
				})
			],
			...fs
		});
		expect(dec(fs.tree.get('web/settings.php'))).toBe('DEFAULT\nfoot');
		expect(result.appended.map((a) => a.destination)).toEqual(['web/settings.php']);
	});

	it('lets a later allowed package override an earlier one and reports the earlier entry', async () => {
		const fs = memoryTree({
			'web/core/assets/x.txt': 'core',
			'web/theme/assets/x.txt': 'theme'
		});
		const result = await applyScaffold({
			root: { composerJson: site({ 'allowed-packages': ['acme/theme'] }) },
			packages: [
				pkg('drupal/core', 'web/core', {
					'file-mapping': { '[project-root]/x.txt': 'assets/x.txt' }
				}),
				pkg('acme/theme', 'web/theme', {
					'file-mapping': { '[project-root]/x.txt': 'assets/x.txt' }
				})
			],
			...fs
		});
		expect(dec(fs.tree.get('x.txt'))).toBe('theme');
		expect(result.copied.map((c) => c.package)).toEqual(['acme/theme']);
		expect(result.skipped).toEqual([
			expect.objectContaining({ package: 'drupal/core', reason: 'overridden in acme/theme' })
		]);
	});

	it('only lets the root and its allowed packages, recursively, contribute', async () => {
		const fs = memoryTree({
			'a/assets/a.txt': 'a',
			'b/assets/b.txt': 'b',
			'c/assets/c.txt': 'c'
		});
		await applyScaffold({
			root: { composerJson: site({ 'allowed-packages': ['acme/a'] }) },
			packages: [
				pkg('acme/a', 'a', {
					'allowed-packages': ['acme/b'],
					'file-mapping': { '[project-root]/a.txt': 'assets/a.txt' }
				}),
				pkg('acme/b', 'b', { 'file-mapping': { '[project-root]/b.txt': 'assets/b.txt' } }),
				pkg('acme/c', 'c', { 'file-mapping': { '[project-root]/c.txt': 'assets/c.txt' } })
			],
			...fs
		});
		expect([...fs.tree.keys()].filter((p) => p.endsWith('.txt') && !p.includes('/'))).toEqual([
			'a.txt',
			'b.txt'
		]);
		expect(fs.tree.has('c.txt')).toBe(false);
	});

	it('maps [project-root] from the root package file mapping', async () => {
		const fs = memoryTree({ 'assets/recipes.txt': 'recipes' });
		await applyScaffold({
			root: {
				composerJson: site({
					'file-mapping': { '[project-root]/recipes/README.txt': 'assets/recipes.txt' }
				})
			},
			packages: [],
			...fs
		});
		expect(dec(fs.tree.get('recipes/README.txt'))).toBe('recipes');
	});

	it('does not report a destination that already holds the scaffolded bytes', async () => {
		const fs = memoryTree({
			'web/robots.txt': 'same',
			'web/core/assets/robots.txt': 'same'
		});
		const result = await applyScaffold({
			root: { composerJson: site({ locations: { 'web-root': 'web/' } }) },
			packages: [
				pkg('drupal/core', 'web/core', {
					'file-mapping': { '[web-root]/robots.txt': 'assets/robots.txt' }
				})
			],
			...fs
		});
		expect(result.copied).toEqual([]);
		expect(result.skipped).toEqual([]);
	});

	it('points the autoload reference files at the vendor directory', async () => {
		const cases: [Record<string, unknown>, Record<string, unknown>, string, string][] = [
			[{ 'web-root': 'web/' }, {}, 'web/autoload.php', '../vendor/autoload.php'],
			[{}, {}, 'autoload.php', 'vendor/autoload.php'],
			[
				{ 'web-root': 'docroot/' },
				{ 'vendor-dir': 'docroot/libs' },
				'docroot/autoload.php',
				'libs/autoload.php'
			],
			[
				{ 'web-root': 'a/b' },
				{ 'vendor-dir': 'v' },
				'a/b/autoload_runtime.php',
				'../../v/autoload_runtime.php'
			]
		];
		for (const [locations, config, destination, target] of cases) {
			const fs = memoryTree({});
			const result = await applyScaffold({
				root: { composerJson: { ...site({ locations }), config } },
				packages: [],
				...fs
			});
			expect(result.generated.map((g) => g.destination)).toContain(destination);
			expect(dec(fs.tree.get(destination))).toContain(`__DIR__ . '/${target}'`);
		}
	});

	it('lists managed copies for .gitignore only when the root enables gitignore', async () => {
		const mapping = {
			'file-mapping': {
				'[web-root]/robots.txt': 'assets/robots.txt',
				'[web-root]/keep.txt': { path: 'assets/keep.txt', overwrite: false }
			}
		};
		const files = {
			'web/keep.txt': 'kept',
			'web/core/assets/robots.txt': 'r',
			'web/core/assets/keep.txt': 'k'
		};
		const enabled = await applyScaffold({
			root: { composerJson: site({ locations: { 'web-root': 'web/' }, gitignore: true }) },
			packages: [pkg('drupal/core', 'web/core', mapping)],
			...memoryTree(files)
		});
		expect(enabled.gitignore).toEqual(['web/robots.txt']);

		const unset = await applyScaffold({
			root: { composerJson: site({ locations: { 'web-root': 'web/' } }) },
			packages: [pkg('drupal/core', 'web/core', mapping)],
			...memoryTree(files)
		});
		expect(unset.gitignore).toEqual([]);
	});

	it('throws LockMismatch naming the package and the missing source', async () => {
		await expect(
			applyScaffold({
				root: { composerJson: site({ 'allowed-packages': ['acme/a'] }) },
				packages: [
					pkg('acme/a', 'a', {
						'file-mapping': { '[project-root]/x.txt': 'assets/x.txt' }
					})
				],
				...memoryTree({})
			})
		).rejects.toMatchObject({
			code: 'LockMismatch',
			message: expect.stringContaining('acme/a')
		});
	});

	it.each([
		['true', '[project-root]/x.txt', true],
		['an empty mapping', '[project-root]/x.txt', {}],
		['replace without a path', '[project-root]/x.txt', { mode: 'replace' }],
		['an unknown mode', '[project-root]/x.txt', { mode: 'move', path: 'assets/x' }],
		['an undefined location', '[nowhere]/x.txt', { path: 'assets/x' }]
	])('refuses %s as UnsupportedFeature', async (_, key, value) => {
		await expect(
			applyScaffold({
				root: { composerJson: site({ 'allowed-packages': ['acme/a'] }) },
				packages: [pkg('acme/a', 'a', { 'file-mapping': { [key]: value } })],
				...memoryTree({ 'a/assets/x': 'x' })
			})
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});

	it('refuses a destination that climbs out of the project', async () => {
		await expect(
			applyScaffold({
				root: { composerJson: site({ locations: { 'web-root': 'web/' } }) },
				packages: [
					pkg('drupal/core', 'web/core', {
						'file-mapping': { '[web-root]/../x': 'assets/x' }
					})
				],
				...memoryTree({ 'web/core/assets/x': 'x' })
			})
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('refuses symlink mode set in the root package', async () => {
		await expect(
			applyScaffold({
				root: { composerJson: site({ symlink: true }) },
				packages: [],
				...memoryTree({})
			})
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});
});

const ORACLE_TITLE = `Varbase oracle (needs ${SITE} and ${INSTALL_LOG})`;

describe.skipIf(!ORACLE_PRESENT)(ORACLE_TITLE, () => {
	it('writes the files and bytes that Composer scaffolded in the Varbase install', async () => {
		const composerJson = JSON.parse(
			readFileSync(join(SITE, 'composer.json'), 'utf8')
		) as Record<string, unknown>;
		const lock = parseLock(readFileSync(join(SITE, 'composer.lock'), 'utf8'));
		const packages = lock.packages
			.filter((p) => p.type !== 'metapackage')
			.map((p) => ({ ...p, installPath: installPath(p, composerJson) }));

		const logged = [
			...readFileSync(INSTALL_LOG, 'utf8').matchAll(
				/Copy \[(web-root|project-root)\]\/(\S+) from /g
			)
		].map((m) => (m[1] === 'web-root' ? `web/${m[2]}` : m[2]!));
		expect(logged.length).toBeGreaterThan(0);
		const hidden = new Set(logged);

		const written = new Map<string, Uint8Array>();
		const result = await applyScaffold({
			root: { composerJson },
			packages,
			read: async (path) => {
				if (hidden.has(path)) return null;
				const full = join(SITE, path);
				return existsSync(full) && statSync(full).isFile() ? readFileSync(full) : null;
			},
			write: (path, bytes) => {
				written.set(path, bytes);
			}
		});

		expect(result.generated.map((g) => g.destination)).toEqual([
			'web/autoload.php',
			'web/autoload_runtime.php'
		]);
		for (const g of result.generated) {
			expect(
				Buffer.from(written.get(g.destination)!).equals(
					readFileSync(join(SITE, g.destination))
				)
			).toBe(true);
		}
		expect([...result.copied.map((c) => c.destination)].sort()).toEqual([...logged].sort());
		for (const dest of logged) {
			expect(Buffer.from(written.get(dest)!).equals(readFileSync(join(SITE, dest)))).toBe(
				true
			);
		}
	});
});
