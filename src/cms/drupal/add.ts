/**
 * Adds Composer packages to a Drupal site that already has a lock. The solve keeps every locked
 * version it can, and only the packages that are new or changed are fetched and laid out.
 * @module
 */
import type { BakeInput } from '../../bake/types';
import { installLock, type InstallOptions, type SelectedPackage } from '../../composer/install';
import { parseLock, type LockedPackage, type ParsedLock } from '../../composer/lock';
import { writeLock } from '../../composer/lock-write';
import { resolveComposerPatches } from '../../composer/patches';
import { repositoriesFromComposerJson } from '../../composer/registry';
import { COMPOSER_PLUGIN_API } from '../../composer/resolver';
import { isPlatformName, solve, type Relaxation, type SolveResult } from '../../composer/solver';
import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import { createEventSink, nextTurn } from '../../core/events';
import type { BuildEvent, Host, Policy, TreeEntry, TreeManifest } from '../../core/types';
import { publicHttpsRemote } from '../../git/transport/http';
import { buildManifest } from '../../storage/manifest';
import type { AnachronPackage } from './anachron-asset';
import { anachronNeed, coreDeclaredIn, type AnachronNeed } from './anachron-need';
import { deliveryPackages, type DeliveryPackage } from './delivery';
import { stockLock } from './project/stock';

// drupal/core and its drupal/core-* companions: the site's installed core, never moved by an add
const CORE = /^drupal\/core(?:-|$)/;

// the extensions the stock build's packages require; a stock Drupal runtime provides them
const STOCK_EXTENSIONS = [
	...new Set(
		[...stockLock().packages, ...stockLock().packagesDev].flatMap((pkg) =>
			Object.keys(pkg.require).filter((name) => name.startsWith('ext-'))
		)
	)
];

// composer 2.9's platform packages, as engine/composer.ts reports them
const COMPOSER_RUNTIME_API = '2.2.2';

/**
 * The platform a solve targets. A stock runtime's extensions are taken at the caller's php version,
 * and anything the caller passes overrides these defaults.
 */
function platformOf(given: Record<string, string>): Record<string, string> {
	const php = given.php;
	return {
		composer: COMPOSER_PLUGIN_API,
		'composer-plugin-api': COMPOSER_PLUGIN_API,
		'composer-runtime-api': COMPOSER_RUNTIME_API,
		...(php === undefined
			? {}
			: Object.fromEntries(STOCK_EXTENSIONS.map((name) => [name, php]))),
		...given
	};
}

/** Input to {@link addPackages}. */
export interface AddOptions {
	/** The site's root composer.json, as text or parsed. */
	composerJson: string | Record<string, unknown>;
	/** The site's composer.lock, as text or parsed. */
	lock: string | Record<string, unknown>;
	/** Package name to constraint, written into the root `require`. */
	add: Record<string, string>;
	/**
	 * Platform pseudo-packages the site runs on. `php` is the one a caller must pass; the composer
	 * platform packages and the stock extensions default from it, and what is passed here wins.
	 */
	platform: Record<string, string>;
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials' | 'unpacker'>;
	meter: BudgetMeter;
	/** Web root relative to the project. Default `web`. */
	webroot?: string;
	/** Installs packages-dev as well. Default false, as `prepareProject` does. */
	dev?: boolean;
	/** The site's core tree. Without it, a function core declares is not known to core. */
	core?: BakeInput;
	/** The anachron package the site loads. Without it, calls to its functions are not read. */
	anachron?: AnachronPackage;
	allowRemote?: InstallOptions['allowRemote'];
	onEvent?: (event: BuildEvent) => void;
	signal?: AbortSignal;
}

/** A package that was not delivered, and why. */
export interface NotDelivered {
	name: string;
	reason: string;
}

/** What {@link addPackages} returns. Failures come back here with a reason; nothing is thrown for them. */
export interface AddResult {
	/** True when every named package was delivered. */
	ok: boolean;
	/** Set when the solve failed. Nothing is delivered then, and `composerJson` and `lock` are absent. */
	error?: string;
	/** The new root composer.json text. */
	composerJson?: string;
	/** The new composer.lock text. */
	lock?: string;
	/** New packages delivered. */
	added: string[];
	/** Packages delivered at a new version, with the version the site runs now. */
	updated: { name: string; from: string; to: string }[];
	/** Locked packages the new lock no longer holds. Their files stay on the site. */
	removed: string[];
	/** The delivered packages, new and changed, in the order a site takes them. */
	packages: DeliveryPackage[];
	notDelivered: NotDelivered[];
	/** Every relaxation the solver applied, with its reason. */
	relaxations: Relaxation[];
	/** Absent when no anachron package was given. */
	anachron?: AnachronNeed;
	/** What the answer did not read. A `needed: false` answer covers only what was read. */
	notChecked: string[];
}

const strings = (value: unknown): Record<string, string> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)
		? Object.fromEntries(
				Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string')
			)
		: {};

const packagesOf = (lock: ParsedLock, dev: boolean): LockedPackage[] =>
	dev ? [...lock.packages, ...lock.packagesDev] : lock.packages;

const versionsOf = (lock: ParsedLock): Map<string, string> =>
	new Map([...lock.packages, ...lock.packagesDev].map((pkg) => [pkg.name, pkg.version]));

/**
 * Solves `add` into a site's lock, keeping every locked version and core pinned, then lays out only
 * the new and changed packages, each through its own fetch so one failure delivers nothing else.
 * A constraint the locked packages cannot meet is widened by the solver's relaxations, and each
 * one is returned with its reason.
 */
export async function addPackages(options: AddOptions): Promise<AddResult> {
	const root = (
		typeof options.composerJson === 'string'
			? JSON.parse(options.composerJson)
			: options.composerJson
	) as Record<string, unknown>;
	const old = parseLock(options.lock);
	const dev = options.dev === true;
	const sink = createEventSink(options.onEvent);
	const policy: Policy = {
		lock: 'prefer',
		objective: 'latency',
		compression: { mode: 'none' },
		trustScope: 'add',
		budget: options.meter.budget
	};
	const names = Object.keys(options.add);
	const before = versionsOf(old);
	const core = before.get('drupal/core') ?? 'unknown';
	const notDelivered: NotDelivered[] = [];
	for (const name of names.filter((n) => CORE.test(n))) {
		notDelivered.push({
			name,
			reason: `drupal/core stays at ${core}; core is not added this way`
		});
	}
	const movable = names.filter((n) => !CORE.test(n) && !isPlatformName(n));

	const adds = Object.fromEntries(Object.entries(options.add).filter(([n]) => !CORE.test(n)));
	const requireMap = { ...strings(root.require), ...adds };
	sink.emit({
		task: 'add',
		stage: 'resolve',
		severity: 'info',
		message: `solving ${names.join(', ')} with ${old.packages.length} locked packages kept`
	});
	await nextTurn();
	let solved: SolveResult;
	try {
		solved = await solve({
			require: requireMap,
			requireDev: strings(root['require-dev']),
			dev: true,
			repositories: repositoriesFromComposerJson({ ...root, require: requireMap } as never, {
				host: options.host,
				meter: options.meter,
				allowRemote: publicHttpsRemote,
				paths: []
			}).map((entry) => entry.repository),
			platform: platformOf(options.platform),
			meter: options.meter,
			...(typeof root['minimum-stability'] === 'string'
				? { minimumStability: root['minimum-stability'] }
				: {}),
			...(typeof root['prefer-stable'] === 'boolean'
				? { preferStable: root['prefer-stable'] }
				: {}),
			locked: old,
			update: movable,
			...(options.signal ? { signal: options.signal } : {})
		});
	} catch (error) {
		if (!(error instanceof BuildsmithError)) throw error;
		sink.emit({ task: 'add', stage: 'resolve', severity: 'error', message: error.message });
		sink.flush();
		return {
			ok: false,
			error: error.message,
			added: [],
			updated: [],
			removed: [],
			packages: [],
			notDelivered: [
				...notDelivered,
				...movable.map((name) => ({ name, reason: error.message }))
			],
			relaxations: [],
			notChecked: ['no package was read: the solve failed']
		};
	}

	// a name no repository offers is dropped by the solver; it is not written into the root either
	const dropped = new Set(solved.missingPackages);
	for (const name of names) {
		if (dropped.has(name))
			notDelivered.push({ name, reason: 'no repository offers this package' });
	}
	const finalRoot = {
		...root,
		require: Object.fromEntries(Object.entries(requireMap).filter(([n]) => !dropped.has(n)))
	};
	const lockText = writeLock(solved, finalRoot, { pluginApiVersion: COMPOSER_PLUGIN_API });
	const next = parseLock(lockText);
	const after = versionsOf(next);

	const movedCore = [...after].find(
		([name, version]) => CORE.test(name) && before.get(name) !== version
	);
	if (movedCore) {
		return {
			ok: false,
			error: `the solve would move ${movedCore[0]} from ${before.get(movedCore[0])} to ${movedCore[1]}`,
			added: [],
			updated: [],
			removed: [],
			packages: [],
			notDelivered: [
				...notDelivered,
				...movable.map((name) => ({ name, reason: 'the solve would move drupal/core' }))
			],
			relaxations: solved.relaxations,
			notChecked: ['no package was read: the solve moved core']
		};
	}
	const removed = [...before.keys()].filter((name) => !after.has(name));
	const changed = packagesOf(next, dev).filter((pkg) => before.get(pkg.name) !== pkg.version);
	sink.emit({
		task: 'add',
		stage: 'resolve',
		severity: 'info',
		message: `${changed.length} package${changed.length === 1 ? '' : 's'} new or changed`
	});

	const patches = resolveComposerPatches({ composerJson: finalRoot, lock: next, policy });
	const parts: { name: string; manifest: TreeManifest; selected: SelectedPackage }[] = [];
	for (const pkg of changed) {
		if (CORE.test(pkg.name)) continue;
		sink.emit({
			task: 'add',
			stage: 'fetch',
			severity: 'info',
			message: `fetching ${pkg.name} ${pkg.version}`
		});
		try {
			const result = await installLock({
				lock: next,
				composerJson: finalRoot,
				host: options.host,
				meter: options.meter,
				policy,
				patches,
				dev,
				allowRemote: options.allowRemote,
				only: new Set([pkg.name]),
				signal: options.signal,
				onEvent: ({ seq: _seq, ...event }) => sink.emit(event)
			});
			const selected = result.selected.find((s) => s.name === pkg.name);
			if (!selected) {
				const skip = result.skipped.find((s) => s.name === pkg.name);
				notDelivered.push({
					name: pkg.name,
					reason: skip?.reason ?? 'no files to deliver'
				});
				continue;
			}
			parts.push({ name: pkg.name, manifest: result.manifest, selected });
		} catch (error) {
			if (!(error instanceof BuildsmithError)) throw error;
			notDelivered.push({ name: pkg.name, reason: `${error.code}: ${error.message}` });
		}
	}

	// each package's files come from its own tree, so one manifest holds only what was delivered
	const entries: TreeEntry[] = parts.flatMap(({ manifest, selected }) =>
		manifest.entries.filter((e) => e.path.startsWith(`${selected.installPath}/`))
	);
	const manifest = await buildManifest(entries);
	await nextTurn();
	sink.emit({
		task: 'add',
		stage: 'layout',
		severity: 'info',
		message: `laying out ${parts.length} package${parts.length === 1 ? '' : 's'}`
	});
	const { packages } = await deliveryPackages(
		{ manifest, lock: next, selected: parts.map((p) => p.selected) },
		options.host.blobs,
		{ webroot: options.webroot }
	);
	const delivered = new Set(packages.map((p) => p.name));
	const added: string[] = [];
	const updated: AddResult['updated'] = [];
	for (const pkg of changed) {
		if (CORE.test(pkg.name) || !delivered.has(pkg.name)) continue;
		const from = before.get(pkg.name);
		if (from === undefined) added.push(pkg.name);
		else updated.push({ name: pkg.name, from, to: pkg.version });
	}

	const notChecked: string[] = [];
	let anachron: AnachronNeed | undefined;
	if (options.anachron) {
		const declared = options.core ? await coreDeclaredIn(options.core) : undefined;
		if (!declared) {
			notChecked.push(
				'core functions: no core tree was given, so a function anachron defines counts as a polyfill'
			);
		}
		anachron = await anachronNeed(
			{ tree: manifest, blobs: options.host.blobs },
			options.anachron,
			{
				coreVersion: after.get('drupal/core'),
				...(declared ? { coreDeclared: declared } : {})
			}
		);
	} else {
		notChecked.push('anachron: no package was given, so calls to its functions were not read');
	}
	sink.flush();

	return {
		ok: notDelivered.length === 0,
		composerJson: `${JSON.stringify(finalRoot, null, 4)}\n`,
		lock: lockText,
		added,
		updated,
		removed,
		packages,
		notDelivered,
		relaxations: solved.relaxations,
		...(anachron ? { anachron } : {}),
		notChecked
	};
}
