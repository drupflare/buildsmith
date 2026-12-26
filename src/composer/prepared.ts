import { canonicalDigest } from '../core/canonical';
import { digestOf, type Digest } from '../core/hash';
import type { BlobStore, Policy, TreeManifest } from '../core/types';
import { buildManifest } from '../storage/manifest';
import {
	installerLayout,
	installLock,
	planInstalls,
	type InstallOptions,
	type InstallResult
} from './install';
import { binLinks, installPath } from './installers';
import type { LockedPackage, ParsedLock } from './lock';
import type { PatchSet, PatchSpec } from './patches';

/** Bump when install output changes for the same inputs. Part of every key. */
export const PREPARED_TRANSFORM_VERSION = 1;

/** A patch with the digest of its bytes when it is a project file. */
export interface PatchFingerprint extends PatchSpec {
	content?: Digest;
}

export type PatchFingerprints = Map<string, PatchFingerprint[]>;

export interface PreparedKeyInputs {
	lock: ParsedLock;
	composerJson: Record<string, unknown>;
	dev?: boolean;
	patches: PatchFingerprints;
	policy: Pick<Policy, 'patches'>;
	/** Digest of the tree the install builds on. */
	base?: Digest;
}

/** One installed package as a prepared record keeps it. */
export interface PreparedPackage {
	installPath: string;
	/** Digest of the lock entry, the install path and the patches. */
	identity: Digest;
	/** Project paths of the bin links the package wrote. */
	bins: string[];
}

/** A finished install, kept so a later run can reuse it. */
export interface PreparedRecord {
	key: Digest;
	manifest: TreeManifest;
	result: Omit<InstallResult, 'manifest' | 'stats'>;
	/** Installed packages by name. */
	packages: Map<string, PreparedPackage>;
}

/** Maps a key to the record of the install it names. */
export interface PreparedStore {
	get(key: Digest): Promise<PreparedRecord | undefined>;
	put(key: Digest, record: PreparedRecord): Promise<void>;
}

export interface PreparedOptions extends InstallOptions {
	store: PreparedStore;
	/** The record of an earlier run of this project. Unchanged packages are reused from it. */
	previous?: PreparedRecord;
}

export interface PreparedInstall extends InstallResult {
	record: PreparedRecord;
	/** `hit` returns a stored tree, `delta` reuses unchanged packages, `full` installs everything. */
	mode: 'hit' | 'delta' | 'full';
}

interface Planned {
	pkg: LockedPackage;
	dir: string;
	bins: string[];
	identity: Digest;
}

/** A store that keeps records in memory. */
export function createMemoryPreparedStore(): PreparedStore {
	const records = new Map<Digest, PreparedRecord>();
	return {
		async get(key) {
			return records.get(key);
		},
		async put(key, record) {
			records.set(key, record);
		}
	};
}

/** Digests the project patch files a set names. A file that cannot be read gets no digest. */
export async function fingerprintPatches(
	patches: PatchSet,
	read?: InstallOptions['patchSources']
): Promise<PatchFingerprints> {
	const out: PatchFingerprints = new Map();
	for (const [name, specs] of patches) {
		out.set(
			name,
			await Promise.all(
				specs.map(async (spec) => ({ ...spec, content: await contentOf(spec.url, read) }))
			)
		);
	}
	return out;
}

/** The key of a prepared tree: the lock, the layout, the patches and the policy that changes them. */
export function preparedKey(inputs: PreparedKeyInputs): Digest {
	const { lock, composerJson, dev = false, patches, policy, base } = inputs;
	return canonicalDigest({
		version: PREPARED_TRANSFORM_VERSION,
		packages: lock.packages.map((pkg) => pkg.raw),
		packagesDev: lock.packagesDev.map((pkg) => pkg.raw),
		platform: [lock.platform, lock.platformDev],
		dev,
		layout: { config: composerJson.config, extra: composerJson.extra },
		base,
		patches: Object.fromEntries(patches),
		patchPolicy: {
			mode: policy.patches?.mode,
			onFailure: policy.patches?.onFailure,
			skipPackages: [...(policy.patches?.skipPackages ?? [])].sort()
		}
	});
}

/**
 * Installs a lock with the most reuse it can. An exact key hit returns the stored tree and makes no
 * request. With `previous`, packages whose identity is unchanged keep their files and only added or
 * changed packages are fetched. Otherwise it is a full `installLock`. The manifest is the same in
 * every case.
 */
export async function installPrepared(options: PreparedOptions): Promise<PreparedInstall> {
	const { store, previous, ...install } = options;
	const { lock, composerJson: root, host } = install;
	const dev = install.dev === true;
	const patches = await fingerprintPatches(install.patches ?? new Map(), install.patchSources);
	const key = preparedKey({
		lock,
		composerJson: root,
		dev,
		patches,
		policy: install.policy,
		base: install.base?.digest
	});

	const hit = await store.get(key);
	if (hit && (await blobsPresent(hit.manifest, host.blobs))) {
		return {
			...hit.result,
			manifest: hit.manifest,
			stats: { requests: 0, bytes: 0, reused: 0, extracted: 0, files: 0 },
			record: hit,
			mode: 'hit'
		};
	}

	const layout = installerLayout(lock, dev);
	const planned: Planned[] = planInstalls(lock, install).installs.map(({ pkg, dev: inDev }) => {
		const dir = installPath(pkg, root, layout);
		return {
			pkg,
			dir,
			bins: binLinks(pkg, root, layout).map((bin) => bin.link),
			identity: canonicalDigest({
				pkg: pkg.raw,
				dev: inDev,
				installPath: dir,
				patches: patches.get(pkg.name) ?? []
			})
		};
	});

	const reuse =
		previous && !install.base && (await blobsPresent(previous.manifest, host.blobs))
			? await reuseFrom(previous, planned)
			: undefined;
	const knownIn = new Map([...(previous?.result.known ?? []), ...(install.known ?? [])]);
	const fresh = await installLock({
		...install,
		known: knownIn,
		...(reuse
			? {
					base: reuse.base,
					only: new Set(
						planned
							.filter((p) => !reuse.unchanged.has(p.pkg.name))
							.map((p) => p.pkg.name)
					)
				}
			: {})
	});

	const unchanged = reuse?.unchanged ?? new Set<string>();
	const priorResult = reuse ? previous?.result : undefined;
	const bySelected = new Map(
		[
			...(priorResult?.selected.filter((s) => unchanged.has(s.name)) ?? []),
			...fresh.selected
		].map((s) => [s.name, s] as const)
	);
	const packages = new Map<string, PreparedPackage>();
	for (const p of planned) {
		const name = p.pkg.name;
		const prior = unchanged.has(name) ? previous?.packages.get(name) : undefined;
		packages.set(name, prior ?? { installPath: p.dir, identity: p.identity, bins: p.bins });
	}

	const record: PreparedRecord = {
		key,
		manifest: fresh.manifest,
		result: {
			selected: planned.flatMap((p) => bySelected.get(p.pkg.name) ?? []),
			skipped: fresh.skipped,
			requiresExecution: fresh.requiresExecution,
			patches: [
				...(priorResult?.patches.filter((p) => unchanged.has(p.package)) ?? []),
				...fresh.patches
			],
			known: new Map([...knownIn, ...fresh.known])
		},
		packages
	};
	await store.put(key, record);
	return {
		...record.result,
		manifest: fresh.manifest,
		stats: fresh.stats,
		record,
		mode: reuse ? 'delta' : 'full'
	};
}

/**
 * The base tree with the packages that changed or went away removed, and the names of the packages
 * that stay. Undefined when a changed package would land on a kept one; a clean install refuses that.
 */
async function reuseFrom(
	previous: PreparedRecord,
	planned: Planned[]
): Promise<{ base: TreeManifest; unchanged: Set<string> } | undefined> {
	const unchanged = new Set(
		planned
			.filter((p) => previous.packages.get(p.pkg.name)?.identity === p.identity)
			.map((p) => p.pkg.name)
	);
	const kept = planned.filter((p) => unchanged.has(p.pkg.name));
	const gone = [...previous.packages]
		.filter(([name]) => !unchanged.has(name))
		.map(([, old]) => old);
	const moved = [
		...planned
			.filter((p) => !unchanged.has(p.pkg.name))
			.map((p) => ({ dir: p.dir, bins: p.bins })),
		...gone.map((old) => ({ dir: old.installPath, bins: old.bins }))
	];
	const collide = moved.some((m) =>
		kept.some((k) => overlaps(m.dir, k.dir) || m.bins.some((bin) => k.bins.includes(bin)))
	);
	if (collide) return undefined;

	const dirs = gone.map((old) => `${old.installPath}/`);
	const bins = new Set(gone.flatMap((old) => old.bins));
	const entries = previous.manifest.entries.filter(
		(e) => !bins.has(e.path) && !dirs.some((dir) => e.path.startsWith(dir))
	);
	return { base: await buildManifest(entries), unchanged };
}

async function contentOf(
	url: string,
	read: InstallOptions['patchSources']
): Promise<Digest | undefined> {
	if (!url.startsWith('local:') || !read) return undefined;
	// a missing file gets no digest, so the key misses and the install reports the file
	try {
		return digestOf('sha256', await read(url.slice('local:'.length)));
	} catch {
		return undefined;
	}
}

async function blobsPresent(manifest: TreeManifest, blobs: BlobStore): Promise<boolean> {
	for (const entry of manifest.entries) {
		if (entry.digest && !(await blobs.has(entry.digest))) return false;
	}
	return true;
}

const overlaps = (a: string, b: string) =>
	a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
