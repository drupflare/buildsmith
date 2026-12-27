import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { INSTALLER_TYPES, UNSUPPORTED_INSTALLERS } from '../../src/composer/installer-types';
import { binLinks, installPath, type RootManifest } from '../../src/composer/installers';
import { lockedPackages, parseLock, type LockedPackage } from '../../src/composer/lock';
import { isBuildsmithError } from '../../src/core/errors';

const SITE = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site';
const ORACLE_PRESENT = existsSync(join(SITE, 'composer.lock'));

// Types with no files to place. Every other type without an installer here falls back to vendor-dir.
const REFUSED_TYPES = new Set(['metapackage']);

function pkg(name: string, type: string, fields: Record<string, unknown> = {}): LockedPackage {
	return parseLock({
		'content-hash': 'x',
		packages: [{ name, version: '1.0.0', type, ...fields }]
	}).packages[0] as LockedPackage;
}

function codeOf(call: () => unknown): string | undefined {
	try {
		call();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'not-a-BuildsmithError';
	}
	return undefined;
}

describe.skipIf(!ORACLE_PRESENT)(
	'oracle tree (Varbase, Composer 2.9.8; skipped when the corpus is missing)',
	() => {
		if (!ORACLE_PRESENT) return;
		const composer = JSON.parse(
			readFileSync(join(SITE, 'composer.json'), 'utf8')
		) as RootManifest;
		const lock = parseLock(readFileSync(join(SITE, 'composer.lock'), 'utf8'));
		const packages = lockedPackages(lock);

		it('places every implemented package where the oracle tree has it', () => {
			const checked = packages.filter((entry) => !REFUSED_TYPES.has(entry.type));
			const failures: string[] = [];
			for (const entry of checked) {
				const path = installPath(entry, composer);
				if (!existsSync(join(SITE, path))) failures.push(`${entry.name} -> ${path}`);
			}
			expect(failures).toEqual([]);
			expect(checked.length).toBeGreaterThan(0);
		});

		it('refuses exactly the packages whose type has no installer here', () => {
			const refused = packages.filter((entry) => REFUSED_TYPES.has(entry.type));
			expect(refused.length).toBeGreaterThan(0);
			for (const entry of refused) {
				expect(
					codeOf(() => installPath(entry, composer)),
					entry.name
				).toBe('UnsupportedFeature');
			}
		});

		it('uses the root installer-paths for drupal/core and for recipes', () => {
			const core = packages.find((entry) => entry.name === 'drupal/core');
			expect(core && installPath(core, composer)).toBe('web/core');
			const recipe = packages.find((entry) => entry.type === 'drupal-recipe');
			expect(recipe && installPath(recipe, composer)).toBe(
				`recipes/${recipe?.name.split('/')[1]}`
			);
		});
	}
);

describe('installPath', () => {
	it('uses the Drupal table for each drupal-* type when the root has no installer-paths', () => {
		expect(installPath(pkg('drupal/core', 'drupal-core'), {})).toBe('core');
		expect(installPath(pkg('drupal/token', 'drupal-module'), {})).toBe('modules/token');
		expect(installPath(pkg('drupal/olivero', 'drupal-theme'), {})).toBe('themes/olivero');
		expect(installPath(pkg('drupal/varbase', 'drupal-profile'), {})).toBe('profiles/varbase');
		expect(installPath(pkg('drupal/x', 'drupal-library'), {})).toBe('libraries/x');
		expect(installPath(pkg('drupal/x', 'drupal-drush'), {})).toBe('drush/x');
		expect(installPath(pkg('acme/x', 'drupal-custom-module'), {})).toBe('modules/custom/x');
		expect(installPath(pkg('acme/x', 'drupal-custom-theme'), {})).toBe('themes/custom/x');
		expect(installPath(pkg('acme/x', 'drupal-custom-profile'), {})).toBe('profiles/custom/x');
		expect(installPath(pkg('drupal/r', 'drupal-recipe'), {})).toBe('recipes/r');
		expect(installPath(pkg('drupal/cfg', 'drupal-config'), {})).toBe('config/sync');
	});

	it('uses vendor-dir and target-dir for library and composer-plugin packages', () => {
		expect(installPath(pkg('example/lib', 'library'), {})).toBe('vendor/example/lib');
		expect(installPath(pkg('composer/installers', 'composer-plugin'), {})).toBe(
			'vendor/composer/installers'
		);
		expect(
			installPath(pkg('example/lib', 'library'), { config: { 'vendor-dir': 'deps/' } })
		).toBe('deps/example/lib');
		expect(installPath(pkg('example/lib', 'library', { 'target-dir': 'src' }), {}, {})).toBe(
			'vendor/example/lib/src'
		);
		expect(installPath(pkg('example/lib', 'library'), {}, { vendorDir: 'other' })).toBe(
			'other/example/lib'
		);
	});

	it('replaces {$name} with extra.installer-name', () => {
		const renamed = pkg('drupal/token', 'drupal-module', {
			extra: { 'installer-name': 'tok' }
		});
		expect(installPath(renamed, {})).toBe('modules/tok');
	});

	it('takes the first installer-paths entry whose selector matches, in file order', () => {
		const root: RootManifest = {
			extra: {
				'installer-paths': {
					'web/modules/custom/{$name}': ['type:drupal-module'],
					'web/modules/contrib/{$name}': ['drupal/token']
				}
			}
		};
		expect(installPath(pkg('drupal/token', 'drupal-module'), root)).toBe(
			'web/modules/custom/token'
		);
	});

	it('matches installer-paths by vendor, substitutes {$vendor}, and drops a leading ./', () => {
		const root: RootManifest = {
			extra: { 'installer-paths': { './drush/{$vendor}/{$name}': ['vendor:acme'] } }
		};
		expect(installPath(pkg('acme/x', 'drupal-drush'), root)).toBe('drush/acme/x');
	});

	it('uses installer-name inside an installer-paths template', () => {
		const root: RootManifest = {
			extra: { 'installer-paths': { 'web/themes/{$name}': ['type:drupal-theme'] } }
		};
		const named = pkg('acme/x', 'drupal-theme', { extra: { 'installer-name': 'x_theme' } });
		expect(installPath(named, root)).toBe('web/themes/x_theme');
	});

	it('refuses a type with no installer, and names it', () => {
		for (const type of ['metapackage', 'drupal-unknown']) {
			expect(
				codeOf(() => installPath(pkg('a/b', type), {})),
				type
			).toBe('UnsupportedFeature');
		}
		try {
			installPath(pkg('a/b', 'drupal-unknown'), {});
		} catch (error) {
			expect(String(error)).toContain('drupal-unknown');
		}
	});

	it('falls back to vendor-dir/name for a type no installer claims, as LibraryInstaller does', () => {
		expect(installPath(pkg('symfony/bridge', 'symfony-bridge'), {})).toBe(
			'vendor/symfony/bridge'
		);
		expect(installPath(pkg('acme/thing', 'class'), {})).toBe('vendor/acme/thing');
		expect(
			installPath(pkg('acme/thing', 'acme-custom'), { config: { 'vendor-dir': 'lib' } })
		).toBe('lib/acme/thing');
		expect(installPath(pkg('acme/thing', 'class', { 'target-dir': 'Src' }), {})).toBe(
			'vendor/acme/thing/Src'
		);
	});

	it('places a type named in extra.installer-types by installer-paths, as installers-extender does', () => {
		const root: RootManifest = {
			extra: {
				'installer-types': ['bower-asset', 'npm-asset'],
				'installer-paths': {
					'docroot/libraries/{$name}': ['type:drupal-library', 'type:npm-asset']
				}
			}
		};
		expect(installPath(pkg('npm-asset/dropzone', 'npm-asset'), root)).toBe(
			'docroot/libraries/dropzone'
		);
		// a named type that no path claims stays in vendor, and so does a type that is not named
		expect(installPath(pkg('bower-asset/x', 'bower-asset'), root)).toBe('vendor/bower-asset/x');
		expect(
			installPath(pkg('npm-asset/dropzone', 'npm-asset'), {
				extra: { 'installer-paths': root.extra!['installer-paths'] }
			})
		).toBe('vendor/npm-asset/dropzone');
	});

	it('refuses not-matching selectors by name', () => {
		const root: RootManifest = {
			extra: { 'installer-paths': { 'web/x/{$name}': ['not-matching:drupal/token'] } }
		};
		expect(codeOf(() => installPath(pkg('drupal/a', 'drupal-module'), root))).toBe(
			'UnsupportedFeature'
		);
		try {
			installPath(pkg('drupal/a', 'drupal-module'), root);
		} catch (error) {
			expect(String(error)).toContain('not-matching');
		}
	});

	it('refuses a placeholder other than name, vendor or type', () => {
		const root: RootManifest = {
			extra: { 'installer-paths': { 'web/{$version}': ['type:drupal-module'] } }
		};
		expect(codeOf(() => installPath(pkg('drupal/a', 'drupal-module'), root))).toBe(
			'UnsupportedFeature'
		);
	});

	it('refuses installer-paths that is not a map of selector lists', () => {
		expect(
			codeOf(() =>
				installPath(pkg('drupal/a', 'drupal-module'), {
					extra: { 'installer-paths': 'web' }
				})
			)
		).toBe('UnsupportedFeature');
	});

	it('refuses an absolute path', () => {
		const root: RootManifest = {
			extra: { 'installer-paths': { '/opt/{$name}': ['type:drupal-module'] } }
		};
		expect(codeOf(() => installPath(pkg('drupal/a', 'drupal-module'), root))).toBe(
			'PolicyDenied'
		);
		expect(
			codeOf(() => installPath(pkg('example/lib', 'library'), {}, { vendorDir: '/abs' }))
		).toBe('PolicyDenied');
	});

	it('refuses a path with a .. segment', () => {
		const escape = pkg('drupal/a', 'drupal-module', {
			extra: { 'installer-name': '../escape' }
		});
		expect(codeOf(() => installPath(escape, {}))).toBe('PolicyDenied');
	});

	it('refuses a path that lands inside .git', () => {
		const git = pkg('drupal/a', 'drupal-module', { extra: { 'installer-name': '.git' } });
		expect(codeOf(() => installPath(git, {}))).toBe('PolicyDenied');
	});
});

describe('binLinks', () => {
	it('links each bin into vendor/bin and points it at the installed file', () => {
		const lib = pkg('example/lib', 'library', { bin: ['bin/lib-tool'] });
		expect(binLinks(lib, {})).toEqual([
			{ link: 'vendor/bin/lib-tool', target: 'vendor/example/lib/bin/lib-tool' }
		]);
	});

	it('reads bin-dir from the root, with a trailing slash and the {$vendor-dir} placeholder', () => {
		const lib = pkg('example/lib', 'library', { bin: ['bin/lib-tool'] });
		expect(binLinks(lib, { config: { 'bin-dir': 'bin/' } })[0]?.link).toBe('bin/lib-tool');
		expect(binLinks(lib, { config: { 'vendor-dir': 'deps' } })[0]?.link).toBe(
			'deps/bin/lib-tool'
		);
	});

	it('returns nothing for a package with no bin entries', () => {
		expect(binLinks(pkg('example/lib', 'library'), {})).toEqual([]);
	});
});

const ACTIVE: RootManifest = { require: { 'composer/installers': '^2.3' } };

describe('composer/installers table', () => {
	it('installs every generated type at the path its template yields', () => {
		for (const [type, entry] of Object.entries(INSTALLER_TYPES)) {
			const expected = entry.template
				.replaceAll('{$name}', 'sample')
				.replaceAll('{$vendor}', 'acme')
				.replace(/\/$/, '');
			const named = pkg('acme/x', type, { extra: { 'installer-name': 'sample' } });
			expect(installPath(named, ACTIVE), type).toBe(expected);
		}
	});

	it('places WordPress packages under wp-content', () => {
		const at = (type: string) => installPath(pkg('acme/akismet', type), ACTIVE);
		expect(at('wordpress-plugin')).toBe('wp-content/plugins/akismet');
		expect(at('wordpress-theme')).toBe('wp-content/themes/akismet');
		expect(at('wordpress-muplugin')).toBe('wp-content/mu-plugins/akismet');
		expect(at('wordpress-dropin')).toBe('wp-content/akismet');
	});

	it('refuses an unknown WordPress type when composer/installers is active', () => {
		expect(codeOf(() => installPath(pkg('acme/x', 'wordpress-unknown'), ACTIVE))).toBe(
			'UnsupportedFeature'
		);
	});

	it('sends joomla types to vendor-dir, since composer/installers 2.3.0 has no Joomla installer', () => {
		expect(installPath(pkg('acme/com-x', 'joomla-component'), ACTIVE)).toBe(
			'vendor/acme/com-x'
		);
	});

	it('inflects names with the generated rules', () => {
		expect(installPath(pkg('acme/some-thing', 'akaunting-module'), ACTIVE)).toBe(
			'modules/SomeThing'
		);
		expect(installPath(pkg('acme/blog-post-module', 'asgard-module'), ACTIVE)).toBe(
			'Modules/BlogPost'
		);
		expect(installPath(pkg('acme/cockpit-mail', 'cockpit-module'), ACTIVE)).toBe(
			'cockpit/modules/addons/Mail'
		);
		expect(installPath(pkg('acme.co/oc-mail-plugin', 'october-plugin'), ACTIVE)).toBe(
			'plugins/acmeco/mail'
		);
	});

	it('lowercases the name after the regex, for a name a lock would not hold', () => {
		const mixed = { ...pkg('acme/x', 'sydes-theme'), name: 'acme/Foo-THEME' };
		expect(installPath(mixed, ACTIVE)).toBe('themes/foo-theme');
	});

	it('names the framework when a claimed type has an installer the rule set cannot express', () => {
		for (const item of UNSUPPORTED_INSTALLERS) {
			const type = `${item.framework}-module`;
			expect(
				codeOf(() => installPath(pkg('acme/x', type), ACTIVE)),
				item.installer
			).toBe('UnsupportedFeature');
			try {
				installPath(pkg('acme/x', type), ACTIVE);
			} catch (error) {
				expect(String(error), item.installer).toContain(item.framework);
			}
		}
	});
});

describe('composer/installers activation', () => {
	const wp = pkg('acme/akismet', 'wordpress-plugin');

	it('falls back to vendor-dir when the root does not require composer/installers', () => {
		expect(installPath(wp, {})).toBe('vendor/acme/akismet');
	});

	it('reads require-dev and the installersActive option', () => {
		expect(installPath(wp, { 'require-dev': { 'composer/installers': '^2.3' } })).toBe(
			'wp-content/plugins/akismet'
		);
		expect(installPath(wp, {}, { installersActive: true })).toBe('wp-content/plugins/akismet');
		expect(installPath(wp, ACTIVE, { installersActive: false })).toBe('vendor/acme/akismet');
	});

	it('gives extra.installer-paths precedence over the WordPress template', () => {
		const root: RootManifest = {
			...ACTIVE,
			extra: { 'installer-paths': { 'web/plugins/{$name}': ['type:wordpress-plugin'] } }
		};
		expect(installPath(wp, root)).toBe('web/plugins/akismet');
	});
});

describe('composer/installers WordPress core', () => {
	const core = pkg('roots/wordpress-no-content', 'wordpress-core');

	it('installs core into the root wordpress-install-dir, as roots/wordpress-core-installer does', () => {
		expect(installPath(core, { extra: { 'wordpress-install-dir': 'web/wp' } })).toBe('web/wp');
	});

	it('reads a per-package map, then the package extra, then the default', () => {
		const mapped = { extra: { 'wordpress-install-dir': { [core.name]: 'site/core' } } };
		expect(installPath(core, mapped)).toBe('site/core');
		const own = pkg('roots/wordpress-no-content', 'wordpress-core', {
			extra: { 'wordpress-install-dir': 'own/wp' }
		});
		expect(installPath(own, {})).toBe('own/wp');
		expect(installPath(core, {})).toBe('wordpress');
	});

	it('refuses a core directory that leaves the project', () => {
		const root = { extra: { 'wordpress-install-dir': '../wp' } };
		expect(codeOf(() => installPath(core, root))).toBe('PolicyDenied');
	});
});

describe('composer/installers installer-disable', () => {
	const wp = pkg('acme/akismet', 'wordpress-plugin');
	const disabling = (value: unknown): RootManifest => ({
		...ACTIVE,
		extra: { 'installer-disable': value }
	});

	it('sends a disabled framework to vendor-dir', () => {
		expect(installPath(wp, disabling(['wordpress']))).toBe('vendor/acme/akismet');
		expect(installPath(wp, disabling('wordpress'))).toBe('vendor/acme/akismet');
		expect(installPath(wp, disabling(true))).toBe('vendor/acme/akismet');
		expect(installPath(wp, disabling('*'))).toBe('vendor/acme/akismet');
	});

	it('leaves other frameworks enabled', () => {
		expect(installPath(wp, disabling(['drupal', 'fuel']))).toBe('wp-content/plugins/akismet');
		expect(installPath(wp, disabling(false))).toBe('wp-content/plugins/akismet');
	});

	it('matches the longest framework key, so fuelphp types are not read as fuel', () => {
		const component = pkg('acme/x', 'fuelphp-component');
		expect(installPath(component, ACTIVE)).toBe('components/x');
		expect(codeOf(() => installPath(component, disabling(['fuelphp'])))).toBe(
			'UnsupportedFeature'
		);
	});
});
