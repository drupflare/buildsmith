import { createHash, randomBytes } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defaultLimits } from '../../archive/limits';
import { bakeDriver, CMS_MODULES, driverIdentity, serialiseDriverDigest } from '../../bake/driver';
import type { BakedFile, BakeInput } from '../../bake/types';
import {
	anachronLoadPhp,
	anachronMount,
	readAnachronPackage
} from '../../cms/drupal/anachron-asset';
import { anachronNeed } from '../../cms/drupal/anachron-need';
import type { DrupalDatabase } from '../../cms/drupal/install';
import { drupalCoreVersionOf } from '../../cms/drupal/source';
import {
	download,
	unpack,
	type ExtensionPackage,
	type ExtensionSource
} from '../../cms/joomla/extension';
import { joomlaRelease, type JoomlaMajor } from '../../cms/joomla/releases';
import { joomlaReleaseAt, joomlaVersionsOf } from '../../cms/joomla/source';
import { isProject, layoutModule, layoutOf } from '../../cms/wordpress/layout';
import { verifyDigest } from '../../cms/wordpress/packages';
import { wordpressCoreOf } from '../../cms/wordpress/source';
import { guardedFetch } from '../../composer/http';
import { installLock } from '../../composer/install';
import { parseLock } from '../../composer/lock';
import { BudgetMeter, defaultBudget } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { Host, Policy, Runner, TreeEntry, TreeManifest } from '../../core/types';
import { FRAMEWORKS, type Framework } from '../../frameworks/index';
import { publicHttpsRemote } from '../../git/transport/http';
import type { PhpInterpreter } from '../../php/runner';
import { putBytes, readBytes } from '../../storage/cas';
import { buildManifest } from '../../storage/manifest';
import { bakeAppStatic, writeAppStaticBlock } from './app-static';
import { checkoutSource, type SourceInput } from './resolve-source';
import { type RuntimeWriteReport } from './runtime-dir';
import { createNodeHost } from './store';
import { readTree, writeTree } from './tree-dir';

export type Cms = Framework;

/** The sibling checkouts the driver is packed from; each defaults to a directory beside the worker. */
export interface DriverDirs {
	drupflare?: string;
	rom?: string;
	streamHttp?: string;
}

/**
 * Whether a Drupal site loads anachron: `auto` follows the static check, `on` and `off` force it for
 * a measurement.
 */
export type AnachronMode = 'auto' | 'on' | 'off';

const ANACHRON_MODES: readonly AnachronMode[] = ['auto', 'on', 'off'];

/** What a Drupal bake did about anachron: the mode asked, whether the site loads it, and why. */
export interface AnachronRow {
	mode: AnachronMode;
	loaded: boolean;
	legacyFields: boolean;
	reasons: string[];
}

export interface BakeRuntimeOptions {
	cms: Cms;
	/** The Drupal install profile the site is installed with. Default `standard`. */
	profile?: string;
	/** Drupal modules enabled after the shipping list. Each must be in the tree. */
	modules?: string[];
	/** Store, driver fetches and the default row path. Default: `bake-cache` beside the worker. */
	cache?: string;
	/** The CMS tree. Default: the worker's `drupal-src`, else the tree its lock names. */
	src?: string;
	drivers?: DriverDirs;
	/** Whether a Drupal site loads anachron. Default `auto`. */
	anachron?: AnachronMode;
	/** Shipping modules a Drupal install leaves out, such as `media` for the minimal profile. */
	skipModules?: string[];
	/** Joomla packages installed on the site before its database is baked, in order. */
	extensions?: ExtensionSource[];
	log?: (line: string) => void;
}

export interface PackPin {
	digest: string;
	length: number;
}

export interface StageRow {
	stage: string;
	wallMs: number;
	rssMb: number;
	/** high-water mark of the process so far, not this stage alone */
	peakRssMb: number;
}

export interface BakeRuntimeResult {
	cms: Cms;
	worker: string;
	cache: string;
	/** The sibling directories the driver was read from, after any fetch. */
	drivers: Required<DriverDirs>;
	totalMs: number;
	machine: { cpuModel: string; logicalCpus: number; memoryGb: number };
	stages: StageRow[];
	operations: Record<string, { calls: number; wallMs: number }>;
	files: number;
	bytes: number;
	groups: Record<string, number>;
	pins: { drupal?: PackPin; wordpress?: PackPin };
	written: string[];
	removed: string[];
	kept: string[];
	drifted: string[];
	siteFiles?: number;
	siteBytes?: number;
	sql?: { statements: number; transactions: number; rolledBack: number };
	anachron?: AnachronRow;
}

const CMSES: readonly Cms[] = FRAMEWORKS;
const DRIVER_KEYS = ['drupflare', 'rom', 'streamHttp'] as const;
type DriverKey = (typeof DRIVER_KEYS)[number];
/** The composer package each driver key is fetched as, and the checkout directory beside the worker. */
const DRIVER_PACKAGE: Record<DriverKey, { name: string; sibling: string }> = {
	drupflare: { name: 'drupflare/drupflare', sibling: 'drupflare' },
	rom: { name: 'drupflare/rom', sibling: 'rom' },
	streamHttp: { name: 'drupflare/stream-http', sibling: 'stream-http' }
};

/** The sha256 and byte length a pack is pinned by. */
export function packPin(bytes: Uint8Array): PackPin {
	return { digest: createHash('sha256').update(bytes).digest('hex'), length: bytes.byteLength };
}

/**
 * The generated core-pack module with the given pins written in. Each pin must find its constants,
 * so a module that changed shape fails here instead of shipping a stale pin.
 */
export function withPackPins(
	source: string,
	pins: { drupal?: PackPin; wordpress?: PackPin }
): string {
	let next = source;
	const set = (pattern: RegExp, value: string) => {
		if (!pattern.test(next)) throw new Error(`core-pack module has no ${pattern.source}`);
		next = next.replace(pattern, value);
	};
	if (pins.drupal) {
		// a checkout nobody has baked holds an empty digest
		set(/CORE_PACK_DIGEST = '(?:[0-9a-f]{64})?'/, `CORE_PACK_DIGEST = '${pins.drupal.digest}'`);
		set(/CORE_PACK_LENGTH = \d+/, `CORE_PACK_LENGTH = ${pins.drupal.length}`);
	}
	if (pins.wordpress) {
		set(
			/WORDPRESS_PACK_DIGEST = '(?:[0-9a-f]{64})?'/,
			`WORDPRESS_PACK_DIGEST = '${pins.wordpress.digest}'`
		);
		set(/WORDPRESS_PACK_LENGTH = \d+/, `WORDPRESS_PACK_LENGTH = ${pins.wordpress.length}`);
	}
	return next;
}

/**
 * The container-digest module with the digest the packed container was baked with. Only the value
 * changes; a module without the constant fails rather than gaining one.
 */
export function withContainerDigest(source: string, digest: string): string {
	const pattern = /PACKED_CONTAINER_DIGEST: string = '[0-9a-f]*'/;
	if (!pattern.test(source))
		throw new Error('container-digest module has no PACKED_CONTAINER_DIGEST');
	return source.replace(pattern, `PACKED_CONTAINER_DIGEST: string = '${digest}'`);
}

/**
 * A source tree without the settings a developer's checkout holds: their `$databases` block makes a
 * fresh install refuse.
 *
 * @internal
 */
export function withoutSiteSettings<T extends { path: string }>(entries: readonly T[]): T[] {
	return entries.filter((entry) => !/(^|\/)sites\/default\/settings\.php$/.test(entry.path));
}

/** The files a bake of this CMS may write under the checkout, as writeRuntime's owned paths. */
export const OWNED: Record<Cms, { path: string; dir?: boolean }[]> = {
	drupal: [
		{ path: 'assets/driver.json' },
		{ path: 'assets/anachron.json' },
		{ path: 'assets/core', dir: true },
		{ path: 'assets/modules', dir: true },
		{ path: 'assets/themes', dir: true },
		{ path: 'assets/agg', dir: true },
		{ path: 'assets/drupal-pf/core.pf.json' },
		{ path: 'assets/drupal-pf/core.pf.bin' },
		{ path: 'assets/drupal-sql', dir: true },
		{ path: 'assets/drupal/site.sqlite' },
		{ path: 'assets/drupal/twig-bake.json' }
	],
	wordpress: [
		{ path: 'assets/wordpress', dir: true },
		{ path: 'assets/wordpress-site', dir: true }
	],
	joomla: [
		{ path: 'assets/joomla', dir: true },
		{ path: 'assets/joomla-site', dir: true }
	],
	laravel: [{ path: 'assets/laravel', dir: true }],
	symfony: [{ path: 'assets/symfony', dir: true }],
	phpbb: [
		{ path: 'assets/phpbb', dir: true },
		{ path: 'assets/phpbb-site', dir: true }
	]
};

const MEMORY = 1024 * 1024 * 1024;
const RUN_MS = 60 * 60_000;
const DRUPAL_DRIVER = 'Drupal\\cfw_do_sqlite\\Driver\\Database\\cfw_do_sqlite';
const DRUPAL_SETTINGS = String.raw`$class_loader->addPsr4('Drupal\\sqlite\\Driver\\Database\\sqlite\\', $app_root . '/core/modules/sqlite/src/Driver/Database/sqlite/');
require_once $app_root . '/modules/custom/cfw_do_sqlite/src/pdo-shim.php';`;
const JOOMLA_PREFIX = 'jos_';
const WORDPRESS_AUTOLOAD = String.raw`<?php
spl_autoload_register(function ($class) {
	$prefix = 'Drupal\\drupflare\\';
	if (strncmp($class, $prefix, strlen($prefix)) !== 0) return;
	$file = '/project/drupflare-src/' . str_replace('\\', '/', substr($class, strlen($prefix))) . '.php';
	if (is_file($file)) require $file;
});`;

/** Stage wall times, the process memory at each, and the PHP operations the runner served. */
class Timer {
	readonly stages: StageRow[] = [];
	readonly operations = new Map<string, { calls: number; wallMs: number }>();

	record(stage: string, wallMs: number) {
		this.stages.push({
			stage,
			wallMs,
			rssMb: process.memoryUsage().rss / 2 ** 20,
			peakRssMb: process.resourceUsage().maxRSS / 1024
		});
	}

	async timed<T>(stage: string, work: () => Promise<T>): Promise<T> {
		const started = performance.now();
		try {
			return await work();
		} finally {
			this.record(stage, performance.now() - started);
		}
	}

	runner(native: Runner): Runner {
		return {
			capabilities: native.capabilities,
			run: async (...args: Parameters<Runner['run']>) => {
				const started = performance.now();
				try {
					return await native.run(...args);
				} finally {
					const name = args[0].operation;
					const row = this.operations.get(name) ?? { calls: 0, wallMs: 0 };
					row.calls++;
					row.wallMs += performance.now() - started;
					this.operations.set(name, row);
				}
			}
		};
	}
}

interface BakeArgs {
	cms: Cms;
	profile: string;
	modules: string[];
	worker: string;
	src: string;
	drivers: Required<DriverDirs>;
	cache: string;
	anachron: AnachronMode;
	skipModules: string[];
	extensions: ExtensionSource[];
}

interface Outcome {
	files: BakedFile[];
	report: RuntimeWriteReport;
	pins: { drupal?: PackPin; wordpress?: PackPin };
	/** the driver digest the packed container was baked with, when the CMS has one */
	containerDigest?: string;
	extra: {
		siteFiles?: number;
		siteBytes?: number;
		sql?: BakeRuntimeResult['sql'];
		snapshot?: 'hit' | 'miss';
		anachron?: AnachronRow;
	};
}

/** The pins a bake's packs produced, written into the checkout's generated core-pack module. */
function pinsOf(files: readonly BakedFile[]): { drupal?: PackPin; wordpress?: PackPin } {
	const pinned = (path: string) => {
		const file = files.find((entry) => entry.path === path);
		return file ? packPin(file.bytes) : undefined;
	};
	return {
		drupal: pinned('assets/drupal-pf/core.pf.bin'),
		wordpress: pinned('assets/wordpress/pf/core.pf.bin')
	};
}

/** The policy a driver fetch runs under: a replayed lock, no compression, its own trust scope. */
function fetchPolicy(): Policy {
	return {
		lock: 'prefer',
		objective: 'latency',
		compression: { mode: 'none' },
		trustScope: 'bakepkg',
		budget: defaultBudget('latency')
	};
}

/**
 * The three driver directories: an explicit one, else the checkout beside the worker, else the tip
 * of the repository's master, as the worker's own build takes them.
 *
 * @param checkout - @internal a spec swaps the git fetch
 */
export async function resolveDrivers(
	worker: string,
	host: Host,
	cache: string,
	given: DriverDirs,
	log: (line: string) => void,
	checkout: typeof checkoutSource = checkoutSource
): Promise<Required<DriverDirs>> {
	const resolved = {} as Required<DriverDirs>;
	for (const key of DRIVER_KEYS) {
		const explicit = given[key];
		if (explicit !== undefined) {
			if (!existsSync(explicit))
				throw new BuildsmithError('Unsatisfiable', `${explicit} does not exist`, {
					stage: 'inspect',
					remedy: `pass an existing ${DRIVER_PACKAGE[key].name} checkout`
				});
			resolved[key] = resolve(explicit);
			continue;
		}
		const beside = join(dirname(worker), DRIVER_PACKAGE[key].sibling);
		if (existsSync(beside)) {
			resolved[key] = beside;
			continue;
		}
		const { sibling } = DRIVER_PACKAGE[key];
		const master = await checkout(`drupflare/${sibling}#master`, {
			cache,
			host,
			input: sibling as SourceInput,
			log
		});
		log(`${sibling}: master ${master.commit ?? ''}`);
		resolved[key] = master.dir;
	}
	return resolved;
}

/** Packs the driver map and pins its digest in the checkout, as the worker's generator does. */
async function writeDriver(args: BakeArgs, host: Host): Promise<void> {
	// an app framework has no driver; a digest file here would land in the worker's own src/<cms>/
	if (CMS_MODULES[args.cms].length === 0) return;
	const input = async (dir: string) => ({ tree: await readTree(dir, host), blobs: host.blobs });
	const [map] = await bakeDriver(
		{
			drupflare: await input(args.drivers.drupflare),
			rom: await input(args.drivers.rom),
			streamHttp: await input(args.drivers.streamHttp)
		},
		{ cms: args.cms }
	);
	const [assets, source] =
		args.cms === 'drupal' ? ['assets', 'src/ops'] : [`assets/${args.cms}`, `src/${args.cms}`];
	mkdirSync(join(args.worker, assets), { recursive: true });
	writeFileSync(join(args.worker, assets, 'driver.json'), map!.bytes);
	writeFileSync(
		join(args.worker, source, 'driver-digest.ts'),
		serialiseDriverDigest(driverIdentity(map!.bytes), args.cms)
	);
}

function resolveArgs(worker: string, options: BakeRuntimeOptions): Omit<BakeArgs, 'src'> {
	if (!CMSES.includes(options.cms))
		throw new BuildsmithError('UnsupportedFeature', `no bake for ${String(options.cms)}`, {
			stage: 'inspect'
		});
	const root = resolve(worker);
	const anachron = options.anachron ?? 'auto';
	if (!ANACHRON_MODES.includes(anachron))
		throw new BuildsmithError('UnsupportedFeature', `no anachron mode ${String(anachron)}`, {
			stage: 'inspect'
		});
	const skipModules = options.skipModules ?? [];
	const extensions = options.extensions ?? [];
	if (skipModules.length > 0 && options.cms !== 'drupal')
		throw new BuildsmithError(
			'UnsupportedFeature',
			`skipModules is for drupal, not ${options.cms}`,
			{
				stage: 'inspect'
			}
		);
	if (extensions.length > 0 && options.cms !== 'joomla')
		throw new BuildsmithError(
			'UnsupportedFeature',
			`extensions are for joomla, not ${options.cms}`,
			{
				stage: 'inspect'
			}
		);
	return {
		cms: options.cms,
		profile: options.profile ?? 'standard',
		modules: options.modules ?? [],
		worker: root,
		drivers: { drupflare: '', rom: '', streamHttp: '' },
		cache: resolve(options.cache ?? join(dirname(root), 'bake-cache')),
		anachron,
		skipModules,
		extensions
	};
}

const TREE_LIMITS = {
	...defaultLimits(defaultBudget()),
	entries: 50_000,
	entryBytes: 64 * 1024 * 1024,
	expandedBytes: 512 * 1024 * 1024
};

/** The tree of the given files, stored in the host and described by a manifest. */
async function treeOf(
	host: Host,
	files: { path: string; bytes: Uint8Array; executable?: boolean }[]
): Promise<TreeManifest> {
	const entries: TreeEntry[] = [];
	for (const file of files)
		entries.push({
			path: file.path,
			mode: file.executable ? '100755' : '100644',
			size: file.bytes.byteLength,
			digest: await putBytes(host.blobs, file.bytes)
		});
	return buildManifest(entries);
}

/**
 * The Drupal project a bake reads: the release tarball of the core the lock pins, with the lock's
 * contributed drupal/* packages installed over it. The worker's own composer.json is not the site.
 */
async function drupalTree(
	host: Host,
	meter: BudgetMeter,
	composerText: string,
	lockText: string
): Promise<TreeManifest> {
	const lock = parseLock(JSON.parse(lockText));
	const url = `https://ftp.drupal.org/files/projects/drupal-${drupalCoreVersionOf(lock)}.tar.gz`;
	const doc = await guardedFetch(host, url, {
		meter,
		allowRemote: publicHttpsRemote,
		maxBytes: 256 * 1024 * 1024
	});
	if (doc === null)
		throw new BuildsmithError('Unsatisfiable', `${url} is not published`, {
			stage: 'resolve',
			remedy: 'pin a drupal/core release that ftp.drupal.org publishes'
		});
	const base = await treeOf(host, await unpack(doc.bytes, TREE_LIMITS));
	const only = new Set(
		lock.packages
			.map((pkg) => pkg.name)
			.filter((name) => name.startsWith('drupal/') && !name.startsWith('drupal/core'))
	);
	const installed = await installLock({
		lock,
		composerJson: JSON.parse(composerText),
		host,
		meter,
		policy: fetchPolicy(),
		base,
		only
	});
	const lockBytes = new TextEncoder().encode(lockText);
	return buildManifest([
		...installed.manifest.entries.filter((entry) => entry.path !== 'composer.lock'),
		{
			path: 'composer.lock',
			mode: '100644',
			size: lockBytes.byteLength,
			digest: await putBytes(host.blobs, lockBytes)
		}
	]);
}

/**
 * The anachron package a Drupal bake reads: a checkout beside the worker when it has one, else the
 * worker's installed copy. Only the checkout's `src/` and its two manifests are read, since its
 * `vendor/` is not part of the package.
 */
async function anachronSource(worker: string, host: Host): Promise<BakeInput> {
	const { readTree } = await import('./tree-dir');
	const sibling = join(dirname(worker), 'anachron');
	if (!existsSync(join(sibling, 'composer.json'))) {
		const installed = join(worker, 'node_modules/@drupflare/anachron');
		return { tree: await readTree(installed, host), blobs: host.blobs };
	}
	const source = await readTree(join(sibling, 'src'), host);
	const manifests = await treeOf(
		host,
		['package.json', 'composer.json'].map((name) => ({
			path: name,
			bytes: new Uint8Array(readFileSync(join(sibling, name)))
		}))
	);
	const entries = [
		...source.entries.map((entry) => ({ ...entry, path: `src/${entry.path}` })),
		...manifests.entries
	];
	return { tree: await buildManifest(entries), blobs: host.blobs };
}

/**
 * The CMS tree a bake reads, as a directory: the one named, else the worker's own drupal-src, else
 * the version the worker's composer.json and composer.lock name, fetched once into the cache.
 */
async function cmsSource(
	args: Omit<BakeArgs, 'src'>,
	given: string | undefined,
	host: Host,
	log: (line: string) => void
): Promise<string> {
	if (given !== undefined) {
		if (!existsSync(given))
			throw new BuildsmithError('Unsatisfiable', `${given} does not exist`, {
				stage: 'inspect',
				remedy: `pass an existing ${args.cms} source tree`
			});
		return resolve(given);
	}
	const beside = join(args.worker, 'drupal-src');
	if (args.cms === 'drupal' && existsSync(join(beside, 'composer.json'))) return beside;
	const lockPath = join(args.worker, 'composer.lock');
	if (!existsSync(lockPath))
		throw new BuildsmithError(
			'Unsatisfiable',
			`pass src for the ${args.cms} tree; ${args.worker} has no composer.lock to fetch it`,
			{ stage: 'inspect', remedy: 'pass --src, or bake a checkout that holds its lock' }
		);
	const composerText = readFileSync(join(args.worker, 'composer.json'), 'utf8');
	const lockText = readFileSync(lockPath, 'utf8');
	const meter = new BudgetMeter(defaultBudget('latency'));
	let identity: string;
	let manifest: TreeManifest;
	if (args.cms === 'drupal') {
		identity = composerText + lockText;
		manifest = await drupalTree(host, meter, composerText, lockText);
	} else if (args.cms === 'wordpress') {
		const core = wordpressCoreOf(parseLock(JSON.parse(lockText)));
		identity = core.tarball;
		const doc = await guardedFetch(host, core.tarball, {
			meter,
			allowRemote: publicHttpsRemote,
			maxBytes: 64 * 1024 * 1024
		});
		if (doc === null)
			throw new BuildsmithError('Unsatisfiable', `${core.tarball} is not published`, {
				stage: 'resolve',
				remedy: 'pin a WordPress release that publishes its tarball'
			});
		verifyDigest(doc.bytes, core.digest, core.tarball);
		manifest = await treeOf(host, await unpack(doc.bytes, TREE_LIMITS));
	} else {
		// the built-in release when the worker names none, as WordPress does with its core
		const named = Object.entries(joomlaVersionsOf(JSON.parse(composerText)));
		const [major, version] = named[0] ?? [];
		const release =
			major === undefined || version === undefined
				? joomlaRelease(6)
				: await joomlaReleaseAt(Number(major) as JoomlaMajor, version, { host, meter });
		identity = release.url;
		const bytes = await download(release.url, release.sha256, { host, meter });
		manifest = await treeOf(host, await unpack(bytes, TREE_LIMITS));
	}
	const key = createHash('sha256').update(identity).digest('hex').slice(0, 16);
	const dir = join(args.cache, 'cms', `${args.cms}-${key}`);
	if (!existsSync(dir)) {
		mkdirSync(join(args.cache, 'cms'), { recursive: true });
		const partial = `${dir}.partial`;
		await writeTree(manifest, partial, host, { overwrite: true });
		renameSync(partial, dir);
		log(`fetched the ${args.cms} tree the worker's lock names into ${dir}`);
	}
	return dir;
}

/**
 * A digest of the files at or under `paths`, named relative to `root`, so two checkouts holding the
 * same code agree. A path that does not exist adds nothing.
 */
export function codeDigest(root: string, paths: readonly string[], skip?: RegExp): string {
	const hash = createHash('sha256');
	const walk = (path: string) => {
		const at = join(root, path);
		if (skip?.test(path) || !existsSync(at)) return;
		if (statSync(at).isDirectory())
			for (const name of readdirSync(at).sort()) walk(`${path}/${name}`);
		else hash.update(`${path}\0`).update(readFileSync(at));
	};
	paths.forEach(walk);
	return hash.digest('hex');
}

/** every file that decides what the install does, on both sides; a miss is cheap, a stale hit is not */
const installCode = (worker: string) => [
	codeDigest(fileURLToPath(new URL('../../', import.meta.url).href), [
		'cms',
		'php',
		'hosts/node/sql.ts',
		'hosts/node/worker.ts',
		'hosts/node/interp'
	]),
	// the bake writes the two skipped paths itself
	codeDigest(
		worker,
		[
			'src',
			'bun.lock',
			'node_modules/@drupflare/durabledb/src',
			'node_modules/@drupflare/cartridge/src'
		],
		/^src\/ops\/(generated|container-digest\.ts)/
	)
];

/**
 * Runs `write` while holding `<path>.lock`, which any process on the machine respects.
 * @internal
 */
export async function locked(path: string, write: () => void, waitMs = 30_000): Promise<void> {
	const lock = `${path}.lock`;
	for (const end = Date.now() + waitMs; ; await sleep(20)) {
		try {
			mkdirSync(lock);
			break;
		} catch (cause) {
			if ((cause as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() > end) {
				throw new Error(`could not take ${lock}; remove it if no bake is running`, {
					cause
				});
			}
		}
	}
	try {
		write();
	} finally {
		rmdirSync(lock);
	}
}

// these directories decide how a site is installed, so a change to them makes a cached one stale
function ownCode(): string {
	const hash = createHash('sha256');
	for (const dir of ['bake', 'cms', 'php']) {
		const root = join(import.meta.dirname, '../..', dir);
		for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
			if (file.endsWith('.ts')) hash.update(file).update(readFileSync(join(root, file)));
		}
	}
	return hash.digest('hex');
}

/**
 * Site files a PHP bake produced, stored as blobs under a key of the inputs PHP reads and of
 * Buildsmith's own bake code. A hit returns the stored files and never calls produce, so the
 * interpreter is not built for it.
 */
export async function siteSnapshot(
	cache: string,
	host: Host,
	inputs: string[],
	produce: () => Promise<BakedFile[]>
): Promise<{ files: BakedFile[]; hit: boolean }> {
	const key = createHash('sha256')
		.update(JSON.stringify([ownCode(), ...inputs]))
		.digest('hex');
	const path = join(cache, 'snapshots', `${key}.json`);
	if (existsSync(path)) {
		const entries = JSON.parse(readFileSync(path, 'utf8')) as {
			path: string;
			digest: Digest;
		}[];
		const files: BakedFile[] = [];
		for (const entry of entries) {
			const bytes = await readBytes(host.blobs, entry.digest);
			if (bytes === null) throw new Error(`snapshot ${path} names a blob the store lacks`);
			files.push({ path: entry.path, bytes });
		}
		return { files, hit: true };
	}
	const files = await produce();
	const entries: { path: string; digest: Digest }[] = [];
	for (const file of files)
		entries.push({ path: file.path, digest: await putBytes(host.blobs, file.bytes) });
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${randomBytes(4).toString('hex')}`;
	writeFileSync(tmp, JSON.stringify(entries));
	renameSync(tmp, path);
	return { files, hit: false };
}

const wasmSha = (worker: string) =>
	createHash('sha256')
		.update(readFileSync(join(worker, '.interp/php8.5.unified.wasm')))
		.digest('hex');

async function bakeDrupal(args: BakeArgs, timer: Timer, cache: string): Promise<Outcome> {
	const { readTree } = await import('./tree-dir');
	const { createNodeHost } = await import('./store');
	const { writeRuntime } = await import('./runtime-dir');
	const { openSqliteReader } = await import('./sqlite-reader');
	const { createWasmRunner } = await import('../../php/runner');
	const { overlayFiles } = await import('../../bake/overlay');
	const { withoutComments } = await import('../../bake/pack');
	const { patchDrupalCore } = await import('../../cms/drupal/core-patches');
	const { phpOnlyTree } = await import('../../composer/platform-tree');
	const { drupalCarryRoots } = await import('../../cms/drupal/install');
	const { bakeDrupalSite } = await import('../../cms/drupal/bake');
	const { bakeDrupalRuntime } = await import('../../cms/drupal/runtime');
	const { BudgetMeter, defaultBudget } = await import('../../core/budget');
	const { drupalBridge, workerIni, workerInterpreter, standIns, fiberShim } =
		await import('./worker');
	const worker = args.worker;
	const host = createNodeHost({ root: join(cache, 'store') });
	const input = async (dir: string) => ({ tree: await readTree(dir, host), blobs: host.blobs });

	const read = await timer.timed('read drupal-src tree', () => readTree(args.src, host));
	const source = { ...read, entries: withoutSiteSettings(read.entries) };
	const patches = await timer.timed('core patches', () =>
		patchDrupalCore({ tree: source, blobs: host.blobs })
	);
	const patched = (await overlayFiles({ tree: source, blobs: host.blobs }, patches.files)).tree;
	const platform = await phpOnlyTree(await host.trees.put(patched.entries), host);
	const drupal = (await host.trees.get(platform.digest))!;

	const anachronInput = await anachronSource(worker, host);
	const anachronPackage = await readAnachronPackage(anachronInput);
	const found = await timer.timed('anachron need', () =>
		anachronNeed({ tree: drupal, blobs: host.blobs }, anachronPackage)
	);
	const loaded = args.anachron === 'auto' ? found.needed : args.anachron === 'on';
	const anachronFiles = loaded ? anachronMount(anachronPackage, found.legacyFields) : [];
	const anachronRow: AnachronRow = {
		mode: args.anachron,
		loaded,
		legacyFields: found.legacyFields,
		reasons: found.reasons
	};

	const driver = await timer.timed('read driver sibling trees', async () => ({
		drupflare: await input(args.drivers.drupflare),
		rom: await input(args.drivers.rom),
		streamHttp: await input(args.drivers.streamHttp)
	}));
	// the install runs with the driver the checkout will serve, so the map it mounts is the one baked
	const driverMap = JSON.parse(
		new TextDecoder().decode((await bakeDriver(driver, { cms: 'drupal' }))[0]!.bytes)
	) as Record<string, string>;
	const encoder = new TextEncoder();
	const withDriver = await overlayFiles({ tree: drupal, blobs: host.blobs }, [
		...Object.entries(driverMap).map(([path, text]) => ({ path, bytes: encoder.encode(text) })),
		...anachronFiles
	]);
	// the site reads comment-free files, and drupal keys its twig cache on their checksums
	const installed = await withoutComments(withDriver, () => true);
	const tree = await host.trees.put(installed.tree.entries);

	const databaseFile = join(cache, `site-${Date.now()}.sqlite`);
	const db = new DatabaseSync(databaseFile);
	// a scratch database, so a crash costs a rerun and every sync is wasted
	db.exec('PRAGMA journal_mode = MEMORY');
	db.exec('PRAGMA synchronous = OFF');
	const bridge = await drupalBridge(worker, db);
	const { shims, disabled } = await standIns(worker, { hostHelpers: false });
	const database: DrupalDatabase = {
		driver: DRUPAL_DRIVER,
		form: { database: 'durable-object' },
		settingsPhp: DRUPAL_SETTINGS
	};
	// the worker restores the packed container only under the digest it was built with
	const containerDigest = /DRIVER_DIGEST = '([0-9a-f]+)'/.exec(
		readFileSync(join(worker, 'src/ops/driver-digest.ts'), 'utf8')
	)?.[1];
	if (containerDigest === undefined)
		throw new Error('src/ops/driver-digest.ts has no DRIVER_DIGEST');

	const { files: siteFiles, hit } = await timer.timed(
		'site bake (install, post-install, Twig)',
		() =>
			siteSnapshot(
				cache,
				host,
				[
					'drupal',
					args.profile,
					JSON.stringify(args.modules),
					...(args.skipModules.length > 0 ? [JSON.stringify(args.skipModules)] : []),
					JSON.stringify(tree),
					JSON.stringify(Object.values(driver).map((d) => d.tree.entries)),
					containerDigest,
					wasmSha(worker),
					'targetPhpMinor 5',
					JSON.stringify([database, MEMORY, RUN_MS]),
					...(loaded
						? [
								'anachron',
								String(found.legacyFields),
								JSON.stringify(anachronInput.tree.entries)
							]
						: ['no-anachron']),
					...installCode(worker)
				],
				async () => {
					const interpreter = await workerInterpreter(worker, {
						root: '/drupal',
						postMountShims: shims,
						shims: [await fiberShim(worker)],
						ini: await workerIni(worker, disabled),
						setup: bridge.setup
					});
					const native = createWasmRunner({
						interpreter,
						host,
						clock: Date.now,
						sliceMs: RUN_MS,
						carryRoots: drupalCarryRoots('.')
					});
					return bakeDrupalSite({
						tree,
						profile: args.profile,
						modules: args.modules,
						skipModules: args.skipModules,
						driverDigest: containerDigest,
						anachronPhp: loaded ? anachronLoadPhp(anachronPackage) : undefined,
						runner: timer.runner(native),
						host,
						meter: new BudgetMeter(defaultBudget('latency')),
						targetPhpMinor: 5,
						database,
						readDatabase: async () => new Uint8Array(readFileSync(databaseFile)),
						limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS },
						onStage: (stage, ms) => timer.record(`site: ${stage}`, ms)
					});
				}
			)
	);
	db.close();

	// a site fetches this when it first takes legacy code, so every runtime carries it
	const files = await timer.timed('runtime bake (total)', () =>
		bakeDrupalRuntime({
			tree: { tree: drupal, blobs: host.blobs },
			driver,
			site: siteFiles,
			openDatabase: openSqliteReader,
			containerDigest,
			anachron: anachronInput,
			anachronMount: anachronFiles,
			onStage: (stage, ms) => timer.record(`runtime: ${stage}`, ms)
		})
	);
	// kept out of `files`, so no payload carries it
	const siteDatabase = siteFiles.find((file) => file.path === 'site.sqlite');
	const report = await timer.timed('write runtime into checkout', async () =>
		writeRuntime(
			worker,
			siteDatabase
				? [...files, { ...siteDatabase, path: 'assets/drupal/site.sqlite' }]
				: files,
			{ owned: OWNED.drupal }
		)
	);
	return {
		files,
		report,
		pins: pinsOf(files),
		containerDigest,
		extra: {
			siteFiles: siteFiles.length,
			siteBytes: siteFiles.find((file) => file.path === 'site.sqlite')?.bytes.byteLength,
			sql: bridge.counts,
			snapshot: hit ? 'hit' : 'miss',
			anachron: anachronRow
		}
	};
}

async function bakeWordPress(args: BakeArgs, timer: Timer, cache: string): Promise<Outcome> {
	const composer = join(args.src, 'composer.json');
	const layout = layoutOf(existsSync(composer) ? JSON.parse(readFileSync(composer, 'utf8')) : {});
	const project = isProject(layout);
	const module = join(args.worker, 'src/wordpress/generated/layout.ts');
	mkdirSync(dirname(module), { recursive: true });
	writeFileSync(module, layoutModule(layout));
	const { readTree } = await import('./tree-dir');
	const { createNodeHost } = await import('./store');
	const { writeRuntime } = await import('./runtime-dir');
	const { openSqliteReader } = await import('./sqlite-reader');
	const { createWasmRunner } = await import('../../php/runner');
	const { putBytes } = await import('../../storage/cas');
	const { storedTree } = await import('../../php/job');
	const { bakeWordPressSite, PLACEHOLDER_ORIGIN } = await import('../../cms/wordpress/bake');
	const { projectEnvironment } = await import('../../cms/wordpress/project');
	const { bakeWordPressRuntime, WORDPRESS_SALT_NAMES } =
		await import('../../cms/wordpress/runtime');
	const { BudgetMeter, defaultBudget } = await import('../../core/budget');
	const { workerIni, workerInterpreter, standIns, workerTranslator, statisticsHost } =
		await import('./worker');
	const worker = args.worker;
	const host = createNodeHost({ root: join(cache, 'store') });
	const hex = () => randomBytes(32).toString('hex');
	const config = [
		'<?php',
		"define( 'DB_NAME', 'wordpress' );",
		"define( 'DB_USER', 'bridge' );",
		"define( 'DB_PASSWORD', '' );",
		"define( 'DB_HOST', 'bridge' );",
		"define( 'DB_CHARSET', 'utf8mb4' );",
		"define( 'DB_COLLATE', '' );",
		...WORDPRESS_SALT_NAMES.map((name) => `define( '${name}', '${hex()}' );`),
		"$table_prefix = 'wp_';",
		"define( 'WP_HOME', 'http://wordpress.invalid' );",
		"define( 'WP_SITEURL', 'http://wordpress.invalid' );",
		"define( 'DISALLOW_FILE_MODS', true );",
		"define( 'DISABLE_WP_CRON', true );",
		"define( 'WP_HTTP_BLOCK_EXTERNAL', true );",
		"if ( ! defined( 'ABSPATH' ) ) {",
		"\tdefine( 'ABSPATH', __DIR__ . '/' );",
		'}',
		"require_once ABSPATH . 'wp-settings.php';",
		''
	].join('\n');

	const release = await timer.timed('read wordpress source tree', () => readTree(args.src, host));
	const configBytes = new TextEncoder().encode(config);
	// a project's config is in its tree already, and reads its salts from the environment
	const runtimeEntries = project
		? release.entries
		: [
				...release.entries.filter((entry) => entry.path !== 'wp-config.php'),
				{
					path: 'wp-config.php',
					mode: '100644' as const,
					size: configBytes.byteLength,
					digest: await putBytes(host.blobs, configBytes)
				}
			];
	const runtimeHandle = await host.trees.put(runtimeEntries);

	const drupflareSrc = await timer.timed('read drupflare sources', () =>
		readTree(join(args.drivers.drupflare, 'src'), host)
	);
	const autoloaded = drupflareSrc.entries
		.filter((entry) => entry.path.endsWith('.php'))
		.map((entry) => ({ ...entry, path: `drupflare-src/${entry.path}` }));
	const bakeHandle = await host.trees.put([...runtimeEntries, ...autoloaded]);
	const bridge: BakedFile[] = ['db.php', 'Bridge.php'].map((name) => ({
		path: `${layout.content}/${name}`,
		bytes: new Uint8Array(readFileSync(join(args.drivers.drupflare, 'src/Wp', name)))
	}));

	const input = async (dir: string) => ({ tree: await readTree(dir, host), blobs: host.blobs });
	const driver = await timer.timed('read driver sibling trees', async () => ({
		drupflare: await input(args.drivers.drupflare),
		rom: await input(args.drivers.rom),
		streamHttp: await input(args.drivers.streamHttp)
	}));

	const translator = await workerTranslator(
		worker,
		join(cache, `translator-${Date.now()}.sqlite`)
	);
	const { shims: standInShims, disabled } = await standIns(worker, { hostHelpers: true });
	const statistics = statisticsHost(cache);
	const { files: site, hit } = await timer.timed(
		'site bake (install, permalinks, rules, scrub)',
		() =>
			siteSnapshot(
				cache,
				host,
				[
					'wordpress',
					// not bakeHandle, whose wp-config.php holds fresh salts every run
					JSON.stringify([release.entries, autoloaded]),
					config.replace(/'[0-9a-f]{64}'/g, "''"),
					JSON.stringify(Object.values(driver).map((d) => d.tree.entries)),
					wasmSha(worker),
					'targetPhpMinor 8.5',
					JSON.stringify([MEMORY, RUN_MS]),
					...installCode(worker)
				],
				async () => {
					const interpreter: PhpInterpreter = await workerInterpreter(worker, {
						shims: [WORDPRESS_AUTOLOAD, ...standInShims],
						setup: translator.setup,
						ini: await workerIni(worker, disabled)
					});
					const native = createWasmRunner({
						interpreter,
						host,
						clock: Date.now,
						sliceMs: RUN_MS,
						carryRoots: []
					});
					return bakeWordPressSite({
						tree: bakeHandle,
						layout,
						env: project ? projectEnvironment(PLACEHOLDER_ORIGIN) : {},
						runner: timer.runner(native),
						host,
						meter: new BudgetMeter(defaultBudget('latency')),
						limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS },
						mysql: {
							database: translator.database,
							files: bridge,
							statistics: statistics as never
						}
					});
				}
			)
	);
	translator.close();

	const runtimeTree = { tree: await storedTree(host, runtimeHandle), blobs: host.blobs };
	const files = await timer.timed('runtime bake (pack, driver, sql chunks)', () =>
		bakeWordPressRuntime({
			tree: runtimeTree,
			driver,
			site,
			openDatabase: openSqliteReader,
			layout
		})
	);
	const report = await timer.timed('write runtime into checkout', async () =>
		writeRuntime(worker, files, { owned: OWNED.wordpress })
	);
	return {
		files,
		report,
		pins: pinsOf(files),
		extra: { siteFiles: site.length, snapshot: hit ? 'hit' : 'miss' }
	};
}

/** The Joomla major an update feed is read for. Archives and directories carry their own version. */
const JOOMLA_MAJOR = 6;

async function resolvePackages(
	sources: readonly ExtensionSource[],
	host: Host
): Promise<ExtensionPackage[]> {
	const { resolveExtension } = await import('../../cms/joomla/extension');
	const { BudgetMeter, defaultBudget } = await import('../../core/budget');
	const packages: ExtensionPackage[] = [];
	for (const source of sources)
		packages.push(
			await resolveExtension(source, {
				host,
				meter: new BudgetMeter(defaultBudget('latency')),
				major: JOOMLA_MAJOR
			})
		);
	return packages;
}

function extensionKey(pkg: ExtensionPackage): string {
	const hash = createHash('sha256');
	for (const file of pkg.files) hash.update(`${file.path}\0`).update(file.bytes);
	return `extension ${pkg.source} ${hash.digest('hex')}`;
}

/** anachron's rewriter and Joomla bootstrap, from the checkout beside the worker or its installed copy. */
async function joomlaRewriter(worker: string, host: Host, root: string): Promise<TreeEntry[]> {
	const { readTree } = await import('./tree-dir');
	const sibling = join(dirname(worker), 'anachron');
	const checkout = existsSync(join(sibling, 'composer.json'))
		? sibling
		: join(worker, 'node_modules/@drupflare/anachron');
	const entries: TreeEntry[] = [];
	for (const dir of ['bin', 'src']) {
		const tree = await readTree(join(checkout, dir), host);
		entries.push(
			...tree.entries.map((entry) => ({ ...entry, path: `${root}/${dir}/${entry.path}` }))
		);
	}
	return entries;
}

async function bakeJoomla(args: BakeArgs, timer: Timer, cache: string): Promise<Outcome> {
	const { readTree } = await import('./tree-dir');
	const { createNodeHost } = await import('./store');
	const { writeRuntime } = await import('./runtime-dir');
	const { openSqliteReader } = await import('./sqlite-reader');
	const { createWasmRunner } = await import('../../php/runner');
	const { overlayFiles } = await import('../../bake/overlay');
	const { bakeJoomlaSite } = await import('../../cms/joomla/bake');
	const { bakeJoomlaRuntime } = await import('../../cms/joomla/runtime');
	const { BudgetMeter, defaultBudget } = await import('../../core/budget');
	const { workerIni, workerInterpreter, standIns, fiberShim, workerTranslator } =
		await import('./worker');
	const worker = args.worker;
	const host = createNodeHost({ root: join(cache, 'store') });
	const input = async (dir: string) => ({ tree: await readTree(dir, host), blobs: host.blobs });
	const joomla = await timer.timed('read joomla tree', () => input(args.src));
	const driver = await timer.timed('read driver sibling trees', async () => ({
		drupflare: await input(args.drivers.drupflare),
		rom: await input(args.drivers.rom),
		streamHttp: await input(args.drivers.streamHttp)
	}));
	const driverMap = JSON.parse(
		new TextDecoder().decode((await bakeDriver(driver, { cms: 'joomla' }))[0]!.bytes)
	) as Record<string, string>;
	const encoder = new TextEncoder();
	const withDriver = await overlayFiles(
		joomla,
		Object.entries(driverMap).map(([path, text]) => ({ path, bytes: encoder.encode(text) }))
	);
	const packages = await timer.timed('resolve extensions', () =>
		resolvePackages(args.extensions, host)
	);
	const { JOOMLA_REWRITER_ROOT } = await import('../../cms/joomla/install');
	const entries =
		packages.length === 0
			? withDriver.tree.entries
			: [
					...withDriver.tree.entries.filter(
						(e) => !e.path.startsWith(`${JOOMLA_REWRITER_ROOT}/`)
					),
					...(await joomlaRewriter(worker, host, JOOMLA_REWRITER_ROOT))
				];
	const tree = await host.trees.put((await buildManifest(entries)).entries);

	const translator = await workerTranslator(
		worker,
		join(cache, `translator-${Date.now()}.sqlite`)
	);
	const { shims, disabled } = await standIns(worker, { hostHelpers: true });
	const connection = {
		host: 'bridge',
		name: 'joomla',
		user: 'bridge',
		password: randomBytes(16).toString('hex'),
		prefix: JOOMLA_PREFIX
	};
	const key = [
		'joomla',
		JSON.stringify(tree),
		JSON.stringify(Object.values(driver).map((d) => d.tree.entries)),
		wasmSha(worker),
		'targetPhpMinor 8.5',
		JSON.stringify([MEMORY, RUN_MS]),
		...packages.map(extensionKey),
		...installCode(worker)
	];
	const installed: { tree?: BakeInput } = {};
	const install = async (): Promise<BakedFile[]> => {
		const interpreter: PhpInterpreter = await workerInterpreter(worker, {
			postMountShims: shims,
			shims: [await fiberShim(worker)],
			ini: await workerIni(worker, disabled),
			setup: translator.setup
		});
		const native = createWasmRunner({
			interpreter,
			host,
			clock: Date.now,
			sliceMs: RUN_MS,
			carryRoots: []
		});
		return bakeJoomlaSite({
			tree,
			runner: timer.runner(native),
			host,
			meter: new BudgetMeter(defaultBudget('latency')),
			site: {
				name: 'Joomla Site',
				adminName: 'Administrator',
				adminUser: 'admin',
				adminEmail: 'admin@joomla.invalid'
			},
			database: translator.database,
			connection,
			limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS },
			extensions: packages,
			onInstalled: async (handle) => {
				const installedEntries = (await host.trees.get(handle.digest))!.entries;
				installed.tree = {
					tree: await buildManifest(
						installedEntries.filter((e) => e.path !== 'configuration.php')
					),
					blobs: host.blobs
				};
			}
		});
	};
	// a site with packages installs every time: the snapshot keeps the database, not the tree the runtime packs
	const { files: site, hit } = await timer.timed('site bake (install, scrub)', () =>
		packages.length > 0
			? install().then((files) => ({ files, hit: false }))
			: siteSnapshot(cache, host, key, install)
	);
	translator.close();
	if (packages.length > 0 && installed.tree === undefined)
		throw new BuildsmithError('Unsatisfiable', 'the Joomla install returned no tree', {
			stage: 'execute',
			remedy: 'read the install log; the packed tree comes from the installed site'
		});

	const files = await timer.timed('runtime bake (total)', () =>
		bakeJoomlaRuntime({
			tree: packages.length > 0 ? installed.tree! : joomla,
			driver,
			database: site[0]!.bytes,
			openDatabase: openSqliteReader,
			prefix: JOOMLA_PREFIX
		})
	);
	const report = await timer.timed('write runtime into checkout', async () =>
		writeRuntime(args.worker, files, { owned: OWNED.joomla })
	);
	return {
		files,
		report,
		pins: {},
		extra: { siteBytes: site[0]?.bytes.byteLength ?? 0, snapshot: hit ? 'hit' : 'miss' }
	};
}

/**
 * Installs phpBB through the bridge on the worker's interpreter, then packs the tree the installer
 * left. Every bake installs; a snapshot would keep the database and not the rewritten tree.
 */
async function bakePhpbb(args: BakeArgs, timer: Timer, cache: string): Promise<Outcome> {
	const { readTree } = await import('./tree-dir');
	const { createNodeHost } = await import('./store');
	const { writeRuntime } = await import('./runtime-dir');
	const { openSqliteReader } = await import('./sqlite-reader');
	const { createWasmRunner } = await import('../../php/runner');
	const { overlayFiles } = await import('../../bake/overlay');
	const { bakePhpbbRuntime, bakePhpbbSite, PHPBB_PREFIX } = await import('../../cms/phpbb/bake');
	const { PHPBB_REWRITER_ROOT } = await import('../../cms/phpbb/install');
	const { storedTree } = await import('../../php/job');
	const { workerIni, workerInterpreter, standIns, fiberShim, workerTranslator } =
		await import('./worker');
	const worker = args.worker;
	const host = createNodeHost({ root: join(cache, 'store') });
	const input = async (dir: string) => ({ tree: await readTree(dir, host), blobs: host.blobs });
	const phpbb = await timer.timed('read phpbb tree', () => input(args.src));
	const driver = await timer.timed('read driver sibling trees', async () => ({
		drupflare: await input(args.drivers.drupflare),
		rom: await input(args.drivers.rom),
		streamHttp: await input(args.drivers.streamHttp)
	}));
	const driverMap = JSON.parse(
		new TextDecoder().decode((await bakeDriver(driver, { cms: 'phpbb' }))[0]!.bytes)
	) as Record<string, string>;
	const encoder = new TextEncoder();
	const withDriver = await overlayFiles(
		phpbb,
		Object.entries(driverMap).map(([path, text]) => ({ path, bytes: encoder.encode(text) }))
	);
	const rewriter = await joomlaRewriter(worker, host, PHPBB_REWRITER_ROOT);
	const tree = await host.trees.put([
		...withDriver.tree.entries.filter((e) => !e.path.startsWith(`${PHPBB_REWRITER_ROOT}/`)),
		...rewriter
	]);

	const translator = await workerTranslator(
		worker,
		join(cache, `translator-${Date.now()}.sqlite`)
	);
	const { shims, disabled } = await standIns(worker, { hostHelpers: true });
	const connection = {
		host: 'bridge',
		name: 'phpbb',
		user: 'bridge',
		password: randomBytes(16).toString('hex'),
		prefix: PHPBB_PREFIX
	};
	const interpreter: PhpInterpreter = await workerInterpreter(worker, {
		postMountShims: shims,
		shims: [await fiberShim(worker)],
		ini: await workerIni(worker, disabled),
		setup: translator.setup
	});
	const native = createWasmRunner({
		interpreter,
		host,
		clock: Date.now,
		sliceMs: RUN_MS,
		carryRoots: []
	});
	const baked = await timer.timed('site bake (install, scrub)', () =>
		bakePhpbbSite({
			tree,
			runner: timer.runner(native),
			host,
			meter: new BudgetMeter(defaultBudget('latency')),
			site: {
				name: 'phpBB Board',
				description: '',
				adminName: 'admin',
				adminEmail: 'admin@phpbb.invalid'
			},
			translator: translator.database,
			database: connection,
			limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS }
		})
	);
	translator.close();

	const installed = await storedTree(host, baked.tree);
	const files = await timer.timed('runtime bake (total)', () =>
		bakePhpbbRuntime({
			tree: { tree: installed, blobs: host.blobs },
			driver,
			database: baked.files[0]!.bytes,
			openDatabase: openSqliteReader,
			prefix: PHPBB_PREFIX
		})
	);
	const report = await timer.timed('write runtime into checkout', async () =>
		writeRuntime(args.worker, files, { owned: OWNED.phpbb })
	);
	return {
		files,
		report,
		pins: {},
		extra: { siteBytes: baked.files[0]?.bytes.byteLength ?? 0 }
	};
}

/** Packs a Laravel application with `vendor/`; no interpreter runs at bake time. */
async function bakeLaravel(args: BakeArgs, timer: Timer, cache: string): Promise<Outcome> {
	const { laravelPack } = await import('../../cms/laravel/bake');
	const { writeRuntime } = await import('./runtime-dir');
	const host = createNodeHost({ root: join(cache, 'store') });
	const tree = await timer.timed('read laravel tree', () => readTree(args.src, host));
	const packed = await timer.timed('laravel pack', () =>
		laravelPack({ tree, blobs: host.blobs })
	);
	const statics = await bakeAppStatic({ tree, blobs: host.blobs });
	const files = [
		...packed.map((file) => ({ ...file, path: `assets/${file.path}` })),
		...statics.files
	];
	const report = await timer.timed('write runtime into checkout', async () =>
		writeRuntime(args.worker, files, { owned: [...OWNED.laravel, ...statics.owned] })
	);
	writeAppStaticBlock(args.worker, statics.roots);
	return { files, report, pins: {}, extra: {} };
}

/** Bakes a Symfony application: `cache:warmup` compiles its container, and the pack carries `vendor/`. */
async function bakeSymfony(args: BakeArgs, timer: Timer, cache: string): Promise<Outcome> {
	const { bakeSymfonyApp } = await import('../../cms/symfony/bake');
	const { workerIni, workerInterpreter, standIns, fiberShim } = await import('./worker');
	const { createWasmRunner } = await import('../../php/runner');
	const { writeRuntime } = await import('./runtime-dir');
	const host = createNodeHost({ root: join(cache, 'store') });
	const tree = await timer.timed('read symfony tree', () => readTree(args.src, host));
	const lockPath = join(args.src, 'composer.lock');
	const lock = existsSync(lockPath) ? parseLock(readFileSync(lockPath, 'utf8')) : undefined;
	const { shims, disabled } = await standIns(args.worker, { hostHelpers: true });
	const interpreter = await workerInterpreter(args.worker, {
		postMountShims: shims,
		shims: [await fiberShim(args.worker)],
		ini: await workerIni(args.worker, disabled)
	});
	const native = createWasmRunner({
		interpreter,
		host,
		clock: Date.now,
		sliceMs: RUN_MS,
		carryRoots: []
	});
	const packed = await timer.timed('symfony warmup and pack', () =>
		bakeSymfonyApp({
			host,
			runner: timer.runner(native),
			meter: new BudgetMeter(defaultBudget('latency')),
			tree,
			...(lock ? { lock } : {})
		})
	);
	const statics = await bakeAppStatic({ tree, blobs: host.blobs });
	const files = [
		...packed.map((file) => ({ ...file, path: `assets/${file.path}` })),
		...statics.files
	];
	const report = await timer.timed('write runtime into checkout', async () =>
		writeRuntime(args.worker, files, { owned: [...OWNED.symfony, ...statics.owned] })
	);
	writeAppStaticBlock(args.worker, statics.roots);
	return { files, report, pins: {}, extra: {} };
}

/**
 * Bakes the runtime of one CMS into a worker checkout and returns the stage rows, the operations
 * the PHP runner served, and the paths written. Throws when no source tree can be named or fetched,
 * when a driver directory does not exist, or when a fetched archive is not the package its lock
 * names.
 */
export async function bakeRuntime(
	workerRoot: string,
	options: BakeRuntimeOptions
): Promise<BakeRuntimeResult> {
	const resolved = resolveArgs(workerRoot, options);
	mkdirSync(resolved.cache, { recursive: true });
	const timer = new Timer();
	const started = performance.now();
	const log = options.log ?? (() => {});
	const host = createNodeHost({ root: join(resolved.cache, 'store') });
	const src = await timer.timed('resolve cms source', () =>
		cmsSource(resolved, options.src, host, log)
	);
	resolved.drivers = await timer.timed('resolve driver sources', () =>
		resolveDrivers(resolved.worker, host, resolved.cache, options.drivers ?? {}, log)
	);
	const args: BakeArgs = { ...resolved, src };
	await timer.timed('write driver map and digest', () => writeDriver(args, host));
	const bakes: Partial<Record<Cms, typeof bakeDrupal>> = {
		drupal: bakeDrupal,
		wordpress: bakeWordPress,
		joomla: bakeJoomla,
		laravel: bakeLaravel,
		symfony: bakeSymfony,
		phpbb: bakePhpbb
	};
	const bake = bakes[args.cms];
	if (bake === undefined)
		throw new BuildsmithError('UnsupportedFeature', `no runtime bake for ${args.cms} yet`, {
			stage: 'inspect',
			remedy: 'bake drupal, wordpress or joomla'
		});
	const outcome = await bake(args, timer, args.cache);
	const anachron = outcome.extra.anachron;
	if (anachron !== undefined) {
		log(
			`anachron ${anachron.loaded ? 'loaded' : 'not loaded'} (mode ${anachron.mode}): ${anachron.reasons.join('; ') || 'no reason found'}`
		);
		// the worker skips an on-demand install of what the site already ships
		const shipped = join(args.worker, 'src/ops/generated/shipped-anachron.ts');
		mkdirSync(dirname(shipped), { recursive: true });
		writeFileSync(
			shipped,
			`// GENERATED by a Buildsmith bake. Do not edit.\n\nexport const SHIPPED_ANACHRON = ${anachron.loaded};\n`
		);
	}
	if (outcome.extra.snapshot !== undefined)
		log(
			`${options.cms} site snapshot ${outcome.extra.snapshot === 'hit' ? 'hit; PHP skipped' : 'miss; PHP ran and stored'}`
		);
	const generated = join(args.worker, 'src/ops/generated/core-pack.ts');
	if (outcome.pins.drupal || outcome.pins.wordpress) {
		// two CMS bakes can run at once, and each rewrites only its own pins in this one file
		await locked(generated, () => {
			const source = readFileSync(generated, 'utf8');
			writeFileSync(generated, withPackPins(source, outcome.pins));
		});
	}
	if (outcome.containerDigest !== undefined) {
		const container = join(args.worker, 'src/ops/container-digest.ts');
		writeFileSync(
			container,
			withContainerDigest(readFileSync(container, 'utf8'), outcome.containerDigest)
		);
	}
	const groups: Record<string, number> = {};
	for (const file of outcome.files) {
		const group = file.path.split('/').slice(0, 3).join('/');
		groups[group] = (groups[group] ?? 0) + 1;
	}
	return {
		cms: args.cms,
		worker: args.worker,
		cache: args.cache,
		drivers: args.drivers,
		totalMs: Math.round(performance.now() - started),
		machine: {
			cpuModel: cpus()[0]?.model ?? 'unknown',
			logicalCpus: cpus().length,
			memoryGb: Math.round(totalmem() / 2 ** 30)
		},
		stages: timer.stages.map((stage) => ({ ...stage, wallMs: Math.round(stage.wallMs) })),
		operations: Object.fromEntries(
			[...timer.operations].map(([name, value]) => [
				name,
				{ ...value, wallMs: Math.round(value.wallMs) }
			])
		),
		files: outcome.files.length,
		bytes: outcome.files.reduce((sum, file) => sum + file.bytes.byteLength, 0),
		groups,
		pins: outcome.pins,
		written: outcome.report.written,
		removed: outcome.report.removed,
		kept: outcome.report.kept,
		drifted: outcome.report.drifted,
		...outcome.extra
	};
}
