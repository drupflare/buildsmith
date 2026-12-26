import { tokenize } from '@drupflare/anachron';
import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import type { Host, Policy, TreeManifest } from '../core/types';
import type { LibraryDeclaration } from '../libraries/declare';
import { prepareLibraries, type LibraryAdded } from '../libraries/install';
import { readBytes } from '../storage/cas';
import { Vfs } from '../storage/vfs';
import {
	generateAutoload,
	type AutoloadPackage,
	type AutoloadRules,
	type SourceTree
} from './autoload';
import { contentHash, isLockFresh } from './content-hash';
import {
	installLock,
	type InstallOptions,
	type InstallResult,
	type PatchOutcome,
	type SelectedPackage
} from './install';
import { generateInstalled, type InstalledPackage } from './installed';
import { installPath, type RootManifest } from './installers';
import { readJsonLoose } from './json';
import { parseLock, type LockedPackage, type LockSkip, type ParsedLock } from './lock';
import { mergeIncludes, readMergePlugin } from './merge-plugin';
import { resolveComposerPatches } from './patches';
import { scanClasses, type TokenSource } from './php-scan';
import { installPrepared, type PreparedRecord, type PreparedStore } from './prepared';
import { applyScaffold, type ScaffoldPackage } from './scaffold';
import { isPlatformName } from './solver';
import { normalizeVersion } from './version';

/** Resolves a composer.json to a lock when none is supplied or the supplied one is stale. */
export type ResolveLock = (request: {
	composerJson: Record<string, unknown>;
}) => Promise<ParsedLock>;

/** Input to {@link prepareProject}. */
export interface PrepareOptions {
	/** The root composer.json, as text or parsed. Text is written to the tree unchanged. */
	composerJson: string | Record<string, unknown>;
	/** The composer.lock, as text or parsed. Text is written to the tree unchanged. */
	lock?: string | Record<string, unknown>;
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	policy: Policy;
	resolve?: ResolveLock;
	pathSources?: InstallOptions['pathSources'];
	/** Reads project patch files named by `local:<path>` patch URLs. */
	patchSources?: InstallOptions['patchSources'];
	/** An existing tree to build on. */
	base?: TreeManifest;
	/** Reuses a stored tree for the same inputs, or the unchanged packages of `previous`. */
	reuse?: { store: PreparedStore; previous?: PreparedRecord };
	/**
	 * Fetches frontend libraries the tree refers to and does not hold. `false` turns it off.
	 * `declared` adds libraries no file names.
	 */
	libraries?: false | { declared?: readonly LibraryDeclaration[] };
	/** Must be `vendor`. Autoload output hard-codes that name. */
	vendorDir?: string;
	/** Installs packages-dev. Default false. */
	dev?: boolean;
	/** Files written into the tree, each added to the root `autoload.files`. Paths are project-relative. */
	bootstrapFiles?: { path: string; contents: string }[];
	/** Parsed patches files by name, for the root `patches-file` setting. */
	patchFiles?: Record<string, unknown>;
	/** A parsed patches.lock.json. When given, it is the whole patch answer. */
	patchesLock?: unknown;
	/** Turns PHP source into tokens for the classmap scan. Default: anachron's tokenizer. */
	tokenize?: TokenSource;
	allowRemote?: InstallOptions['allowRemote'];
	signal?: AbortSignal;
	onEvent?: InstallOptions['onEvent'];
}

/** What {@link prepareProject} produced. `manifest` is the one committed tree. */
export interface PreparedProject {
	manifest: TreeManifest;
	lock: ParsedLock;
	composerJson: Record<string, unknown>;
	selected: SelectedPackage[];
	patches: PatchOutcome[];
	skipped: LockSkip[];
	/** Plugins installed as files that still need PHP at install time. They are not run. */
	requiresExecution: LockSkip[];
	/** Repairs made to the root composer.json so it could be read, one line each. The tree holds the repaired text. */
	warnings: string[];
	/** Project-relative paths the scaffold and the vendor generators wrote. */
	generated: string[];
	/** Included composer.json files the merge-plugin section merged, in merge order. Empty without a section. */
	merged: string[];
	/** With `reuse`: keep this and pass it as `previous` next time. */
	record?: PreparedRecord;
	/** Frontend libraries fetched because the tree referred to them. */
	libraries: LibraryAdded[];
}

type Json = Record<string, unknown>;

interface MergeOutcome {
	install: InstallResult;
	lock: ParsedLock;
	/** The root composer.json with the included sections merged in. The written file stays the root. */
	effective: Json;
	merged: string[];
	warnings: string[];
	/** True when a resolve ran, so the lock text must be written again. */
	changed: boolean;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PHP_SOURCE = /\.(php|inc|hh)$/;
const MERGE_PASSES = 3;

const isObject = (value: unknown): value is Json =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const keysOf = (value: unknown): string[] => (isObject(value) ? Object.keys(value) : []);

const stringsOf = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/**
 * The `vendor/autoload_runtime.php` symfony/runtime's composer plugin writes from its template, for a
 * project whose vendor directory sits in the project root. Only `extra.runtime.class` is read; any
 * other option throws `UnsupportedFeature`, since rendering it as PHP is not done here.
 */
export function autoloadRuntimeOf(template: string, runtime: unknown): string {
	const options = isObject(runtime) ? runtime : {};
	const other = Object.keys(options).find((key) => key !== 'class');
	if (other !== undefined) {
		throw new BuildsmithError('UnsupportedFeature', `extra.runtime.${other} is not supported`, {
			stage: 'layout',
			remedy: 'remove the option, or install with PHP'
		});
	}
	const cls =
		typeof options.class === 'string' ? options.class : 'Symfony\\Runtime\\SymfonyRuntime';
	const phpString = `'${cls.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
	const values: Record<string, string> = {
		'%project_dir%': 'dirname(__DIR__, 1)',
		'%runtime_class%': phpString,
		'%runtime_options%': "[  'project_dir' => dirname(__DIR__, 1),\n]"
	};
	return template.replace(
		/%(project_dir|runtime_class|runtime_options)%/g,
		(key) => values[key]!
	);
}

function composerJsonOf(input: string | Json): { value: Json; repairs: string[] } {
	const { value, repairs } =
		typeof input === 'string'
			? readJsonLoose(input, 'composer.json')
			: { value: input, repairs: [] };
	if (!isObject(value)) {
		throw new BuildsmithError('LockMismatch', 'composer.json must be an object', {
			stage: 'inspect',
			remedy: 'check that composer.json is a JSON object'
		});
	}
	return { value, repairs };
}

async function chooseLock(
	options: PrepareOptions,
	composerJson: Json
): Promise<{ lock: ParsedLock; text?: string }> {
	const given = options.lock;
	if (given !== undefined) {
		const lock = parseLock(given);
		const fresh = isLockFresh(composerJson, lock).fresh;
		if (fresh && options.policy.lock !== 'refresh') {
			return { lock, text: typeof given === 'string' ? given : undefined };
		}
		if (options.policy.lock === 'frozen' || options.resolve === undefined) {
			throw new BuildsmithError(
				'LockMismatch',
				fresh
					? 'the policy asks for a refresh, and no resolver is set'
					: 'composer.lock does not match composer.json',
				{
					stage: 'resolve',
					remedy: 'run composer update and commit the new composer.lock, or supply a resolver'
				}
			);
		}
		return { lock: await options.resolve({ composerJson }) };
	}
	if (options.resolve === undefined) {
		throw new BuildsmithError(
			'LockMismatch',
			'no composer.lock was supplied and no resolver is set',
			{
				stage: 'resolve',
				remedy: 'supply composer.lock or a resolve function'
			}
		);
	}
	return { lock: await options.resolve({ composerJson }) };
}

/**
 * Turns a composer.json and its lock into a finished project tree. Installs the locked packages,
 * copies the Drupal scaffold when the lock has it, then writes the autoload, installed and platform
 * files into `vendor/`. Commits the tree once. Calls no PHP: plugins that need it are reported in
 * `requiresExecution`.
 *
 * With a lock, the lock is used when it matches composer.json. A stale lock goes to `resolve` unless
 * the policy is `frozen`. Throws `LockMismatch` when no usable lock exists, `UnsupportedFeature`
 * for a vendor directory other than `vendor` or an option the generators do not support, and
 * whatever `installLock` throws for the packages themselves.
 */
export async function prepareProject(options: PrepareOptions): Promise<PreparedProject> {
	if ((options.vendorDir ?? 'vendor') !== 'vendor') {
		throw new BuildsmithError(
			'UnsupportedFeature',
			'the autoload generator writes only into vendor',
			{ stage: 'layout', remedy: 'use the default vendor directory' }
		);
	}
	const { value: composerJson, repairs } = composerJsonOf(options.composerJson);
	const config = isObject(composerJson.config) ? composerJson.config : {};
	let { lock, text: lockText } = await chooseLock(options, composerJson);
	const dev = options.dev === true;
	const patches = resolveComposerPatches({
		composerJson,
		lock,
		policy: options.policy,
		files: options.patchFiles,
		patchesLock: options.patchesLock
	});
	const request: InstallOptions = {
		lock,
		composerJson,
		host: options.host,
		meter: options.meter,
		policy: options.policy,
		patches,
		dev,
		allowRemote: options.allowRemote,
		base: options.base,
		pathSources: options.pathSources,
		patchSources: options.patchSources,
		signal: options.signal,
		onEvent: options.onEvent
	};
	const reused = options.reuse
		? await installPrepared({ ...request, ...options.reuse })
		: undefined;
	let install: InstallResult = reused ?? (await installLock(request));

	const merge = await applyMergePlugin(options, composerJson, lock, install, dev);
	const effective = merge?.effective ?? composerJson;
	if (merge) {
		({ lock, install } = merge);
		if (merge.changed) lockText = lockFileText(lock);
	}

	const vfs = new Vfs(install.manifest, options.host.blobs);
	const written: string[] = [];
	const write = (path: string, bytes: Uint8Array) => {
		vfs.write(path, bytes);
		written.push(path);
	};
	const rootText =
		typeof options.composerJson === 'string' && repairs.length === 0
			? options.composerJson
			: `${JSON.stringify(composerJson, null, 4)}\n`;
	vfs.write('composer.json', encoder.encode(rootText));
	if (lockText !== undefined) vfs.write('composer.lock', encoder.encode(lockText));
	const bootstrap = options.bootstrapFiles ?? [];
	for (const file of bootstrap) vfs.write(file.path, encoder.encode(file.contents));

	const lockedNow = dev ? [...lock.packages, ...lock.packagesDev] : lock.packages;
	const byName = new Map<string, LockedPackage>(lockedNow.map((pkg) => [pkg.name, pkg]));
	const selectedByName = new Map(install.selected.map((pkg) => [pkg.name, pkg]));

	if (byName.has('drupal/core-composer-scaffold')) {
		const packages: ScaffoldPackage[] = install.selected.flatMap((pkg) => {
			const locked = byName.get(pkg.name);
			return locked ? [{ ...locked, installPath: pkg.installPath }] : [];
		});
		await applyScaffold({
			root: { composerJson: effective },
			packages,
			read: (path) => vfs.read(path),
			write: write
		});
	}

	const texts = new Map<string, string>();
	for (const path of vfs.list('')) {
		if (!PHP_SOURCE.test(path)) continue;
		const bytes = await vfs.read(path);
		if (bytes) texts.set(path, decoder.decode(bytes));
	}
	const tree: SourceTree = {
		kind(path) {
			if (vfs.exists(path)) return 'file';
			return path === '' || vfs.list(path).length > 0 ? 'dir' : null;
		},
		read: (path) => texts.get(path) ?? null,
		list: (path) => vfs.list(path)
	};

	const packages: AutoloadPackage[] = lockedNow.map((pkg) => ({
		name: pkg.name,
		installPath: packageDir(pkg, selectedByName, effective),
		autoload: pkg.autoload as AutoloadRules,
		requires: keysOf(pkg.require),
		replaces: keysOf(pkg.raw.replace),
		provides: keysOf(pkg.raw.provide),
		includePaths: stringsOf(pkg.raw['include-path']),
		platform: {
			require: pkg.require,
			replace: linksOf(pkg.raw.replace),
			provide: linksOf(pkg.raw.provide)
		}
	}));
	const platformConfig = config['platform-check'];
	const autoload = generateAutoload({
		root: {
			name: typeof effective.name === 'string' ? effective.name : '__root__',
			requires: keysOf(effective.require),
			autoload: isObject(effective.autoload) ? (effective.autoload as AutoloadRules) : {},
			autoloadDev: isObject(effective['autoload-dev'])
				? (effective['autoload-dev'] as AutoloadRules)
				: undefined,
			platform: {
				require: linksOf(effective.require),
				replace: linksOf(effective.replace),
				provide: linksOf(effective.provide)
			}
		},
		firstFiles: bootstrap.map((file) => file.path),
		packages,
		devMode: dev,
		devPackageNames: lock.packagesDev.map((pkg) => pkg.name),
		optimize: config['optimize-autoloader'] === true,
		platformCheck:
			platformConfig === false ? false : platformConfig === 'php-only' ? 'php-only' : true,
		suffix:
			typeof config['autoloader-suffix'] === 'string'
				? config['autoloader-suffix']
				: lock.contentHash,
		tree,
		scanClasses: (source) => scanClasses(source, options.tokenize ?? tokenize)
	});
	const generated: string[] = [];
	for (const [rel, text] of autoload) {
		const path = `vendor/${rel}`;
		write(path, encoder.encode(text));
		generated.push(path);
	}
	if (byName.has('symfony/runtime')) {
		const template = await vfs.read(
			'vendor/symfony/runtime/Internal/autoload_runtime.template'
		);
		if (!template) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				'symfony/runtime has no autoload template',
				{
					stage: 'layout',
					remedy: 'use a symfony/runtime release that ships Internal/autoload_runtime.template'
				}
			);
		}
		const extra = isObject(effective.extra) ? effective.extra : {};
		write(
			'vendor/autoload_runtime.php',
			encoder.encode(autoloadRuntimeOf(decoder.decode(template), extra.runtime))
		);
		generated.push('vendor/autoload_runtime.php');
	}

	const root = {
		name: typeof effective.name === 'string' ? effective.name : '__root__',
		prettyVersion:
			typeof effective.version === 'string' ? effective.version : '1.0.0+no-version-set',
		version: normalizeVersion(
			typeof effective.version === 'string' ? effective.version : '1.0.0'
		),
		reference: null,
		type: typeof effective.type === 'string' ? effective.type : 'library',
		installPath: '../../'
	};
	const installed: InstalledPackage[] = lockedNow.map((pkg, i) => {
		const dir = packages[i]?.installPath ?? null;
		return {
			pkg,
			installPath: dir,
			installationSource: dir === null ? null : pkg.dist ? 'dist' : 'source'
		};
	});
	const files = generateInstalled({
		root,
		packages: installed,
		devPackageNames: lock.packagesDev.map((pkg) => pkg.name),
		devMode: dev,
		aliases: lock.aliases
	});
	for (const [rel, text] of [
		['composer/installed.json', files.json],
		['composer/installed.php', files.php]
	] as const) {
		write(`vendor/${rel}`, encoder.encode(text));
		generated.push(`vendor/${rel}`);
	}

	let manifest = await vfs.commit();
	const libraries =
		options.libraries === false
			? undefined
			: await prepareLibraries({
					host: options.host,
					entries: manifest.entries,
					read: async (path) => (await vfs.read(path)) ?? new Uint8Array(),
					libraries: librariesDir(effective),
					declared: options.libraries?.declared,
					offline: options.policy.offline,
					budget: options.meter.budget,
					allowRemote: options.allowRemote,
					signal: options.signal
				});
	if (libraries && libraries.entries.length > 0) {
		for (const entry of libraries.entries) {
			const bytes = await readBytes(options.host.blobs, entry.digest!);
			if (bytes) write(entry.path, bytes);
		}
		manifest = await vfs.commit();
	}
	return {
		manifest,
		libraries: libraries?.added ?? [],
		...(reused ? { record: reused.record } : {}),
		lock,
		composerJson,
		selected: install.selected,
		patches: install.patches,
		skipped: install.skipped,
		requiresExecution: install.requiresExecution,
		warnings: [
			...repairs.map((repair) => `composer.json: ${repair}`),
			...(merge?.warnings ?? []),
			...(libraries?.warnings ?? []).map(
				(w) => `libraries: ${w.library}: ${w.file ? `${w.file}: ` : ''}${w.reason}`
			)
		],
		generated: written.filter((path) => path !== 'composer.json' && path !== 'composer.lock'),
		merged: merge?.merged ?? []
	};
}

// where drupal-library packages install, so fetched libraries land in the same place
function librariesDir(composerJson: Json): string {
	const extra = isObject(composerJson.extra) ? composerJson.extra : {};
	const paths = isObject(extra['installer-paths']) ? extra['installer-paths'] : {};
	for (const [template, selectors] of Object.entries(paths)) {
		if ([selectors].flat().includes('type:drupal-library'))
			return template.replace(/\/\{\$name\}\/?$/, '');
	}
	const scaffold = isObject(extra['drupal-scaffold']) ? extra['drupal-scaffold'] : {};
	const locations = isObject(scaffold.locations) ? scaffold.locations : {};
	const webRoot = locations['web-root'];
	return typeof webRoot === 'string'
		? `${webRoot.replace(/^\.\/|\/$/g, '')}/libraries`.replace(/^\//, '')
		: 'libraries';
}

/**
 * Reads the files a merge-plugin section includes from the installed tree, merges them into the
 * root, and installs what the merged requirements add. Each pass asks `resolve` for a lock of the
 * merged composer.json, installs only the packages whose name and version are new, then reads the
 * tree again. Stops when every merged requirement is locked, after {@link MERGE_PASSES} resolves,
 * or when no resolver is set. Returns undefined without a merge-plugin section.
 */
async function applyMergePlugin(
	options: PrepareOptions,
	root: Json,
	lock: ParsedLock,
	install: InstallResult,
	dev: boolean
): Promise<MergeOutcome | undefined> {
	if (readMergePlugin(root) === undefined) return undefined;
	const notes: string[] = [];
	let current = lock;
	let tree = install;
	let changed = false;
	for (let pass = 0; ; pass++) {
		const merged = mergeIncludes(
			root,
			await jsonTexts(new Vfs(tree.manifest, options.host.blobs))
		);
		const missing = missingPackages(merged.composerJson, current, dev);
		if (missing.length === 0) {
			return finish(root, merged, current, tree, changed, notes);
		}
		if (options.resolve === undefined || options.policy.lock === 'frozen') {
			notes.push(
				`merge-plugin: ${merged.merged.join(', ')} requires ${missing.join(', ')}; no resolver is set to lock them`
			);
			return finish(root, merged, current, tree, changed, notes);
		}
		if (pass === MERGE_PASSES) {
			notes.push(
				`merge-plugin: requirements did not settle after ${MERGE_PASSES} passes: ${missing.join(', ')}`
			);
			return finish(root, merged, current, tree, changed, notes);
		}
		const next = await options.resolve({ composerJson: merged.composerJson });
		const installed = new Map(packagesOf(current, dev).map((pkg) => [pkg.name, pkg.version]));
		const fresh = (pkg: LockedPackage) => installed.get(pkg.name) !== pkg.version;
		for (const pkg of packagesOf(next, dev)) {
			const was = installed.get(pkg.name);
			if (was !== undefined && was !== pkg.version) {
				notes.push(
					`merge-plugin: ${pkg.name} changed from ${was} to ${pkg.version}; its old files stay`
				);
			}
		}
		const listed = new Set(packagesOf(next, dev).map((pkg) => pkg.name));
		for (const name of installed.keys()) {
			if (!listed.has(name))
				notes.push(`merge-plugin: ${name} is no longer locked; its files stay`);
		}
		current = next;
		changed = true;
		const subset: ParsedLock = {
			...next,
			packages: next.packages.filter(fresh),
			packagesDev: next.packagesDev.filter(fresh)
		};
		if (packagesOf(subset, dev).length === 0) {
			notes.push(`merge-plugin: the resolver locked nothing new for ${missing.join(', ')}`);
			return finish(root, merged, current, tree, changed, notes);
		}
		const more = await installLock({
			lock: subset,
			composerJson: merged.composerJson,
			host: options.host,
			meter: options.meter,
			policy: options.policy,
			patches: resolveComposerPatches({
				composerJson: merged.composerJson,
				lock: subset,
				policy: options.policy,
				files: options.patchFiles,
				patchesLock: options.patchesLock
			}),
			dev,
			allowRemote: options.allowRemote,
			base: tree.manifest,
			known: tree.known,
			pathSources: options.pathSources,
			patchSources: options.patchSources,
			signal: options.signal,
			onEvent: options.onEvent
		});
		tree = {
			...tree,
			manifest: more.manifest,
			selected: [...tree.selected, ...more.selected],
			skipped: [...tree.skipped, ...more.skipped],
			requiresExecution: [...tree.requiresExecution, ...more.requiresExecution],
			patches: [...tree.patches, ...more.patches],
			known: new Map([...tree.known, ...more.known])
		};
	}
}

function finish(
	root: Json,
	merged: { composerJson: Json; merged: string[]; warnings: string[] },
	lock: ParsedLock,
	install: InstallResult,
	changed: boolean,
	notes: string[]
): MergeOutcome {
	return {
		install,
		lock: changed ? { ...lock, contentHash: contentHash(root) } : lock,
		effective: merged.composerJson,
		merged: merged.merged,
		warnings: [...merged.warnings, ...notes],
		changed
	};
}

/** Every requirement the root or merged composer.json names that the lock does not hold or provide. */
function missingPackages(root: Json, lock: ParsedLock, dev: boolean): string[] {
	const provided = new Set<string>();
	for (const pkg of packagesOf(lock, dev)) {
		provided.add(pkg.name);
		for (const key of ['provide', 'replace'])
			keysOf(pkg.raw[key]).forEach((n) => provided.add(n));
	}
	const wanted = [...keysOf(root.require), ...(dev ? keysOf(root['require-dev']) : [])];
	return wanted.filter((name) => !isPlatformName(name) && !provided.has(name));
}

function packagesOf(lock: ParsedLock, dev: boolean): LockedPackage[] {
	return dev ? [...lock.packages, ...lock.packagesDev] : lock.packages;
}

/** The text of every .json file in the tree, by path. */
async function jsonTexts(vfs: Vfs): Promise<Map<string, string>> {
	const texts = new Map<string, string>();
	for (const path of vfs.list('')) {
		if (!path.endsWith('.json')) continue;
		const text = await vfs.readText(path);
		if (text !== null) texts.set(path, text);
	}
	return texts;
}

/** The composer.lock text for a lock. Each package is written from the record it was read from. */
function lockFileText(lock: ParsedLock): string {
	const text = {
		'content-hash': lock.contentHash,
		...(lock.pluginApiVersion === undefined
			? {}
			: { 'plugin-api-version': lock.pluginApiVersion }),
		packages: lock.packages.map((pkg) => pkg.raw),
		'packages-dev': lock.packagesDev.map((pkg) => pkg.raw),
		aliases: lock.aliases.map((alias) => ({
			package: alias.package,
			version: alias.version,
			alias: alias.alias,
			alias_normalized: alias.aliasNormalized
		})),
		'minimum-stability': lock.minimumStability,
		'stability-flags': lock.stabilityFlags,
		'prefer-stable': lock.preferStable,
		platform: lock.platform,
		'platform-dev': lock.platformDev
	};
	return `${JSON.stringify(text, null, 4)}\n`;
}

function packageDir(
	pkg: LockedPackage,
	selected: Map<string, SelectedPackage>,
	root: Json
): string | null {
	const found = selected.get(pkg.name);
	if (found) return found.installPath;
	// a metapackage can carry a dist and still has no files
	return pkg.dist && pkg.type !== 'metapackage' ? installPath(pkg, root as RootManifest) : null;
}

const linksOf = (value: unknown): Record<string, string> | undefined =>
	isObject(value)
		? Object.fromEntries(
				Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string')
			)
		: undefined;
