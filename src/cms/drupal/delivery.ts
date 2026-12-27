/**
 * A prepared project as the files to deliver to a running site, one package at a time. Core stays
 * out, since a site serves it from its own pack.
 * @module
 */
import { packMember } from '../../bake/pack';
import { parseLock, type ParsedLock } from '../../composer/lock';
import type { PreparedProject } from '../../composer/project';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { BlobStore, Host, TreeEntry } from '../../core/types';
import { isCloudKeyContent, isCloudKeyName } from '../../migrate/secret-patterns';
import { storedTree } from '../../php/job';
import { readBytes } from '../../storage/cas';
import type { LazyPackEntry } from '../../storage/lazy-pack';
import { stockLock } from './project/stock';

/** Something a delivery left out of a package, with what it held and why. */
export interface Omitted {
	path: string;
	files: number;
	bytes: number;
	/** `credential`: a cloud key by name or content. `unused-vendor`: an extension's own vendor/. */
	reason: 'credential' | 'unused-vendor';
}

export interface DeliveryFile {
	/** Under the web root when the package is, else under the project root. */
	path: string;
	/** sha256 hex of the file's bytes. */
	hash: string;
	bytes: number;
	/** False for bytes that are not UTF-8 text, which travel as base64. */
	text: boolean;
	/** Set when the file does not fit in one request once encoded, so it cannot be sent. */
	oversize?: true;
}

/** A file of a package before its bytes are read. */
export interface DeliveryEntry {
	/** The path the delivered file takes, the same as {@link DeliveryFile.path}. */
	path: string;
	/** Key of the content in the {@link BlobStore}. */
	digest: Digest;
	size: number;
}

export interface DeliveryPackage {
	name: string;
	/** The name the site's `/modify` route takes for this package. */
	modifyName: string;
	/** Absent for a custom extension the project carries itself. */
	version?: string;
	/** The package directory, relative to the same root as its files. */
	mount: string;
	/** True when the package installs outside the web root, such as a library in `vendor`. */
	outsideWebroot: boolean;
	/** The `sites/<dir>` a package under that folder belongs to. Absent for a shared package. */
	site?: string;
	autoload: Record<string, unknown>;
	/** What was left out of the package, so the caller can report it. */
	omitted: Omitted[];
	files: DeliveryFile[];
}

/** A package as {@link listDeliveryPackages} reports it: its files named, none of them read. */
export type ListedPackage = Omit<DeliveryPackage, 'files'> & { entries: DeliveryEntry[] };

export interface Delivery {
	/** The `drupal/core` version the packages were resolved for. */
	core: string | undefined;
	packages: DeliveryPackage[];
}

/**
 * The name the site's `/modify` route takes: the short name for a module, theme or profile, else
 * `vendor__name`. A package with no vendor keeps its name.
 */
export function modifyNameOf(name: string, mount: string): string {
	const [vendor, short] = name.split('/') as [string, string | undefined];
	if (short === undefined) return name;
	return /^(modules|themes|profiles)\//.test(mount) ? short : `${vendor}__${short}`;
}

/**
 * The packages a runtime built from `lock` already carries, with their versions, for a delivery to
 * leave out. Pass the lock of the release the site runs; the default is the stock project's.
 */
export function runtimePackages(lock: ParsedLock = stockLock()): ReadonlyMap<string, string> {
	return new Map(lock.packages.map((pkg) => [pkg.name, pkg.version]));
}

/**
 * {@link runtimePackages} of a release, read from the `composer.lock` its code pack carries, so a
 * consumer needs no copy of the worker's source. Takes the parsed `core.pf.json` and the bytes of
 * `core.pf.bin`.
 */
export async function packedRuntimePackages(
	index: readonly LazyPackEntry[],
	blob: Uint8Array
): Promise<ReadonlyMap<string, string>> {
	const lock = await packMember(index, blob, 'composer.lock');
	if (!lock) {
		throw new BuildsmithError('Unsatisfiable', 'the code pack has no composer.lock', {
			stage: 'resolve',
			remedy: "pass the release's composer.lock to runtimePackages"
		});
	}
	return runtimePackages(parseLock(new TextDecoder().decode(lock)));
}

export interface DeliveryOptions {
	/** Web root relative to the project, `.` when the project is the web root. Default `web`. */
	webroot?: string;
	/** Packages left out. Default: `drupal/core` and its `drupal/core-*` companions. */
	skip?: (name: string) => boolean;
	/** The largest request the site takes. Default 2 MiB. */
	maxRequestBytes?: number;
}

// room for the request envelope and the blob's hash and field names
const ENVELOPE = 1024;

const CORE = /^drupal\/core(?:-.+)?$/;
// directories no locked package owns: the project's own extensions and fetched front-end libraries,
// and a site's own extensions and libraries under sites/<dir> (sites/all is shared)
const UNLOCKED =
	/^(?:(?:modules|themes|profiles)\/custom|libraries)\/[^/]+|^sites\/[^/]+\/(?:(?:modules|themes)\/(?:custom|contrib)|(?:modules|themes)|libraries)\/[^/]+/;
const SITE = /^sites\/([^/]+)\//;
// an extension outside core, by the info file that makes it one
const EXTENSION = /^((?:modules|themes|profiles)\/(?:[^/]+\/)*?[^/]+)\/[^/]+\.info\.yml$/;
// the autoload keys a site accepts
const AUTOLOAD = ['psr-4', 'psr-0', 'classmap', 'files'];

function autoloadOf(rules: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(rules).filter(([key]) => AUTOLOAD.includes(key)));
}

function textOf(bytes: Uint8Array): string | undefined {
	if (bytes.includes(0)) return undefined;
	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

// what the file weighs on the wire: escaped JSON for text, base64 otherwise
function encodedBytes(bytes: Uint8Array, text: string | undefined): number {
	if (text === undefined) return 4 * Math.ceil(bytes.byteLength / 3);
	return new TextEncoder().encode(JSON.stringify(text)).byteLength;
}

// a package after the packages it requires, libraries in vendor first
function inOrder<T extends { name: string; outsideWebroot: boolean }>(
	packages: T[],
	requires: (name: string) => string[]
): T[] {
	const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
	const seen = new Set<string>();
	const out: T[] = [];
	const visit = (pkg: T) => {
		if (seen.has(pkg.name)) return;
		seen.add(pkg.name);
		for (const name of requires(pkg.name)) {
			const dependency = byName.get(name);
			if (dependency) visit(dependency);
		}
		out.push(pkg);
	};
	const vendorFirst = [...packages].sort(
		(a, b) => Number(b.outsideWebroot) - Number(a.outsideWebroot)
	);
	for (const pkg of vendorFirst) visit(pkg);
	return out;
}

/** What {@link deliveryPackages} reads of a prepared project. */
export interface Deliverable extends Pick<PreparedProject, 'manifest' | 'lock'> {
	selected: readonly { name: string; version: string; installPath: string }[];
}

// an info file at the top, or one folder down, with no core beside it: extensions uploaded alone
const TOP_INFO = /^(?:[^/]+\/)?[^/]+\.info(?:\.yml)?$/;
const CORE_FILE =
	/(?:^|\/)(?:core\/(?:core\.services\.yml|lib\/Drupal\.php)|includes\/bootstrap\.inc)$/;
// drupal 7 names its info file without .yml
const INFO = /^(?:(.*)\/)?([^/]+)\.info(?:\.yml)?$/;

const isLoose = (entries: readonly TreeEntry[]) =>
	entries.some((e) => TOP_INFO.test(e.path)) && !entries.some((e) => CORE_FILE.test(e.path));

/**
 * The same shape for a tree left in the store, such as `receipt.tree` after a run: the lock from
 * its `composer.lock` and the install paths from Composer's `installed.json`. `root` is the folder
 * the project sits under, as an inspection reports it. A tree with no `composer.lock` has no
 * locked packages, and neither do modules and themes uploaded on their own. A project with a lock
 * and no `installed.json` throws `Unsatisfiable`; with `allowUninstalled` it keeps the lock and
 * selects nothing, so only custom and hand-unpacked extensions are delivered.
 */
export async function preparedFromTree(
	tree: Digest,
	host: Pick<Host, 'blobs' | 'trees'>,
	options: { root?: string; allowUninstalled?: boolean } = {}
): Promise<Deliverable> {
	const stored = await storedTree(host, { digest: tree });
	const under = options.root ? `${options.root}/` : '';
	const manifest = {
		...stored,
		entries: stored.entries
			.filter((entry) => entry.path.startsWith(under))
			.map((entry) => ({ ...entry, path: entry.path.slice(under.length) }))
	};
	const installed = manifest.entries.find((e) => e.path.endsWith('/composer/installed.json'));
	const locked = manifest.entries.some((e) => e.path === 'composer.lock');
	const none = parseLock({ 'content-hash': '', packages: [], 'packages-dev': [] });
	if ((!locked && !installed) || (!installed && isLoose(manifest.entries))) {
		return { manifest, lock: none, selected: [] };
	}
	const text = async (path: string) => {
		const digest = manifest.entries.find((e) => e.path === path)?.digest;
		const bytes = digest ? await readBytes(host.blobs, digest) : null;
		if (bytes === null) {
			throw new BuildsmithError('Unsatisfiable', `the tree has no ${path}`, {
				stage: 'publish',
				remedy: 'pass the tree of a Composer install'
			});
		}
		return new TextDecoder().decode(bytes);
	};
	if (!installed && options.allowUninstalled) {
		return { manifest, lock: parseLock(await text('composer.lock')), selected: [] };
	}
	const { packages } = JSON.parse(
		await text(installed?.path ?? 'vendor/composer/installed.json')
	) as { packages: { name: string; version: string; 'install-path'?: string | null }[] };
	const from = installed!.path.split('/').slice(0, -1);
	const selected = packages.flatMap((pkg) => {
		if (!pkg['install-path']) return [];
		const at = [...from];
		for (const part of pkg['install-path'].split('/')) {
			if (part === '..') at.pop();
			else if (part !== '.' && part !== '') at.push(part);
		}
		return [{ name: pkg.name, version: pkg.version, installPath: at.join('/') }];
	});
	const lock = locked ? parseLock(await text('composer.lock')) : none;
	return { manifest, lock, selected };
}

/** Splits a prepared tree into the packages and custom extensions a site can take. */
export async function deliveryPackages(
	prepared: Deliverable,
	blobs: BlobStore,
	options: DeliveryOptions = {}
): Promise<Delivery> {
	const packages: DeliveryPackage[] = [];
	for await (const pkg of eachDeliveryPackage(prepared, blobs, options)) packages.push(pkg);
	const core = prepared.selected.find((pkg) => pkg.name === 'drupal/core')?.version;
	return { core, packages };
}

/** Reads one listed file and reports what a site needs to know before it is sent. */
export async function deliveryFile(
	blobs: BlobStore,
	entry: DeliveryEntry,
	options: Pick<DeliveryOptions, 'maxRequestBytes'> = {}
): Promise<DeliveryFile> {
	const bytes = await entryBytes(blobs, entry);
	return fileOf(entry, bytes, textOf(bytes), options);
}

async function entryBytes(blobs: BlobStore, entry: DeliveryEntry): Promise<Uint8Array> {
	const bytes = await readBytes(blobs, entry.digest);
	if (!bytes) {
		throw new BuildsmithError('IntegrityMismatch', `${entry.path} is not in the store`, {
			stage: 'publish'
		});
	}
	return bytes;
}

function fileOf(
	entry: DeliveryEntry,
	bytes: Uint8Array,
	text: string | undefined,
	options: Pick<DeliveryOptions, 'maxRequestBytes'>
): DeliveryFile {
	const limit = (options.maxRequestBytes ?? 2 * 1024 * 1024) - ENVELOPE;
	return {
		path: entry.path,
		hash: entry.digest.replace(/^sha256:/, ''),
		bytes: bytes.byteLength,
		text: text !== undefined,
		...(encodedBytes(bytes, text) > limit ? { oversize: true as const } : {})
	};
}

/**
 * The packages of {@link deliveryPackages} one at a time, in the order a site takes them. A
 * package's files are read only when it is asked for.
 */
export async function* eachDeliveryPackage(
	prepared: Deliverable,
	blobs: BlobStore,
	options: DeliveryOptions = {}
): AsyncGenerator<DeliveryPackage> {
	const { packages } = await listDeliveryPackages(prepared, blobs, options);
	for (const { entries, ...pkg } of packages) {
		const files: DeliveryFile[] = [];
		for (const entry of entries) {
			const bytes = await entryBytes(blobs, entry);
			files.push(fileOf(entry, bytes, textOf(bytes), options));
		}
		yield { ...pkg, files };
	}
}

// a cloud key is a few kilobytes, so a larger JSON file is not read just to look for one
const KEY_FILE_BYTES = 64 * 1024;

function omittedFile(entry: DeliveryEntry, reason: Omitted['reason']): Omitted {
	return { path: entry.path, files: 1, bytes: entry.size, reason };
}

/**
 * The packages of a delivery with each file named and none read, so a job can plan its steps and
 * then read one file at a time with {@link deliveryFile}. Only an upload of loose extensions reads
 * anything, their info files.
 */
export async function listDeliveryPackages(
	prepared: Deliverable,
	blobs: BlobStore,
	options: DeliveryOptions = {}
): Promise<{ core: string | undefined; packages: ListedPackage[] }> {
	const root = options.webroot || (options.webroot === '' ? '.' : 'web');
	const prefix = root === '.' ? '' : `${root}/`;
	const skip = options.skip ?? ((name: string) => CORE.test(name));
	const locked = new Map(
		[...prepared.lock.packages, ...prepared.lock.packagesDev].map((pkg) => [pkg.name, pkg])
	);
	const relative = (path: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : path);
	const core = prepared.selected.find((pkg) => pkg.name === 'drupal/core')?.version;

	const entryOf = (entry: TreeEntry, path = relative(entry.path)): DeliveryEntry => {
		if (!entry.digest) {
			throw new BuildsmithError('IntegrityMismatch', `${entry.path} is not in the store`, {
				stage: 'publish'
			});
		}
		return { path, digest: entry.digest, size: entry.size };
	};

	const files = prepared.manifest.entries.filter((entry) => entry.mode !== '120000');
	const under = (dir: string) => files.filter((entry) => entry.path.startsWith(`${dir}/`));

	if (isLoose(files)) {
		const listed: ListedPackage[] = [];
		for (const { name, dir, mount } of await looseExtensions(files, blobs)) {
			const entries = (dir === '' ? files : under(dir)).map((entry) => {
				const inside = dir === '' ? entry.path : entry.path.slice(dir.length + 1);
				return entryOf(entry, `${mount}/${inside}`);
			});
			listed.push({
				name,
				modifyName: modifyNameOf(name, mount),
				mount,
				outsideWebroot: false,
				autoload: {},
				...(await settled(mount, entries, blobs, true))
			});
		}
		return { core, packages: listed };
	}

	type Planned = Omit<ListedPackage, 'entries' | 'modifyName' | 'omitted'> & {
		entries: TreeEntry[];
	};
	const planned: Planned[] = [];
	const taken: string[] = [];
	for (const { name, version, installPath } of prepared.selected) {
		taken.push(installPath);
		if (skip(name)) continue;
		const entries = under(installPath);
		if (entries.length === 0) continue;
		planned.push({
			name,
			version,
			mount: relative(installPath),
			outsideWebroot: prefix !== '' && !installPath.startsWith(prefix),
			autoload: autoloadOf((locked.get(name)?.autoload ?? {}) as Record<string, unknown>),
			entries
		});
	}
	const ordered = inOrder(planned, (name) => Object.keys(locked.get(name)?.require ?? {}));

	// what no locked package owns: custom code, libraries and extensions unpacked by hand
	const found = new Set<string>();
	for (const entry of files) {
		if (!entry.path.startsWith(prefix)) continue;
		const path = entry.path.slice(prefix.length);
		const mount = UNLOCKED.exec(path)?.[0] ?? EXTENSION.exec(path)?.[1];
		if (mount && !taken.some((dir) => `${prefix}${mount}/`.startsWith(`${dir}/`))) {
			found.add(mount);
		}
	}
	// a submodule travels with the extension that holds it
	const mounts = [...found].filter(
		(mount) => ![...found].some((other) => mount.startsWith(`${other}/`))
	);
	for (const mount of mounts.sort()) {
		ordered.push({
			name: /(?:^|\/)libraries\//.test(mount)
				? mount
				: mount.slice(mount.lastIndexOf('/') + 1),
			mount,
			outsideWebroot: false,
			autoload: {},
			entries: under(`${prefix}${mount}`)
		});
	}

	const listed: ListedPackage[] = [];
	for (const { entries, ...pkg } of ordered) {
		const site = SITE.exec(pkg.mount)?.[1];
		listed.push({
			...pkg,
			modifyName: modifyNameOf(pkg.name, pkg.mount),
			...(site !== undefined && site !== 'all' ? { site } : {}),
			...(await settled(
				pkg.mount,
				entries.map((entry) => entryOf(entry)),
				blobs,
				!pkg.outsideWebroot
			))
		});
	}
	return { core, packages: listed };
}

/**
 * The entries of one package a site takes. A cloud key by name is left out, and so is the package's
 * own vendor/ when `mayPrune` and nothing of the package needs it.
 */
async function settled(
	mount: string,
	entries: DeliveryEntry[],
	blobs: BlobStore,
	mayPrune: boolean
): Promise<Pick<ListedPackage, 'entries' | 'omitted'>> {
	const omitted: Omitted[] = [];
	// a caller may plan from this list and read one file at a time, so a key is caught here
	const keys = await Promise.all(
		entries.map(async (entry) => {
			if (isCloudKeyName(entry.path.slice(entry.path.lastIndexOf('/') + 1))) return true;
			if (!/\.json$/i.test(entry.path) || entry.size > KEY_FILE_BYTES) return false;
			const text = textOf(await entryBytes(blobs, entry));
			return text !== undefined && isCloudKeyContent(text);
		})
	);
	let kept = entries.filter((entry, at) => {
		if (!keys[at]) return true;
		omitted.push(omittedFile(entry, 'credential'));
		return false;
	});
	const vendor = mayPrune ? await unusedVendor(mount, kept, blobs) : [];
	if (vendor.length > 0) {
		omitted.push({
			path: `${mount}/vendor`,
			files: vendor.length,
			bytes: vendor.reduce((sum, entry) => sum + entry.size, 0),
			reason: 'unused-vendor'
		});
		const dropped = new Set(vendor.map((entry) => entry.path));
		kept = kept.filter((entry) => !dropped.has(entry.path));
	}
	return { entries: kept, omitted };
}

const PHP_FILE = /\.(?:php|module|inc|install|theme|profile|engine)$/i;
// a path to a vendor directory, as in '/vendor/autoload.php' or "vendor"
const VENDOR_REF = /vendor(?=[\/'"])/;

/**
 * The entries under an extension's own vendor/ when nothing of the extension needs them. No PHP
 * file outside vendor/ and tests/ names vendor, and the non-dev autoload of its composer.json does
 * not point into it. Anything unreadable keeps the directory.
 */
async function unusedVendor(
	mount: string,
	entries: readonly DeliveryEntry[],
	blobs: BlobStore
): Promise<DeliveryEntry[]> {
	const root = `${mount}/`;
	const vendor = entries.filter((entry) => entry.path.startsWith(`${root}vendor/`));
	if (vendor.length === 0) return [];
	const composer = entries.find((entry) => entry.path === `${root}composer.json`);
	if (composer) {
		const raw = textOf(await entryBytes(blobs, composer));
		if (raw === undefined) return [];
		let autoload: unknown;
		try {
			autoload = (JSON.parse(raw) as { autoload?: unknown }).autoload;
		} catch {
			return [];
		}
		if (pointsInto(autoload, 'vendor')) return [];
	}
	for (const entry of entries) {
		const rel = entry.path.slice(root.length);
		if (!PHP_FILE.test(entry.path) || rel.startsWith('vendor/') || rel.startsWith('tests/')) {
			continue;
		}
		const text = textOf(await entryBytes(blobs, entry));
		if (text === undefined || VENDOR_REF.test(text)) return [];
	}
	return vendor;
}

/** Whether a path an autoload rule names is `dir` or under it. Keys are namespaces, not paths. */
function pointsInto(rules: unknown, dir: string): boolean {
	if (typeof rules === 'string') {
		const path = rules.replace(/^\.?\//, '');
		return path === dir || path.startsWith(`${dir}/`);
	}
	if (Array.isArray(rules)) return rules.some((rule) => pointsInto(rule, dir));
	if (rules !== null && typeof rules === 'object') {
		return Object.values(rules).some((rule) => pointsInto(rule, dir));
	}
	return false;
}

/**
 * The topmost extensions of an upload with no site around it, each mounted by its info file's type.
 * A submodule or a test module travels with the extension that holds it.
 */
async function looseExtensions(
	files: readonly TreeEntry[],
	blobs: BlobStore
): Promise<{ name: string; dir: string; mount: string }[]> {
	const found = new Map<string, { name: string; entry: TreeEntry }>();
	for (const entry of files) {
		const match = INFO.exec(entry.path);
		if (!match || /(?:^|\/)(?:vendor|node_modules)\//.test(entry.path)) continue;
		const [, dir = '', name = ''] = match;
		// the info file named like its folder is the extension; others sit beside it
		const held = found.get(dir);
		// an info.yml beside a leftover drupal 7 info file wins
		if (!held || (dir.endsWith(name) && !held.entry.path.endsWith('.yml'))) {
			found.set(dir, { name, entry });
		}
	}
	const dirs = [...found.keys()].sort();
	const top = dirs.filter(
		(dir) =>
			!dirs.some((other) => other !== dir && (other === '' || dir.startsWith(`${other}/`)))
	);
	const paths = new Set(files.map((entry) => entry.path));
	const out: { name: string; dir: string; mount: string }[] = [];
	for (const dir of top) {
		const { name, entry } = found.get(dir)!;
		const stem = `${dir === '' ? '' : `${dir}/`}${name}`;
		let type: string | undefined;
		if (entry.path.endsWith('.yml')) {
			const bytes = entry.digest ? await readBytes(blobs, entry.digest) : null;
			type = /^type:\s*['"]?(theme|profile)\b/m.exec(bytes ? (textOf(bytes) ?? '') : '')?.[1];
		} else if (!paths.has(`${stem}.module`)) {
			// a drupal 7 info file has no type, so the files beside it say what it is
			type = paths.has(`${stem}.profile`) ? 'profile' : 'theme';
		}
		out.push({ name, dir, mount: `${type ?? 'module'}s/custom/${name}` });
	}
	return out;
}
