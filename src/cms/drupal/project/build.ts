import { BuildsmithError } from '../../../core/errors';
import type { Policy, Relaxation } from '../../../core/types';
import { PACKAGE_DIR, synthesize, type InfoFile } from './package';
import {
	STOCK_VERSION,
	stockComposerJson,
	stockCore,
	stockLockText,
	type StockProfile
} from './stock';

type Json = Record<string, unknown>;

/** The tree directory a profile repository is copied into. The path repository names it. */
export const PROFILE_DIR = 'profile';

const ASSET_PACKAGIST = 'https://asset-packagist.org';
const CORE_COMPANIONS =
	/^drupal\/core-(composer-scaffold|project-message|recipe-unpack|recommended)$/;
const DRUSH = 'drush/drush';

/** Which project a provision request builds. A repository project is the source tree itself. */
export type ProjectSpec = (
	| { kind: 'stock'; profile: StockProfile }
	// a string template is a packagist release, as `composer create-project` names it
	| { kind: 'profile'; template?: Json | string; drush?: boolean }
	| { kind: 'repository'; omit?: readonly string[]; drush?: boolean }
	| { kind: 'package'; drush?: boolean }
) & {
	/** Packages added to the root composer.json, such as a database driver. */
	require?: Readonly<Record<string, string>>;
};

/** The root composer.json a build installs, with the lock to replay when one is usable. */
export interface ProjectResult {
	composerJson: Json;
	/** composer.lock text to replay. Undefined means the lock is solved. */
	lock?: string;
	relaxations: Relaxation[];
	warnings: string[];
}

/** A package build: the root result, the package's own composer.json and whether it was synthesised. */
export interface PackageResult extends ProjectResult {
	packageJson: Json;
	synthesized: boolean;
}

const isObject = (value: unknown): value is Json =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A stock profile at a core release. The shipped release replays the shipped lock and runs no
 * solve; any other release is solved.
 */
export function stockProject(version?: string): ProjectResult {
	return {
		composerJson: stockComposerJson(version),
		...(stockCore(version) === STOCK_VERSION ? { lock: stockLockText() } : {}),
		relaxations: [],
		warnings: []
	};
}

/**
 * A profile repository installed as a path package under {@link PROFILE_DIR}. The root requires the
 * profile at `@dev`, its repositories come first, then asset-packagist, then the template's own.
 * Core companion pins (`drupal/core-composer-scaffold`, `-project-message`, `-recommended`) become
 * `*` and each change is a relaxation; the profile's own core requirement decides the release.
 * Throws `Unsatisfiable` when the profile composer.json has no name.
 */
export function profileProject(options: {
	profile: Json;
	template?: Json;
	drush?: boolean;
}): ProjectResult {
	const name = options.profile.name;
	if (typeof name !== 'string' || name === '') {
		throw new BuildsmithError('Unsatisfiable', 'the profile composer.json has no name', {
			stage: 'resolve',
			remedy: 'name the profile package in its composer.json'
		});
	}
	// without a template the recommended project supplies the web root and installer paths
	const root: Json = structuredClone(options.template ?? stockComposerJson());
	const templateRepositories = repositoryList(root.repositories);
	const require: Record<string, unknown> = { ...(isObject(root.require) ? root.require : {}) };
	const relaxations: Relaxation[] = [];
	for (const [pkg, constraint] of Object.entries(require)) {
		if (!CORE_COMPANIONS.test(pkg) || constraint === '*') continue;
		relaxations.push({
			subject: pkg,
			requested: String(constraint),
			effective: '*',
			rule: 'project:core-companion',
			evidence: `${pkg} pinned to ${String(constraint)} by the template; the profile decides the core release`
		});
		require[pkg] = '*';
	}
	require[name] = '@dev';
	const warnings = addDrush(require, options.drush ?? true);

	const repositories = [
		{ type: 'path', url: PROFILE_DIR, options: { symlink: false } },
		...repositoryList(options.profile.repositories).filter(isForeign),
		...templateRepositories.filter(isForeign)
	];
	const hasAsset = repositories.some((entry) => isObject(entry) && entry.url === ASSET_PACKAGIST);
	if (!hasAsset) {
		repositories.splice(
			1 + repositoryList(options.profile.repositories).filter(isForeign).length,
			0,
			{ type: 'composer', url: ASSET_PACKAGIST }
		);
	}
	root.require = require;
	root.repositories = repositories;
	root['minimum-stability'] = 'dev';
	root['prefer-stable'] = true;
	return { composerJson: root, relaxations, warnings };
}

/**
 * A module, theme, suite or plugin repository installed as a path package under {@link PACKAGE_DIR}.
 * The root requires the package at `@dev` on the template, so the template's core pins decide the
 * release. Without a composer.json, one is synthesised from the info files and recorded as a
 * relaxation. A composer plugin is allowed in `config.allow-plugins`.
 */
export function packageProject(options: {
	composerJson?: Json;
	infos: InfoFile[];
	template: Json;
	drush?: boolean;
}): PackageResult {
	const relaxations: Relaxation[] = [];
	const warnings: string[] = [];
	const synthesized = options.composerJson === undefined;
	let packageJson = options.composerJson;
	if (packageJson === undefined) {
		const made = synthesize(options.infos);
		packageJson = made.json;
		warnings.push(...made.warnings);
		relaxations.push({
			subject: made.name,
			requested: 'composer.json',
			effective: 'synthesized',
			rule: 'package:synthesized-composer',
			evidence: `${made.source} with no composer.json`
		});
	}
	const name = packageJson.name;
	if (typeof name !== 'string' || name === '') {
		throw new BuildsmithError('Unsatisfiable', 'the package composer.json has no name', {
			stage: 'resolve',
			remedy: 'name the package in its composer.json'
		});
	}

	const root: Json = structuredClone(options.template);
	const require: Record<string, unknown> = { ...(isObject(root.require) ? root.require : {}) };
	require[name] = '@dev';
	warnings.push(...addDrush(require, options.drush ?? true));

	const own = repositoryList(packageJson.repositories).filter(isForeign);
	const templateRepositories = repositoryList(root.repositories).filter(isForeign);
	const needsAsset =
		Object.keys(isObject(packageJson.require) ? packageJson.require : {}).some((pkg) =>
			/^(npm|bower)-asset\//.test(pkg)
		) &&
		![...own, ...templateRepositories].some((e) => isObject(e) && e.url === ASSET_PACKAGIST);
	root.repositories = [
		{ type: 'path', url: PACKAGE_DIR, options: { symlink: false } },
		...own,
		...(needsAsset ? [{ type: 'composer', url: ASSET_PACKAGIST }] : []),
		...templateRepositories
	];
	root.require = require;
	if (packageJson.type === 'composer-plugin') {
		const config = isObject(root.config) ? root.config : {};
		const plugins = isObject(config['allow-plugins']) ? config['allow-plugins'] : {};
		root.config = { ...config, 'allow-plugins': { ...plugins, [name]: true } };
	}
	return { composerJson: root, relaxations, warnings, packageJson, synthesized };
}

/**
 * A project repository, with the named packages left out and drush added when the tree lacks it.
 * Each omitted name leaves the root require and every `package` repository that defines it, and
 * the lock is dropped so the solve decides again. A dependency that still requires an omitted name
 * brings it back. Adding drush keeps the lock: it no longer matches composer.json, so the build
 * solves and prefers the locked versions.
 */
export function repositoryProject(options: {
	composerJson: Json;
	lock?: string;
	omit?: readonly string[];
	drush?: boolean;
}): ProjectResult {
	const root: Json = structuredClone(options.composerJson);
	const omit = [...new Set(options.omit ?? [])];
	const warnings: string[] = [];
	const require = { ...(isObject(root.require) ? root.require : {}) } as Record<string, unknown>;
	const requireDev = { ...(isObject(root['require-dev']) ? root['require-dev'] : {}) } as Record<
		string,
		unknown
	>;
	const lockedNames = options.lock ? lockNames(options.lock) : new Set<string>();
	let changed = false;

	for (const name of omit) {
		const declared = name in require || name in requireDev;
		if (!declared && !lockedNames.has(name)) {
			warnings.push(`omit: ${name} is not in the project`);
			continue;
		}
		delete require[name];
		delete requireDev[name];
		warnings.push(`omit: ${name} left out of the project`);
		changed = true;
	}
	const omitted = new Set(omit);
	const kept = repositoryList(root.repositories).filter((entry) => {
		if (!isObject(entry)) return true;
		if (
			entry.type === 'package' &&
			isObject(entry.package) &&
			omitted.has(String(entry.package.name))
		) {
			warnings.push(`omit: repository for ${String(entry.package.name)} left out`);
			changed = true;
			return false;
		}
		const only = Array.isArray(entry.only) ? entry.only.map(String) : [];
		if (only.length > 0 && only.every((name) => omitted.has(name))) {
			warnings.push(`omit: repository ${String(entry.url)} only serves omitted packages`);
			changed = true;
			return false;
		}
		return true;
	});
	if (kept.length !== repositoryList(root.repositories).length) root.repositories = kept;

	if (options.drush !== false && !(DRUSH in require) && !(DRUSH in requireDev)) {
		require[DRUSH] = '*';
		warnings.push('drush: added drush/drush to the root require');
	}
	root.require = require;
	if (Object.keys(requireDev).length > 0 || 'require-dev' in root)
		root['require-dev'] = requireDev;
	return {
		composerJson: root,
		...(options.lock !== undefined && !changed ? { lock: options.lock } : {}),
		relaxations: [],
		warnings
	};
}

/**
 * The project with `add` in its root require. A lock it carries then no longer matches, so the
 * build solves and keeps the locked versions.
 */
export function withRequire<T extends ProjectResult>(
	result: T,
	add: Readonly<Record<string, string>> = {}
): T {
	if (Object.keys(add).length === 0) return result;
	const current = isObject(result.composerJson.require) ? result.composerJson.require : {};
	return { ...result, composerJson: { ...result.composerJson, require: { ...current, ...add } } };
}

/**
 * The policy a profile build runs under: patches that do not apply are recorded and the build goes
 * on. A policy that already names patch rules keeps them and changes only `onFailure`.
 */
export function tolerantPatches(policy: Policy): Policy {
	return {
		...policy,
		patches: { ...(policy.patches ?? { mode: 'apply' }), onFailure: 'tolerate' }
	};
}

/** Adds drush to the require map when it is absent and enabled. Returns the warning, if any. */
function addDrush(require: Record<string, unknown>, enabled: boolean): string[] {
	if (!enabled || DRUSH in require) return [];
	require[DRUSH] = '*';
	return ['drush: added drush/drush to the root require'];
}

/** Repositories as a list. The object form keys each entry by name; `false` disables packagist.org. */
function repositoryList(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	if (!isObject(value)) return [];
	return Object.entries(value).map(([key, entry]) =>
		entry === false ? { [key]: false } : entry
	);
}

/** Drops path repositories, which the build sets itself. Keeps the packagist switch and the rest. */
const isForeign = (entry: unknown): boolean => !(isObject(entry) && entry.type === 'path');

function lockNames(text: string): Set<string> {
	const lock = JSON.parse(text) as {
		packages?: { name: string }[];
		'packages-dev'?: { name: string }[];
	};
	return new Set(
		[...(lock.packages ?? []), ...(lock['packages-dev'] ?? [])].map((pkg) => pkg.name)
	);
}
