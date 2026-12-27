import { BuildsmithError } from '../core/errors';
import {
	INSTALLER_FRAMEWORKS,
	INSTALLER_TYPES,
	UNSUPPORTED_INSTALLERS,
	type InstallerRule,
	type InstallerType
} from './installer-types';
import type { LockedPackage } from './lock';

/** The root composer.json fields that decide install paths. */
export interface RootManifest {
	config?: Record<string, unknown>;
	extra?: Record<string, unknown>;
	require?: Record<string, unknown>;
	'require-dev'?: Record<string, unknown>;
}

/**
 * Overrides for `config.vendor-dir`, `config.bin-dir` and whether composer/installers is active.
 * Unset values fall back to the root, then to Composer's defaults; activity comes from the root's
 * `require` and `require-dev` unless `installersActive` says otherwise.
 */
export interface InstallerOptions {
	vendorDir?: string;
	binDir?: string;
	installersActive?: boolean;
}

type InstallerVars = Record<'name' | 'vendor' | 'type', string>;

function unsupported(message: string, remedy?: string): BuildsmithError {
	return new BuildsmithError('UnsupportedFeature', message, {
		stage: 'layout',
		...(remedy ? { remedy } : {})
	});
}

function refused(message: string): BuildsmithError {
	return new BuildsmithError('PolicyDenied', message, {
		stage: 'layout',
		remedy: 'Change the package or the root installer-paths so the install stays inside the project.'
	});
}

/**
 * Checks a relative install path and returns it without `.` segments, leading `./`, or trailing
 * slashes. Throws `PolicyDenied` for an absolute path, a `..` segment, or a path inside `.git`.
 */
function safePath(raw: string): string {
	if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw))
		throw refused(`install path "${raw}" is absolute`);
	const segments = raw.split('/');
	if (segments.includes('..')) throw refused(`install path "${raw}" contains ..`);
	const kept = segments.filter((segment) => segment !== '' && segment !== '.');
	if (kept.some((segment) => segment.toLowerCase() === '.git')) {
		throw refused(`install path "${raw}" lands inside .git`);
	}
	if (kept.length === 0) throw refused(`install path "${raw}" is the project root`);
	return kept.join('/');
}

function configString(root: RootManifest, key: string): string | undefined {
	const value = root.config?.[key];
	return typeof value === 'string' ? value : undefined;
}

function vendorDirOf(root: RootManifest, options: InstallerOptions): string {
	return options.vendorDir ?? configString(root, 'vendor-dir') ?? 'vendor';
}

function binDirOf(root: RootManifest, options: InstallerOptions, vendorDir: string): string {
	if (options.binDir !== undefined) return options.binDir;
	const configured = configString(root, 'bin-dir') ?? '{$vendor-dir}/bin';
	return configured.replaceAll('{$vendor-dir}', vendorDir);
}

function installersActive(root: RootManifest, options: InstallerOptions): boolean {
	if (options.installersActive !== undefined) return options.installersActive;
	return (
		root.require?.['composer/installers'] !== undefined ||
		root['require-dev']?.['composer/installers'] !== undefined
	);
}

/** Frameworks Composer's installer-disable turns off. `true`, "all" or "*" turns off every one. */
function disabledFrameworks(root: RootManifest): Set<string> {
	const disable = root.extra?.['installer-disable'];
	if (disable === undefined || disable === false) return new Set();
	const list: unknown[] = Array.isArray(disable) ? disable : [disable];
	if (list.some((entry) => entry === true || entry === 'all' || entry === '*')) {
		return new Set(Object.keys(INSTALLER_FRAMEWORKS));
	}
	return new Set(list.filter((entry): entry is string => typeof entry === 'string'));
}

/** The longest enabled framework key the type starts with, as composer/installers' findFrameworkType. */
function frameworkOf(type: string, disabled: ReadonlySet<string>): string | undefined {
	let found: string | undefined;
	for (const framework of Object.keys(INSTALLER_FRAMEWORKS)) {
		if (disabled.has(framework) || !type.startsWith(framework)) continue;
		if (found === undefined || framework.length > found.length) found = framework;
	}
	return found;
}

/** Composer's `extra.installer-paths` lookup: the first entry whose selector matches, in file order. */
function customTemplate(root: RootManifest, pkg: LockedPackage): string | undefined {
	const paths = root.extra?.['installer-paths'];
	if (paths === undefined || paths === null) return undefined;
	if (Array.isArray(paths) && paths.length === 0) return undefined;
	if (typeof paths !== 'object' || Array.isArray(paths)) {
		throw unsupported('extra.installer-paths must map a path to a list of selectors');
	}
	const vendor = pkg.name.split('/')[0];
	for (const [template, selectors] of Object.entries(paths)) {
		const list: unknown = typeof selectors === 'string' ? [selectors] : selectors;
		if (!Array.isArray(list) || list.some((selector) => typeof selector !== 'string')) {
			throw unsupported(
				`extra.installer-paths["${template}"] must be a string or a list of strings`
			);
		}
		for (const selector of list as string[]) {
			if (
				selector === pkg.name ||
				selector === `type:${pkg.type}` ||
				selector === `vendor:${vendor}`
			) {
				return template;
			}
			if (selector.startsWith('not-matching')) {
				throw unsupported(
					`installer-paths selector "${selector}" is not supported`,
					'Replace not-matching with explicit package names or type selectors.'
				);
			}
		}
	}
	return undefined;
}

function render(template: string, vars: InstallerVars): string {
	return template.replace(/\{\$([A-Za-z0-9_]*)\}/g, (placeholder, key: string) => {
		if (!Object.hasOwn(vars, key)) {
			throw unsupported(`installer path placeholder ${placeholder} is not supported`);
		}
		return vars[key as keyof InstallerVars];
	});
}

/** Applies one generated inflection rule to the variable it names. */
function applyRule(vars: InstallerVars, rule: InstallerRule): void {
	const value = vars[rule.var];
	switch (rule.op) {
		case 'lower':
			vars[rule.var] = value.replace(/[A-Z]/g, (c) => c.toLowerCase());
			break;
		case 'ucfirst':
			vars[rule.var] = value.replace(/^[a-z]/, (c) => c.toUpperCase());
			break;
		case 'ucwords':
			vars[rule.var] = value.replace(
				/(^|[ \t\r\n\f\v])([a-z])/g,
				(_, sep: string, c: string) => {
					return sep + c.toUpperCase();
				}
			);
			break;
		case 'replace':
			vars[rule.var] = value.split(rule.search).join(rule.replace);
			break;
		case 'regex':
			vars[rule.var] = value.replace(
				new RegExp(rule.pattern, `${rule.flags}g`),
				rule.replace
			);
			break;
	}
}

function entryOf(type: string, framework: string): InstallerType | undefined {
	if (!Object.hasOwn(INSTALLER_TYPES, type)) return undefined;
	const entry = INSTALLER_TYPES[type];
	return entry?.framework === framework ? entry : undefined;
}

/**
 * Places a package that one composer/installers framework claims, from its generated entry. The
 * inflection runs first; `extra.installer-name` replaces the name after it, as BaseInstaller does.
 */
function frameworkPath(pkg: LockedPackage, root: RootManifest, framework: string): string {
	const blocked = UNSUPPORTED_INSTALLERS.find((item) => item.framework === framework);
	if (blocked !== undefined) {
		throw unsupported(
			`${framework} packages install through ${blocked.installer}, which is not supported: ${blocked.reason}`,
			`Add an installer for the ${framework} framework before replaying the lock.`
		);
	}
	const entry = entryOf(pkg.type, framework);
	if (entry === undefined) {
		throw unsupported(
			`No installer for package type "${pkg.type}" (${pkg.name})`,
			'Add an installer for this type before replaying the lock.'
		);
	}
	const [vendor = '', name = ''] = pkg.name.split('/');
	const vars: InstallerVars = { name, vendor, type: pkg.type };
	for (const rule of entry.inflect ?? []) applyRule(vars, rule);
	if (pkg.installerName !== undefined) vars.name = pkg.installerName;
	return safePath(render(customTemplate(root, pkg) ?? entry.template, vars));
}

/**
 * roots/wordpress-core-installer's directory for core: the root `wordpress-install-dir` (a string or
 * a map by package name), then the package's own, then `wordpress`. It does not depend on
 * composer/installers being active.
 */
function wordpressCorePath(pkg: LockedPackage, root: RootManifest): string {
	const own = (pkg.raw.extra as Record<string, unknown> | undefined)?.['wordpress-install-dir'];
	const top = coreDirOf(root.extra?.['wordpress-install-dir'], pkg.name);
	return safePath(top ?? coreDirOf(own, pkg.name) ?? 'wordpress');
}

function coreDirOf(value: unknown, name: string): string | undefined {
	if (typeof value === 'string') return value === '' ? undefined : value;
	if (typeof value !== 'object' || value === null) return undefined;
	const mapped = (value as Record<string, unknown>)[name];
	return typeof mapped === 'string' && mapped !== '' ? mapped : undefined;
}

/**
 * The project-relative directory a locked package installs into, following composer/installers
 * (`extra.installer-paths` first, then its generated type table) and Composer's library path
 * (`vendor-dir/name[/target-dir]`). Drupal types always use the table. Other types use it only
 * while composer/installers is active; otherwise they fall back to the library path, as Composer
 * does. Throws `UnsupportedFeature` for a claimed type with no installer here, and `PolicyDenied`
 * for a path that is absolute, has `..`, or lands in `.git`.
 */
export function installPath(
	pkg: LockedPackage,
	root: RootManifest,
	options: InstallerOptions = {}
): string {
	const vendorDir = vendorDirOf(root, options);

	if (pkg.type === 'metapackage') {
		throw unsupported(`metapackage ${pkg.name} has no files`);
	}

	if (pkg.type.startsWith('drupal-')) return frameworkPath(pkg, root, 'drupal');
	if (pkg.type === 'wordpress-core') return wordpressCorePath(pkg, root);

	const framework = installersActive(root, options)
		? frameworkOf(pkg.type, disabledFrameworks(root))
		: undefined;
	if (framework !== undefined) return frameworkPath(pkg, root, framework);

	// oomphinc/composer-installers-extender hands the types a root names to installer-paths
	const extended = root.extra?.['installer-types'];
	const template =
		Array.isArray(extended) && extended.includes(pkg.type)
			? customTemplate(root, pkg)
			: undefined;
	if (template !== undefined) {
		const [vendor = '', name = ''] = pkg.name.split('/');
		return safePath(
			render(template, { vendor, type: pkg.type, name: pkg.installerName ?? name })
		);
	}

	const targetDir = typeof pkg.raw['target-dir'] === 'string' ? pkg.raw['target-dir'] : '';
	return safePath([vendorDir, pkg.name, targetDir].filter(Boolean).join('/'));
}

/** The bin links a package needs: where each link goes in `bin-dir`, and the file it points at. */
export function binLinks(
	pkg: LockedPackage,
	root: RootManifest,
	options: InstallerOptions = {}
): { link: string; target: string }[] {
	if (pkg.bin.length === 0) return [];
	const binDir = binDirOf(root, options, vendorDirOf(root, options));
	const base = installPath(pkg, root, options);
	return pkg.bin.map((bin) => ({
		link: safePath(`${binDir}/${bin.split('/').pop() ?? bin}`),
		target: safePath(`${base}/${bin}`)
	}));
}
