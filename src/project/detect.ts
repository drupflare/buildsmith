import { bytePair } from '../archive/gzip';
import { BuildsmithError, isBuildsmithError } from '../core/errors';
import type { BlobStore, Digest, Host, TreeEntry, TreeManifest } from '../core/types';
import type { Framework } from '../frameworks/index';
import { parseSitesPhp } from '../migrate/discover';
import { readBytes } from '../storage/cas';
import type { ArchiveReport } from './inspect';

/** Something a person should check, with a code a program can switch on. */
export interface DetectionProblem {
	code:
		| 'no-cms'
		| 'several-roots'
		| 'invalid-json'
		| 'unreadable-dump'
		| 'dump-without-tables'
		| 'dump-without-site';
	/** A plain sentence a person can act on. */
	message: string;
}

/**
 * One Drupal site of a multisite tree. Paths are tree-relative. Only the database name is read
 * from settings.php; no account, host or salt is kept.
 */
export interface DrupalSite {
	siteDir: string;
	/** The names the site answers to, primary first. Empty when only `sites/<dir>/` names it. */
	hosts: string[];
	/** `hosts` without the primary. */
	aliases: string[];
	filesPath?: string;
	privatePath?: string;
	configDir?: string;
	databaseName?: string;
	database?: { path: string; bytes: number };
}

/** What a tree holds and where its project starts. Paths are tree-relative unless noted. */
export interface Detection {
	cms: Framework;
	version?: string;
	kind: 'site' | 'project' | 'profile' | 'module' | 'theme' | 'plugin' | 'unknown';
	/** the directory the project starts at, '' for the tree root */
	root: string;
	/** relative to `root`, '' when the root is served */
	webroot: string;
	/** Drupal install profile, when the tree names it without PHP */
	profile?: string;
	hasLock: boolean;
	dbDumpPath?: string;
	filesPath?: string;
	/** Set for a Drupal tree with a `sites/<dir>/settings.php`, one entry per site. */
	sites?: DrupalSite[];
	problems: DetectionProblem[];
}

/** What a tree still says when no framework is recognized. */
export type UnrecognizedDetection = Pick<
	Detection,
	'kind' | 'root' | 'webroot' | 'hasLock' | 'dbDumpPath' | 'problems'
>;

type Cms = Framework;
type Kind = Detection['kind'];

interface File {
	path: string;
	digest: Digest;
	size: number;
}

/** A directory a CMS or extension marker sits in. `cms` is unset for a composer.json naming no CMS. */
interface Anchor {
	dir: string;
	cms?: Cms;
	kind: Kind;
	version?: string;
	name?: string;
	webRoot?: string;
}

interface Ctx {
	files: Map<string, File>;
	text(path: string): Promise<string | undefined>;
}

const CORE_MARKERS: {
	suffix: string;
	cms: Cms;
	/** a second file that must sit beside the marker */
	also?: string;
	version(source: string): string | undefined;
}[] = [
	{
		suffix: 'core/lib/Drupal.php',
		cms: 'drupal',
		version: (source) => source.match(/const VERSION\s*=\s*'([^']+)'/)?.[1]
	},
	{
		suffix: 'includes/bootstrap.inc',
		cms: 'drupal',
		version: (source) => source.match(/define\(\s*'VERSION'\s*,\s*'([^']+)'/)?.[1]
	},
	{
		suffix: 'wp-includes/version.php',
		cms: 'wordpress',
		version: (source) => source.match(/\$wp_version\s*=\s*'([^']+)'/)?.[1]
	},
	{ suffix: 'libraries/src/Version.php', cms: 'joomla', version: joomlaVersion },
	{
		suffix: 'includes/constants.php',
		cms: 'phpbb',
		also: 'phpbb/di/container_builder.php',
		version: (source) => source.match(/PHPBB_VERSION',\s*'([^']+)'/)?.[1]
	}
];

/**
 * An application framework: the composer package it locks, and the file its stock install keeps at
 * the root.
 */
const APP_PACKAGES: Record<string, { cms: Cms; marker: string }> = {
	'laravel/framework': { cms: 'laravel', marker: 'artisan' },
	'symfony/framework-bundle': { cms: 'symfony', marker: 'bin/console' }
};

const JOOMLA_KINDS: Record<string, Kind | undefined> = {
	module: 'module',
	plugin: 'plugin',
	template: 'theme'
};

const COMPOSER_CMS: [string[], Cms][] = [
	[['drupal/core', 'drupal/core-recommended'], 'drupal'],
	[
		[
			'johnpbloch/wordpress-core',
			'roots/wordpress-core',
			'roots/wordpress',
			'roots/wordpress-full'
		],
		'wordpress'
	]
];

const DUMP_EXCLUDED = new Set(['vendor', 'core', 'contrib', 'test', 'tests']);
const DUMP_SCAN_BYTES = 16 * 1024 * 1024;
const DUMP_HEAD_CHARS = 64 * 1024;
const BUNDLED = /(?:^|\/)(vendor|node_modules|core|contrib|tests?)\//;
const SITES_MARKER = /^(?:(.*)\/)?sites\/(?:sites\.php|[^/]+\/settings\.php)$/;
const SITE_DIR = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const DATABASE_NAME = /\$databases\b[\s\S]*?['"]database['"]\s*=>\s*['"]([^'"]+)['"]/;

const FILES_DIRS: Record<Cms, RegExp | undefined> = {
	drupal: /^((?:.*\/)?sites\/[^/]+\/files)\//,
	wordpress: /^((?:.*\/)?wp-content\/uploads)\//,
	joomla: undefined,
	laravel: undefined,
	symfony: undefined,
	phpbb: undefined
};

/**
 * Reads a project tree and says what it is, without running PHP. Reads only the marker files,
 * never the whole tree. Returns `problems` for anything a person should check.
 *
 * @throws {BuildsmithError} UnsupportedFeature with `detail.reason` `unrecognized-framework` when
 *   no Drupal, WordPress or Joomla marker is found. {@link unrecognizedOf} reads it.
 */
export async function detect(
	manifest: TreeManifest,
	host: Pick<Host, 'blobs'>
): Promise<Detection> {
	const files = new Map<string, File>();
	for (const entry of manifest.entries) {
		if (isFile(entry))
			files.set(entry.path, { path: entry.path, digest: entry.digest, size: entry.size });
	}
	const ctx: Ctx = { files, text: (path) => textOf(host.blobs, files.get(path)) };
	const problems: DetectionProblem[] = [];

	const anchor =
		pick(await coreAnchors(ctx), 'core trees', problems) ??
		pick(await extensionAnchors(ctx), 'extension roots', problems) ??
		(await composerAnchor(ctx, problems));

	const dbDumpPath = await findDump(ctx, host.blobs, problems);
	const root = anchor === undefined ? '' : rootOf(anchor.dir, files);
	if (anchor?.cms === undefined) {
		problems.push({ code: 'no-cms', message: NO_CMS_MESSAGE });
		const found: UnrecognizedDetection = {
			kind: anchor?.kind ?? 'unknown',
			root,
			webroot: anchor?.webRoot ?? '',
			hasLock: files.has(join(root, 'composer.lock')),
			problems
		};
		if (dbDumpPath !== undefined) found.dbDumpPath = dbDumpPath;
		throw unrecognized(found);
	}

	const detection: Detection = {
		cms: anchor.cms,
		kind: anchor.kind,
		root,
		webroot: anchor.kind === 'site' ? relative(anchor.dir, root) : (anchor.webRoot ?? ''),
		hasLock: files.has(join(root, 'composer.lock')),
		problems
	};
	if (anchor.version !== undefined) detection.version = anchor.version;
	if (anchor.kind === 'profile' && anchor.name !== undefined) detection.profile = anchor.name;
	else if (anchor.cms === 'drupal') {
		// an exported config directory names the installed profile
		const exported = [...files.keys()].find(
			(path) =>
				(path === 'core.extension.yml' || path.endsWith('/core.extension.yml')) &&
				!/(^|\/)(core|vendor|tests|contrib)\//.test(path)
		);
		const name = exported && (await ctx.text(exported))?.match(/^profile:\s*(\w+)/m)?.[1];
		if (name) detection.profile = name;
	}
	const filesPath = filesDir(files, anchor.cms, anchor.dir);
	if (filesPath !== undefined) detection.filesPath = filesPath;
	if (dbDumpPath !== undefined) detection.dbDumpPath = dbDumpPath;
	if (anchor.cms === 'drupal') {
		const sites = await drupalSites(ctx, host.blobs, anchor.dir, problems);
		if (sites !== undefined) detection.sites = sites;
	}
	return detection;
}

const NO_CMS_MESSAGE = 'No Drupal, WordPress or Joomla core, extension or composer.json was found.';

/** The error for a tree with no recognized framework. `report` is the archive report, when one was made. */
export function unrecognized(
	detection: UnrecognizedDetection,
	report?: ArchiveReport
): BuildsmithError {
	return new BuildsmithError('UnsupportedFeature', NO_CMS_MESSAGE, {
		stage: 'inspect',
		remedy: 'point at the site root, or add the CMS core, an extension or a composer.json',
		detail: { reason: 'unrecognized-framework', detection, ...(report ? { report } : {}) }
	});
}

/** What an error from {@link detect} still knows, or undefined for any other error. */
export function unrecognizedOf(
	error: unknown
): { detection: UnrecognizedDetection; report?: ArchiveReport | undefined } | undefined {
	if (!isBuildsmithError(error, 'UnsupportedFeature')) return undefined;
	if (error.detail?.['reason'] !== 'unrecognized-framework') return undefined;
	return {
		detection: error.detail['detection'] as UnrecognizedDetection,
		report: error.detail['report'] as ArchiveReport | undefined
	};
}

function isFile(entry: TreeEntry): entry is TreeEntry & { digest: Digest } {
	return entry.digest !== undefined && (entry.mode === '100644' || entry.mode === '100755');
}

async function textOf(blobs: BlobStore, file: File | undefined): Promise<string | undefined> {
	if (file === undefined) return undefined;
	const bytes = await readBytes(blobs, file.digest);
	return bytes === null ? undefined : new TextDecoder().decode(bytes);
}

async function coreAnchors(ctx: Ctx): Promise<Anchor[]> {
	const found: Anchor[] = [];
	for (const path of ctx.files.keys()) {
		for (const marker of CORE_MARKERS) {
			const dir = dirBefore(path, marker.suffix);
			if (dir === undefined) continue;
			if (marker.also !== undefined && !ctx.files.has(join(dir, marker.also))) continue;
			const source = await ctx.text(path);
			const version = source === undefined ? undefined : marker.version(source);
			found.push(withVersion({ dir, cms: marker.cms, kind: 'site' }, version));
		}
	}
	return found;
}

async function extensionAnchors(ctx: Ctx): Promise<Anchor[]> {
	const found: Anchor[] = [];
	for (const path of ctx.files.keys()) {
		const name = basename(path);
		const dir = dirname(path);
		if (name.endsWith('.info.yml')) {
			const type = (await ctx.text(path))?.match(/^type:\s*(\w+)/m)?.[1];
			found.push({
				dir,
				cms: 'drupal',
				kind: kindOf(type),
				name: name.slice(0, -'.info.yml'.length)
			});
		} else if (name.endsWith('.info')) {
			const source = await ctx.text(path);
			if (source === undefined || !/^core\s*=\s*7\./m.test(source)) continue;
			found.push(await d7Anchor(ctx, path, dir, source));
		} else if (name === 'style.css') {
			const source = await ctx.text(path);
			if (source !== undefined && /^\s*Theme Name:/m.test(source)) {
				found.push({ dir, cms: 'wordpress', kind: 'theme' });
			}
		} else if (name.endsWith('.php') && isMainPluginFile(path)) {
			const source = await ctx.text(path);
			if (source !== undefined && /^[\s*]*Plugin Name:/m.test(source)) {
				found.push({ dir, cms: 'wordpress', kind: 'plugin' });
			}
		} else if (
			name.endsWith('.xml') &&
			/^(mod_|plg_|com_|tpl_)|^templateDetails\.xml$/.test(name)
		) {
			const type = (await ctx.text(path))?.match(/<extension\b[^>]*\btype="([^"]+)"/)?.[1];
			if (type !== undefined)
				found.push({ dir, cms: 'joomla', kind: JOOMLA_KINDS[type] ?? 'unknown' });
		}
	}
	return found;
}

async function d7Anchor(ctx: Ctx, path: string, dir: string, source: string): Promise<Anchor> {
	const name = basename(path).slice(0, -'.info'.length);
	const type = source.match(/^type\s*=\s*(\w+)/m)?.[1];
	let kind = kindOf(type);
	if (type === undefined) {
		if (ctx.files.has(join(dir, `${name}.profile`))) kind = 'profile';
		else if (ctx.files.has(join(dir, `${name}.module`))) kind = 'module';
		else if (/^regions\[/m.test(source)) kind = 'theme';
	}
	return { dir, cms: 'drupal', kind, name };
}

function isMainPluginFile(path: string): boolean {
	const dir = dirname(path);
	return dir === '' || basename(path) === `${basename(dir)}.php`;
}

/** A composer.json with no core in the tree. A locked version wins over a constraint. */
async function composerAnchor(ctx: Ctx, problems: DetectionProblem[]): Promise<Anchor | undefined> {
	const paths = [...ctx.files.keys()].filter((path) => basename(path) === 'composer.json');
	const best = shallowest(paths.map((path) => ({ dir: dirname(path) })));
	if (best === undefined) return undefined;
	const json = await parseJson(ctx, join(best.dir, 'composer.json'), problems);
	const lock = await parseJson(ctx, join(best.dir, 'composer.lock'), problems);
	const type = json?.type;
	const anchor: Anchor = {
		dir: best.dir,
		kind: type === 'project' || type === 'drupal-project' ? 'project' : 'unknown'
	};
	const location = scaffoldWebRoot(json);
	if (location !== undefined) anchor.webRoot = location;

	const locked = [
		...(Array.isArray(lock?.packages) ? lock.packages : []),
		...(Array.isArray(lock?.['packages-dev']) ? lock['packages-dev'] : [])
	].find(
		(pkg: { name?: unknown }) =>
			cmsOfPackage(String(pkg.name), best.dir, ctx.files) !== undefined
	) as { name: string; version?: unknown } | undefined;
	if (locked !== undefined) {
		anchor.cms = cmsOfPackage(locked.name, best.dir, ctx.files);
		if (typeof locked.version === 'string') anchor.version = locked.version.replace(/^v/, '');
		return anchor;
	}
	const required = Object.keys({
		...(json?.require as object | undefined),
		...(json?.['require-dev'] as object | undefined)
	});
	const named = required.find((name) => cmsOfPackage(name, best.dir, ctx.files) !== undefined);
	if (named !== undefined) anchor.cms = cmsOfPackage(named, best.dir, ctx.files);
	return anchor;
}

/**
 * The CMS a composer package names. An application framework counts only when its marker file sits
 * beside the composer.json.
 */
function cmsOfPackage(name: string, dir: string, files: Map<string, File>): Cms | undefined {
	const app = APP_PACKAGES[name];
	if (app !== undefined) return files.has(join(dir, app.marker)) ? app.cms : undefined;
	return COMPOSER_CMS.find(([names]) => names.includes(name))?.[1];
}

function scaffoldWebRoot(json: Record<string, unknown> | undefined): string | undefined {
	const extra = json?.extra as { 'drupal-scaffold'?: { locations?: { 'web-root'?: unknown } } };
	const location = extra?.['drupal-scaffold']?.locations?.['web-root'];
	return typeof location === 'string'
		? location.replace(/^\.\//, '').replace(/\/$/, '')
		: undefined;
}

async function parseJson(
	ctx: Ctx,
	path: string,
	problems: DetectionProblem[]
): Promise<Record<string, unknown> | undefined> {
	const source = await ctx.text(path);
	if (source === undefined) return undefined;
	try {
		return JSON.parse(source) as Record<string, unknown>;
	} catch {
		problems.push({
			code: 'invalid-json',
			message: `${path} is not valid JSON, so its contents were not read.`
		});
		return undefined;
	}
}

/** The shallowest anchor wins. More than one distinct directory is a problem to report. */
function pick(anchors: Anchor[], label: string, problems: DetectionProblem[]): Anchor | undefined {
	const best = shallowest(anchors);
	if (best === undefined) return undefined;
	const dirs = [...new Set(anchors.map((anchor) => anchor.dir))];
	if (dirs.length > 1) {
		problems.push({
			code: 'several-roots',
			message: `Found ${dirs.length} ${label} (${dirs.map(show).join(', ')}). Using ${show(best.dir)}, the shallowest.`
		});
	}
	return best;
}

/** The SQL files a tree might hold a database in, largest first. */
function sqlCandidates(ctx: Ctx): File[] {
	// sql a module, theme or profile ships is its own, never the site's database
	const extensions = new Set(
		[...ctx.files.keys()]
			.filter((path) => /\.info(\.yml)?$/.test(path))
			.map((path) => path.slice(0, path.lastIndexOf('/') + 1))
	);
	const shipped = (path: string) => [...extensions].some((dir) => path.startsWith(dir));
	return [...ctx.files.values()]
		.filter((file) => /\.sql(\.gz)?$/i.test(file.path) && !shipped(file.path))
		.filter(
			(file) => !file.path.split('/').some((part) => DUMP_EXCLUDED.has(part.toLowerCase()))
		)
		.sort((a, b) => b.size - a.size || (a.path < b.path ? -1 : 1));
}

async function findDump(
	ctx: Ctx,
	blobs: BlobStore,
	problems: DetectionProblem[]
): Promise<string | undefined> {
	const candidates = sqlCandidates(ctx);
	for (const file of candidates) {
		try {
			if (await holdsCreateTable(blobs, file)) return file.path;
		} catch {
			problems.push({
				code: 'unreadable-dump',
				message: `${file.path} could not be read as SQL, so it was skipped.`
			});
		}
	}
	if (candidates.length > 0) {
		problems.push({
			code: 'dump-without-tables',
			message: 'Found SQL files, but none holds a CREATE TABLE statement.'
		});
	}
	return undefined;
}

async function plainOf(blobs: BlobStore, file: File): Promise<ReadableStream<Uint8Array> | null> {
	const stored = await blobs.get(file.digest);
	if (stored === null) return null;
	return /\.gz$/i.test(file.path)
		? stored.pipeThrough(bytePair(new DecompressionStream('gzip')))
		: stored;
}

async function holdsCreateTable(blobs: BlobStore, file: File): Promise<boolean> {
	const plain = await plainOf(blobs, file);
	if (plain === null) return false;
	const reader = plain.getReader();
	const decoder = new TextDecoder();
	let seen = 0;
	let tail = '';
	try {
		// a dump that writes no CREATE TABLE in its first 16 MiB is treated as having none
		while (seen < DUMP_SCAN_BYTES) {
			const next = await reader.read();
			if (next.done) break;
			seen += next.value.byteLength;
			const text = tail + decoder.decode(next.value, { stream: true });
			if (/create\s+table/i.test(text)) return true;
			tail = text.slice(-32);
		}
		return false;
	} finally {
		await reader.cancel();
	}
}

/** The sites of a multisite Drupal tree under the anchor, or undefined without a settings file. */
async function drupalSites(
	ctx: Ctx,
	blobs: BlobStore,
	anchorDir: string,
	problems: DetectionProblem[]
): Promise<DrupalSite[] | undefined> {
	const sitesDir = sitesDirOf(ctx, anchorDir);
	if (sitesDir === undefined) return undefined;
	const siteDirs = [
		...new Set(
			[...ctx.files.keys()]
				.map((path) => siteDirOf(path, sitesDir))
				.filter((dir): dir is string => dir !== undefined && SITE_DIR.test(dir))
		)
	];
	if (siteDirs.length === 0) return undefined;

	const named = new Map<string, string[]>();
	for (const [name, dir] of parseSitesPhp((await ctx.text(join(sitesDir, 'sites.php'))) ?? '')) {
		named.set(dir, [...(named.get(dir) ?? []), name.toLowerCase()]);
	}
	// settings paths resolve from the Drupal root, the folder above `sites`
	const root = dirname(sitesDir);
	const sites: DrupalSite[] = [];
	for (const siteDir of siteDirs) {
		const lower = siteDir.toLowerCase();
		const names = [...new Set(named.get(siteDir) ?? (siteDir.includes('.') ? [lower] : []))];
		const primary = names.includes(lower) ? lower : names[0];
		const hosts = primary === undefined ? [] : [primary, ...names.filter((n) => n !== primary)];
		const base = join(sitesDir, siteDir);
		const settings = (await ctx.text(join(base, 'settings.php'))) ?? '';
		const site: DrupalSite = { siteDir, hosts, aliases: hosts.slice(1) };
		const filesPath = join(base, 'files');
		if (hasFilesUnder(ctx, filesPath)) site.filesPath = filesPath;
		const privatePath = treeDirOf(ctx, root, settingOf(settings, 'file_private_path'));
		if (privatePath !== undefined) site.privatePath = privatePath;
		const configDir = treeDirOf(ctx, root, settingOf(settings, 'config_sync_directory'));
		if (configDir !== undefined) site.configDir = configDir;
		const databaseName = settings.match(DATABASE_NAME)?.[1];
		if (databaseName !== undefined) site.databaseName = databaseName;
		sites.push(site);
	}
	await matchDumps(ctx, blobs, sites, problems);
	return sites;
}

/** The `sites` folder under the anchor that holds a settings file or sites.php, the shallowest. */
function sitesDirOf(ctx: Ctx, anchorDir: string): string | undefined {
	const found: { dir: string }[] = [];
	for (const path of ctx.files.keys()) {
		if (BUNDLED.test(path) || (anchorDir !== '' && !path.startsWith(`${anchorDir}/`))) continue;
		const match = SITES_MARKER.exec(path);
		if (match) found.push({ dir: match[1] ?? '' });
	}
	const best = shallowest(found);
	return best === undefined ? undefined : join(best.dir, 'sites');
}

/** The folder name when `path` is `<sitesDir>/<name>/settings.php`. */
function siteDirOf(path: string, sitesDir: string): string | undefined {
	if (!path.startsWith(`${sitesDir}/`)) return undefined;
	return /^([^/]+)\/settings\.php$/.exec(path.slice(sitesDir.length + 1))?.[1];
}

function settingOf(settings: string, name: string): string | undefined {
	return settings.match(
		new RegExp(`\\$settings\\[\\s*['"]${name}['"]\\s*\\]\\s*=\\s*['"]([^'"]+)['"]`)
	)?.[1];
}

/** The tree folder a settings value names; undefined for an absolute path or an empty folder. */
function treeDirOf(ctx: Ctx, root: string, value: string | undefined): string | undefined {
	if (value === undefined || value.startsWith('/')) return undefined;
	const dir = resolveFrom(root, value);
	return dir !== undefined && hasFilesUnder(ctx, dir) ? dir : undefined;
}

/** `rel` joined onto `base` with `.` and `..` resolved; undefined when it climbs above the tree. */
function resolveFrom(base: string, rel: string): string | undefined {
	const parts = base === '' ? [] : base.split('/');
	for (const part of rel.split('/')) {
		if (part === '..') {
			if (parts.length === 0) return undefined;
			parts.pop();
		} else if (part !== '.' && part !== '') parts.push(part);
	}
	return parts.join('/');
}

function hasFilesUnder(ctx: Ctx, dir: string): boolean {
	return [...ctx.files.keys()].some((path) => path.startsWith(`${dir}/`));
}

/**
 * Gives each site the largest dump that holds tables and names its database. A dump that names no
 * site is listed as a problem when the tree has several sites, and is not guessed at.
 */
async function matchDumps(
	ctx: Ctx,
	blobs: BlobStore,
	sites: DrupalSite[],
	problems: DetectionProblem[]
): Promise<void> {
	const unmatched: string[] = [];
	for (const file of sqlCandidates(ctx)) {
		const facts = await dumpFacts(blobs, file);
		if (!facts?.holds) continue;
		const named = sites.filter((site) => site.databaseName === facts.name);
		if (named.length === 0) unmatched.push(file.path);
		for (const site of named) site.database ??= { path: file.path, bytes: file.size };
	}
	if (sites.length < 2) return;
	for (const path of unmatched) {
		problems.push({
			code: 'dump-without-site',
			message: `${path} names no site's database, so it was not matched to a site.`
		});
	}
}

async function dumpFacts(
	blobs: BlobStore,
	file: File
): Promise<{ name: string; holds: boolean } | undefined> {
	try {
		const name = await dumpDatabase(blobs, file);
		return { name, holds: await holdsCreateTable(blobs, file) };
	} catch {
		return undefined;
	}
}

/** The database a dump names in its header, else the dump's file name. */
async function dumpDatabase(blobs: BlobStore, file: File): Promise<string> {
	const head = await dumpHead(blobs, file);
	return (
		head.match(/^\s*USE\s+[`"]?([^`"\s;]+)[`"]?\s*;/im)?.[1] ??
		head.match(/^--\s*Database:\s*(\S+)/im)?.[1] ??
		head.match(/^--\s*Host:.*?\bDatabase:\s*(\S+)/im)?.[1] ??
		basename(file.path).replace(/\.sql(\.gz)?$/i, '')
	);
}

async function dumpHead(blobs: BlobStore, file: File): Promise<string> {
	const plain = await plainOf(blobs, file);
	if (plain === null) return '';
	const reader = plain.getReader();
	const decoder = new TextDecoder();
	let text = '';
	try {
		while (text.length < DUMP_HEAD_CHARS) {
			const next = await reader.read();
			if (next.done) break;
			text += decoder.decode(next.value, { stream: true });
		}
	} finally {
		await reader.cancel();
	}
	return text;
}

function filesDir(files: Map<string, File>, cms: Cms, anchorDir: string): string | undefined {
	if (cms === 'joomla') {
		const images = join(anchorDir, 'images');
		return [...files.keys()].some((path) => path.startsWith(`${images}/`)) ? images : undefined;
	}
	const pattern = FILES_DIRS[cms];
	if (pattern === undefined) return undefined;
	const found = new Set<string>();
	for (const path of files.keys()) {
		const dir = path.match(pattern)?.[1];
		if (dir !== undefined) found.add(dir);
	}
	const preferred = [...found].find((dir) => dir.endsWith('sites/default/files'));
	return preferred ?? [...found].sort()[0];
}

/**
 * The nearest composer.json above the anchor, widened to a wrapper folder when every file sits
 * under one. The wrapper widens only down to the anchor.
 */
function rootOf(anchorDir: string, files: Map<string, File>): string {
	let root = '';
	for (const candidate of ancestors(anchorDir)) {
		if (files.has(join(candidate, 'composer.json'))) {
			root = candidate;
			break;
		}
	}
	const segments = anchorDir === '' ? [] : anchorDir.split('/');
	const paths = [...files.keys()];
	for (let depth = root === '' ? 0 : root.split('/').length; depth < segments.length; depth++) {
		const next = segments.slice(0, depth + 1).join('/');
		if (!paths.every((path) => path.startsWith(`${next}/`))) break;
		root = next;
	}
	return root;
}

function ancestors(dir: string): string[] {
	const out: string[] = [];
	let current = dir;
	for (;;) {
		out.push(current);
		if (current === '') return out;
		current = dirname(current);
	}
}

function shallowest<T extends { dir: string }>(items: T[]): T | undefined {
	let best: T | undefined;
	for (const item of items) {
		if (best === undefined || depth(item.dir) < depth(best.dir)) best = item;
	}
	return best;
}

function depth(dir: string): number {
	return dir === '' ? 0 : dir.split('/').length;
}

function dirBefore(path: string, suffix: string): string | undefined {
	if (path === suffix) return '';
	if (path.endsWith(`/${suffix}`)) return path.slice(0, -suffix.length - 1);
	return undefined;
}

function joomlaVersion(source: string): string | undefined {
	const part = (name: string) =>
		source.match(new RegExp(`const ${name}_VERSION\\s*=\\s*'?(\\d+)`))?.[1];
	const major = part('MAJOR');
	const minor = part('MINOR');
	const patch = part('PATCH');
	return major === undefined || minor === undefined || patch === undefined
		? undefined
		: `${major}.${minor}.${patch}`;
}

function kindOf(type: string | undefined): Kind {
	return type === 'module' || type === 'theme' || type === 'profile' ? type : 'unknown';
}

function withVersion(anchor: Anchor, version: string | undefined): Anchor {
	return version === undefined ? anchor : { ...anchor, version };
}

function join(dir: string, name: string): string {
	return dir === '' ? name : `${dir}/${name}`;
}

function dirname(path: string): string {
	const at = path.lastIndexOf('/');
	return at < 0 ? '' : path.slice(0, at);
}

function basename(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1);
}

function relative(path: string, base: string): string {
	if (base === '') return path;
	if (path === base) return '';
	return path.slice(base.length + 1);
}

function show(dir: string): string {
	return dir === '' ? 'the tree root' : dir;
}
