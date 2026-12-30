import { DRUPAL_MODULES } from '../cms/drupal/driver-modules';
import { JOOMLA_MODULES } from '../cms/joomla/driver-modules';
import { PHPBB_MODULES } from '../cms/phpbb/driver-modules';
import { WORDPRESS_MODULES } from '../cms/wordpress/driver-modules';
import { lockIndex, parseLock, type LockedPackage } from '../composer/lock';
import { BuildsmithError } from '../core/errors';
import { sha256Hex, type Digest } from '../core/hash';
import type { TreeEntry } from '../core/types';
import type { Framework } from '../frameworks/index';
import { readBytes } from '../storage/cas';
import { STRIPPABLE, stripPhpComments } from './strip-comments';
import type { BakeInput, BakedFile } from './types';

/** The three source packages the driver is packed from, each as a pinned tree. */
export interface DriverSources {
	drupflare: BakeInput;
	rom: BakeInput;
	streamHttp: BakeInput;
}

/** A CMS that mounts a driver map. */
export type DriverCms = Framework;

/** The composer packages the driver sources come from. */
export const DRIVER_PACKAGES = [
	'drupflare/drupflare',
	'drupflare/rom',
	'drupflare/stream-http'
] as const;

type SourceName = keyof DriverSources;

/**
 * One directory of a source tree, written under `mount`.
 *
 * `from` is the directory inside the source tree the row reads. `parts` names files or
 * directories under `from`; a part that starts with `.` is the mount's last segment followed by
 * that suffix. Without `parts` the whole of `from` is read. `skip` names directories under `from`
 * that are never packed.
 */
export interface ModuleRow {
	source: SourceName;
	from: string;
	mount: string;
	parts?: readonly string[];
	skip?: readonly string[];
}

const PACKED_FILE = /\.(php|yml|module|install|twig)$/;

/** @internal */
export const CMS_MODULES: Record<DriverCms, readonly ModuleRow[]> = {
	drupal: DRUPAL_MODULES,
	wordpress: WORDPRESS_MODULES,
	joomla: JOOMLA_MODULES,
	laravel: [],
	symfony: [],
	phpbb: PHPBB_MODULES
};

/** What {@link driverIdentity} reads from a driver map. */
export interface DriverIdentity {
	/** The first 16 hex digits of the sha256 of the map's bytes. */
	digest: string;
	/** Every top-level key of a packed `*.routing.yml`, sorted. */
	routes: string[];
	/** The `_permission` of each route that has one, keyed by route name. */
	routePermissions: Record<string, string>;
}

/** The version and dist of one driver package in a composer.lock. */
export interface DriverPin {
	version: string;
	dist?: LockedPackage['dist'];
}

/**
 * Packs the driver map for one CMS: every file the module set names, keyed by its path inside the
 * mounted tree, as the JSON object the runtime mounts under its Drupal, WordPress or Joomla root.
 *
 * Each source is a pinned tree, so a release passes the composer.lock versions and a development
 * build passes the latest code. Nothing here chooses between them. PHP comments are dropped from
 * the module files unless `stripComments` is `false`.
 */
export async function bakeDriver(
	sources: DriverSources,
	options: { cms: DriverCms; stripComments?: boolean }
): Promise<BakedFile[]> {
	const cms = options.cms;
	const files: Record<string, string> = {};
	for (const row of CMS_MODULES[cms]) {
		const input = sources[row.source];
		const packed = packedFiles(row, input.tree.entries);
		if (packed.length === 0) {
			throw new BuildsmithError(
				'Unsatisfiable',
				`no module files under ${row.from || '/'} in ${row.source}`,
				{
					stage: 'extract',
					remedy: 'check out the source package at the version the driver is packed from'
				}
			);
		}
		for (const { rel, digest, path } of packed) {
			files[`${row.mount}/${rel}`] = await readText(input, digest, path);
		}
	}
	if (options.stripComments !== false) {
		for (const name of Object.keys(files)) {
			if (!STRIPPABLE.test(name)) continue;
			const body = new TextEncoder().encode(files[name]!);
			files[name] = new TextDecoder().decode(stripPhpComments(name, body));
		}
	}
	const path = cms === 'drupal' ? 'driver.json' : `${cms}/driver.json`;
	return [{ path, bytes: new TextEncoder().encode(JSON.stringify(files)) }];
}

/**
 * The digest, routes and route permissions of a driver map, from the bytes {@link bakeDriver}
 * wrote. A site compares the digest to decide whether its compiled container is stale.
 */
export function driverIdentity(json: Uint8Array): DriverIdentity {
	const files = JSON.parse(new TextDecoder().decode(json)) as Record<string, string>;
	return {
		digest: sha256Hex(json).slice(0, 16),
		routes: declaredRouteNames(files),
		routePermissions: declaredRoutePermissions(files)
	};
}

/**
 * The worker's `driver-digest.ts` for a packed map, byte for byte as its generator writes it. Drupal
 * also carries the routes and their permissions.
 */
export function serialiseDriverDigest(
	{ digest, routes, routePermissions }: DriverIdentity,
	cms: DriverCms
): string {
	if (cms !== 'drupal') {
		return `/**
 * The packed driver's identity. GENERATED -- run \`bun run assets:<cms>\` after any change in a
 * sibling.
 */
export const DRIVER_DIGEST = '${digest}';
`;
	}
	return `/**
 * The packed driver's identity. GENERATED -- run \`bun run assets:drupal:driver\` after any change in a
 * sibling; \`tests/node/pack/driver-pack.spec.ts\` fails on drift.
 */
export const DRIVER_DIGEST = '${digest}';

/**
 * The route names the packed modules declare, so a site can be asked whether its router has them.
 *
 * The shipped pack listed drupflare in core.extension and carried NONE of its routes, because the
 * module was enabled into the database before those routes existed and router is a table rather
 * than a cache. The router step in RECONCILE_STEPS compares this list against a site's own rows.
 */
export const DRIVER_ROUTES: readonly string[] = [
${routes.map((route) => `\t'${route}'`).join(',\n')}
];

/**
 * The permission each packed route requires. A router row keeps the requirement it was built with,
 * so a renamed permission reaches an existing site only when the router step sees the difference.
 */
export const DRIVER_ROUTE_PERMISSIONS: Readonly<Record<string, string>> = {
${Object.entries(routePermissions)
	.map(([route, permission]) => `\t'${route}': '${permission}'`)
	.join(',\n')}
};
`;
}

/** The version and dist of each driver package in a composer.lock. */
export function driverPins(lock: string | object): Record<string, DriverPin> {
	const index = lockIndex(parseLock(lock));
	const pins: Record<string, DriverPin> = {};
	for (const name of DRIVER_PACKAGES) {
		const pkg = index.get(name);
		if (pkg === undefined) {
			throw new BuildsmithError('LockMismatch', `composer.lock has no ${name}`, {
				stage: 'resolve',
				remedy: `require ${name} and run composer update --lock`
			});
		}
		pins[name] = { version: pkg.version, dist: pkg.dist };
	}
	return pins;
}

interface PackedFile {
	rel: string;
	path: string;
	digest: Digest;
}

/** The regular files a row contributes, as paths relative to its `from`, sorted. */
function packedFiles(row: ModuleRow, entries: readonly TreeEntry[]): PackedFile[] {
	const prefix = row.from === '' ? '' : `${row.from}/`;
	const machine = row.mount.slice(row.mount.lastIndexOf('/') + 1);
	const parts = row.parts?.map((part) => (part.startsWith('.') ? `${machine}${part}` : part));
	const found: PackedFile[] = [];
	for (const entry of entries) {
		if (!entry.path.startsWith(prefix)) continue;
		const rel = entry.path.slice(prefix.length);
		if (!wanted(rel, parts)) continue;
		if (rel.startsWith('tests/') || rel.startsWith('stubs/')) continue;
		if (row.skip?.some((dir) => rel.startsWith(`${dir}/`))) continue;
		if (entry.mode === '160000') continue;
		if (entry.mode === '120000') {
			throw new BuildsmithError('UnsupportedFeature', `${entry.path} is a symlink`, {
				stage: 'extract',
				remedy: 'replace the link with the file it points at'
			});
		}
		if (entry.digest === undefined) {
			throw new BuildsmithError('IntegrityMismatch', `${entry.path} has no digest`, {
				stage: 'verify'
			});
		}
		found.push({ rel, path: entry.path, digest: entry.digest });
	}
	return found.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** A named file is taken whatever its extension; a directory contributes only packed types. */
function wanted(rel: string, parts: readonly string[] | undefined): boolean {
	if (parts === undefined) return PACKED_FILE.test(rel);
	return parts.some(
		(part) => rel === part || (rel.startsWith(`${part}/`) && PACKED_FILE.test(rel))
	);
}

async function readText(input: BakeInput, digest: Digest, path: string): Promise<string> {
	const bytes = await readBytes(input.blobs, digest);
	if (bytes === null) {
		throw new BuildsmithError('IntegrityMismatch', `the store does not hold ${path}`, {
			stage: 'fetch'
		});
	}
	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch (cause) {
		throw new BuildsmithError('UnsupportedFeature', `${path} is not UTF-8`, {
			stage: 'extract',
			cause
		});
	}
}

/** Top-level keys of each packed routing file; a routing file is a flat map. */
function declaredRouteNames(files: Record<string, string>): string[] {
	const names = new Set<string>();
	for (const [path, body] of Object.entries(files)) {
		if (!path.endsWith('.routing.yml')) continue;
		for (const line of body.split('\n')) {
			const name = /^([A-Za-z0-9_.]+):\s*$/.exec(line)?.[1];
			if (name !== undefined) names.add(name);
		}
	}
	return [...names].sort();
}

function declaredRoutePermissions(files: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [path, body] of Object.entries(files)) {
		if (!path.endsWith('.routing.yml')) continue;
		let route: string | undefined;
		for (const line of body.split('\n')) {
			const name = /^([A-Za-z0-9_.]+):\s*$/.exec(line)?.[1];
			if (name !== undefined) route = name;
			const permission = /^\s+_permission:\s*['"]?([^'"]+?)['"]?\s*$/.exec(line)?.[1];
			if (permission !== undefined && route !== undefined) out[route] = permission;
		}
	}
	return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}
