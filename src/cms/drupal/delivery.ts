/**
 * A prepared project as the files to deliver to a running site, one package at a time. Core stays
 * out, since a site serves it from its own pack.
 * @module
 */
import { parseLock } from '../../composer/lock';
import type { PreparedProject } from '../../composer/project';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { BlobStore, Host, TreeEntry } from '../../core/types';
import { storedTree } from '../../php/job';
import { readBytes } from '../../storage/cas';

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

export interface DeliveryPackage {
	name: string;
	/** Absent for a custom extension the project carries itself. */
	version?: string;
	/** The package directory, relative to the same root as its files. */
	mount: string;
	/** True when the package installs outside the web root, such as a library in `vendor`. */
	outsideWebroot: boolean;
	/** The `sites/<dir>` a package under that folder belongs to. Absent for a shared package. */
	site?: string;
	autoload: Record<string, unknown>;
	files: DeliveryFile[];
}

export interface Delivery {
	/** The `drupal/core` version the packages were resolved for. */
	core: string | undefined;
	packages: DeliveryPackage[];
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
 * and no `installed.json` throws `Unsatisfiable`.
 */
export async function preparedFromTree(
	tree: Digest,
	host: Pick<Host, 'blobs' | 'trees'>,
	options: { root?: string } = {}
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

/**
 * The packages of {@link deliveryPackages} one at a time, in the order a site takes them. A
 * package's files are read only when it is asked for.
 */
export async function* eachDeliveryPackage(
	prepared: Deliverable,
	blobs: BlobStore,
	options: DeliveryOptions = {}
): AsyncGenerator<DeliveryPackage> {
	const root = options.webroot || (options.webroot === '' ? '.' : 'web');
	const prefix = root === '.' ? '' : `${root}/`;
	const skip = options.skip ?? ((name: string) => CORE.test(name));
	const locked = new Map(
		[...prepared.lock.packages, ...prepared.lock.packagesDev].map((pkg) => [pkg.name, pkg])
	);
	const relative = (path: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : path);

	const fileOf = async (entry: TreeEntry, path = relative(entry.path)): Promise<DeliveryFile> => {
		const bytes = entry.digest ? await readBytes(blobs, entry.digest) : null;
		if (!bytes) {
			throw new BuildsmithError('IntegrityMismatch', `${entry.path} is not in the store`, {
				stage: 'publish'
			});
		}
		const text = textOf(bytes);
		const limit = (options.maxRequestBytes ?? 2 * 1024 * 1024) - ENVELOPE;
		return {
			path,
			hash: (entry.digest as string).replace(/^sha256:/, ''),
			bytes: bytes.byteLength,
			text: text !== undefined,
			...(encodedBytes(bytes, text) > limit ? { oversize: true as const } : {})
		};
	};

	const files = prepared.manifest.entries.filter((entry) => entry.mode !== '120000');
	const under = (dir: string) => files.filter((entry) => entry.path.startsWith(`${dir}/`));

	if (isLoose(files)) {
		for (const { name, dir, mount } of await looseExtensions(files, blobs)) {
			const read: DeliveryFile[] = [];
			for (const entry of dir === '' ? files : under(dir)) {
				const inside = dir === '' ? entry.path : entry.path.slice(dir.length + 1);
				read.push(await fileOf(entry, `${mount}/${inside}`));
			}
			yield { name, mount, outsideWebroot: false, autoload: {}, files: read };
		}
		return;
	}

	type Planned = Omit<DeliveryPackage, 'files'> & { entries: TreeEntry[] };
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

	for (const { entries, ...pkg } of ordered) {
		const read: DeliveryFile[] = [];
		for (const entry of entries) read.push(await fileOf(entry));
		const site = SITE.exec(pkg.mount)?.[1];
		yield { ...pkg, ...(site !== undefined && site !== 'all' ? { site } : {}), files: read };
	}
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
