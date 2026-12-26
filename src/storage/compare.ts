import { diffLines, type LineChange } from '@drupflare/workforce/merge';
import type { Digest } from '../core/hash';
import { sha256Hex } from '../core/hash';
import type { BlobStore } from '../core/types';
import { readBytes } from './cas';

export { diffLines, mergeText, type LineChange } from '@drupflare/workforce/merge';

/** One file of either side. A `TreeEntry` is one; so is a bare path and content hash. */
export interface ComparedEntry {
	path: string;
	/** Any content hash, as long as both sides use the same one. */
	digest?: string;
	mode?: string;
	target?: string;
	/** The content, when the caller holds it. Used by {@link diffEntry} before the blob store. */
	text?: string;
}

/** A file present in both trees whose content, mode or link target differs. */
export interface ChangedEntry<
	A extends ComparedEntry = ComparedEntry,
	B extends ComparedEntry = ComparedEntry
> {
	before: B;
	after: A;
}

/** What turns one tree into another. */
export interface TreePlan<
	A extends ComparedEntry = ComparedEntry,
	B extends ComparedEntry = ComparedEntry
> {
	/** Files to send: in the new tree only. */
	added: A[];
	/** Files to send: in both, and different. */
	changed: ChangedEntry<A, B>[];
	/** Files to delete: in the old tree only. */
	removed: B[];
	unchanged: number;
	/** Id of the new tree's covered files, from their paths, hashes, modes and targets. */
	revision: string;
	/** The same id of the old tree. A plan is stale when the live tree no longer has it. */
	baseRevision: string;
}

export interface CompareOptions {
	/** Paths the plan covers. A path it leaves out is neither sent nor deleted. */
	include?: (path: string) => boolean;
}

/**
 * Compares two trees by path and content digest, without reading any file. Each list is sorted by
 * path. A moved file is one removal and one addition.
 */
export function compareTrees<B extends ComparedEntry, A extends ComparedEntry>(
	before: readonly B[],
	after: readonly A[],
	options: CompareOptions = {}
): TreePlan<A, B> {
	const include = options.include ?? (() => true);
	const covered = <T extends ComparedEntry>(entries: readonly T[]) =>
		entries.filter((e) => include(e.path));
	const old = new Map(covered(before).map((e) => [e.path, e]));
	const plan: TreePlan<A, B> = {
		added: [],
		changed: [],
		removed: [],
		unchanged: 0,
		revision: revisionOf(covered(after)),
		baseRevision: revisionOf(covered(before))
	};
	for (const entry of covered(after)) {
		const held = old.get(entry.path);
		old.delete(entry.path);
		if (!held) plan.added.push(entry);
		else if (
			held.digest === entry.digest &&
			held.mode === entry.mode &&
			held.target === entry.target
		) {
			plan.unchanged++;
		} else plan.changed.push({ before: held, after: entry });
	}
	plan.removed = [...old.values()];
	const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	plan.added.sort((a, b) => byPath(a.path, b.path));
	plan.removed.sort((a, b) => byPath(a.path, b.path));
	plan.changed.sort((a, b) => byPath(a.after.path, b.after.path));
	return plan;
}

const byPathThen = (e: ComparedEntry) =>
	JSON.stringify([e.path, e.digest ?? null, e.mode ?? null, e.target ?? null]);

/** The id of a set of files, the same whatever order they come in. */
export function revisionOf(entries: readonly ComparedEntry[]): string {
	const lines = entries.map(byPathThen).sort().join('\n');
	return sha256Hex(new TextEncoder().encode(lines));
}

/** The number of lines a diff adds and removes. */
export function lineCounts(diff: readonly LineChange[]): { added: number; removed: number } {
	return {
		added: diff.filter((line) => line.kind === 'add').length,
		removed: diff.filter((line) => line.kind === 'remove').length
	};
}

// the line table is one cell per pair of lines, so this caps it near 32 MiB
const DIFF_CELLS = 4_000_000;

/**
 * The line diff of one changed file. Null when either side is not UTF-8 text, or when the two have
 * too many lines to compare in bounded memory; show those as changed without a diff.
 */
export async function diffEntry(
	change: ChangedEntry,
	blobs: BlobStore
): Promise<LineChange[] | null> {
	const text = async (entry: ComparedEntry): Promise<string | null> => {
		if (entry.text !== undefined) return entry.text;
		const bytes = entry.digest ? await readBytes(blobs, entry.digest as Digest) : null;
		if (!bytes || bytes.includes(0)) return null;
		try {
			return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		} catch {
			return null;
		}
	};
	const [before, after] = [await text(change.before), await text(change.after)];
	if (before === null || after === null) return null;
	if (before.split('\n').length * after.split('\n').length > DIFF_CELLS) return null;
	return diffLines(before, after);
}
