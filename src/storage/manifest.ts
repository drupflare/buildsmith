import { canonicalJson } from '../core/canonical';
import { BuildsmithError } from '../core/errors';
import { digestOf, type Digest } from '../core/hash';
import type { TreeEntry, TreeManifest, TreeStore } from '../core/types';
import { assertLinksStayInside } from './links';

/** Paths that are relative, plain and free of NUL and backslash. Throws `PolicyDenied` otherwise. */
export function assertSafePath(path: string): void {
	const bad =
		path.includes('\\') ||
		path.includes('\0') ||
		path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');
	if (bad) {
		throw new BuildsmithError('PolicyDenied', `unsafe path ${JSON.stringify(path)}`, {
			remedy: 'use a relative path with no empty, "." or ".." segments and no backslash'
		});
	}
}

/** Returns a copy of the items sorted by the UTF-8 bytes of their paths, the order the digest uses. */
export function sortByPath<T extends { path: string }>(items: readonly T[]): T[] {
	const encoder = new TextEncoder();
	return items
		.map((item) => ({ item, key: encoder.encode(item.path) }))
		.sort((a, b) => compareBytes(a.key, b.key))
		.map(({ item }) => item);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return a.length - b.length;
}

/** Options for {@link buildManifest}. */
export interface BuildManifestOptions {
	/** `refuse` (default) rejects paths that are equal after lowercasing. */
	caseCollisions?: 'refuse' | 'allow';
}

/**
 * Sorts entries by path, checks them, and digests the result. Throws `PolicyDenied` for an unsafe
 * path, a duplicate path, or (by default) two paths equal after lowercasing.
 */
export async function buildManifest(
	entries: readonly TreeEntry[],
	options: BuildManifestOptions = {}
): Promise<TreeManifest> {
	const sorted = sortByPath(entries);
	const seen = new Set<string>();
	const lowered = new Map<string, string>();
	for (const entry of sorted) {
		assertSafePath(entry.path);
		if (seen.has(entry.path)) {
			throw new BuildsmithError(
				'PolicyDenied',
				`duplicate path ${JSON.stringify(entry.path)}`,
				{
					remedy: 'keep one entry for each path'
				}
			);
		}
		seen.add(entry.path);
		if (options.caseCollisions !== 'allow') {
			const key = entry.path.toLowerCase();
			const other = lowered.get(key);
			if (other !== undefined) {
				throw new BuildsmithError(
					'PolicyDenied',
					`${JSON.stringify(entry.path)} and ${JSON.stringify(other)} differ only by case`,
					{ remedy: 'rename one of the paths or allow case collisions' }
				);
			}
			lowered.set(key, entry.path);
		}
	}
	for (const path of seen) {
		for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
			const parent = path.slice(0, at);
			if (seen.has(parent)) {
				throw new BuildsmithError(
					'PolicyDenied',
					`${JSON.stringify(parent)} is both a file and a directory`,
					{ remedy: 'git cannot hold a file and a directory at one path' }
				);
			}
		}
	}
	assertLinksStayInside(sorted);
	return { entries: sorted, digest: manifestDigest(sorted) };
}

const encodedEntries = new WeakMap<TreeEntry, string>();
const utf8 = new TextEncoder();

/**
 * The same digest as `canonicalDigest(entries)`. Each entry's JSON is kept by object, so a commit
 * encodes only the entries it added. Entries must not be mutated after they are passed in.
 */
function manifestDigest(entries: readonly TreeEntry[]): Digest {
	const parts: string[] = [];
	for (const entry of entries) {
		let json = encodedEntries.get(entry);
		if (json === undefined) {
			json = canonicalJson(entry);
			encodedEntries.set(entry, json);
		}
		parts.push(json);
	}
	return digestOf('sha256', utf8.encode(`[${parts.join(',')}]`));
}

/** A tree store that keeps manifests in memory, keyed by their digest. */
export function createMemoryTreeStore(): TreeStore {
	const trees = new Map<Digest, TreeManifest>();
	return {
		async put(entries) {
			const manifest = await buildManifest(entries);
			trees.set(manifest.digest, manifest);
			return manifest;
		},
		async get(digest) {
			return trees.get(digest) ?? null;
		}
	};
}

/** The paths that differ between two manifests, each list sorted by path. */
export interface ManifestDiff {
	added: string[];
	removed: string[];
	/** Paths whose content, size or link target changed. */
	modified: string[];
	/** Paths whose git mode changed. */
	modeChanged: string[];
}

/**
 * Lists how `b` differs from `a`, each list sorted by path. A changed gitlink commit counts as
 * modified.
 */
export function diffManifests(a: TreeManifest, b: TreeManifest): ManifestDiff {
	const before = new Map(a.entries.map((e) => [e.path, e] as const));
	const after = new Map(b.entries.map((e) => [e.path, e] as const));
	const added: TreeEntry[] = [];
	const removed: TreeEntry[] = [];
	const modified: TreeEntry[] = [];
	const modeChanged: TreeEntry[] = [];

	for (const [path, next] of after) {
		const prev = before.get(path);
		if (!prev) {
			added.push(next);
			continue;
		}
		if (prev.mode !== next.mode) modeChanged.push(next);
		if (
			prev.digest !== next.digest ||
			prev.size !== next.size ||
			prev.target !== next.target ||
			prev.commit !== next.commit
		) {
			modified.push(next);
		}
	}
	for (const [path, prev] of before) if (!after.has(path)) removed.push(prev);

	const paths = (list: TreeEntry[]) => sortByPath(list).map((e) => e.path);
	return {
		added: paths(added),
		removed: paths(removed),
		modified: paths(modified),
		modeChanged: paths(modeChanged)
	};
}
