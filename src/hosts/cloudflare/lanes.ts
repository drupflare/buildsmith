import type { LanePool, LaneResult } from '@gmitch215/folio/workers';
import { BuildsmithError } from '../../core/errors';
import type { BlobStore, Digest, TreeEntry, TreeManifest } from '../../core/types';
import { readBytes } from '../../storage/cas';
import type { LazyPack, LazyPackEntry } from '../../storage/lazy-pack';
import { buildManifest } from '../../storage/manifest';
import type { BundleIndex } from './bake-tasks';

/** An archive already in the store, extracted under `dir`. */
export interface ExtractSpec {
	digest: Digest;
	dir: string;
}

const decoder = new TextDecoder();

export function taskId(scope: string, phase: string, index: number): string {
	return `${scope}${phase}${String(index).padStart(6, '0')}`;
}

/** The rows of one phase, in id order. A row that did not finish fails the phase. */
export function phaseRows(pool: LanePool, scope: string, phase: string): LaneResult[] {
	const prefix = `${scope}${phase}`;
	const rows = pool.results().filter((row) => row.id.startsWith(prefix));
	for (const row of rows) {
		if (row.state !== 'done') {
			throw new BuildsmithError('Unsatisfiable', `${row.id} is ${row.state}: ${row.error}`, {
				stage: 'extract'
			});
		}
	}
	return rows;
}

async function bytesOf(blobs: BlobStore, digest: Digest): Promise<Uint8Array> {
	const bytes = await readBytes(blobs, digest);
	if (!bytes) {
		throw new BuildsmithError('Unsatisfiable', `${digest} is missing from the store`, {
			stage: 'extract'
		});
	}
	return bytes;
}

/**
 * Downloads each URL on a lane and returns the digest of each body, in the order given. `scope`
 * keeps this run's task ids apart from another run on the same pool.
 */
export async function fetchOnLanes(
	pool: LanePool,
	scope: string,
	urls: readonly string[]
): Promise<Digest[]> {
	await pool.submit(
		urls.map((url, i) => ({ id: taskId(scope, 'f', i), name: 'fetch', argsJson: { url } }))
	);
	await pool.run();
	return phaseRows(pool, scope, 'f').map((row) => row.json<{ digest: Digest }>().digest);
}

/**
 * Extracts each archive on a lane and returns the tree and its lazy pack. A lane stores one bundle
 * per archive, so the coordinator reads one bundle and one index per archive. The tree and the pack
 * are what one `Vfs` over all the archives and `lazyPack` over that tree would return, except that
 * the compressed bytes of a member come from the lane's deflate.
 */
export async function extractOnLanes(
	pool: LanePool,
	blobs: BlobStore,
	scope: string,
	specs: readonly ExtractSpec[]
): Promise<{ tree: TreeManifest; pack: LazyPack }> {
	await pool.submit(
		specs.map((spec, i) => ({
			id: taskId(scope, 'x', i),
			name: 'extract',
			argsJson: { digest: spec.digest, dir: spec.dir }
		}))
	);
	await pool.run();

	const entries: TreeEntry[] = [];
	const sources = new Map<string, { bundle: Digest; entry: LazyPackEntry }>();
	for (const row of phaseRows(pool, scope, 'x')) {
		const { bundle, index } = row.json<{ bundle: Digest; index: Digest }>();
		const { entries: archived, pack } = JSON.parse(
			decoder.decode(await bytesOf(blobs, index))
		) as BundleIndex;
		entries.push(...archived);
		for (const entry of pack) sources.set(entry.p, { bundle, entry });
	}
	const tree = await buildManifest(entries);

	const index: LazyPackEntry[] = [];
	const copies = new Map<Digest, { from: number; to: number; length: number }[]>();
	let offset = 0;
	for (const entry of tree.entries) {
		if (entry.mode !== '100644' && entry.mode !== '100755') continue;
		const source = sources.get(entry.path);
		if (!source) {
			throw new BuildsmithError('Unsatisfiable', `${entry.path} has no pack member`, {
				stage: 'layout'
			});
		}
		const { bundle, entry: member } = source;
		index.push({ ...member, o: offset });
		const parts = copies.get(bundle) ?? [];
		parts.push({ from: member.o, to: offset, length: member.c });
		copies.set(bundle, parts);
		offset += member.c;
	}
	// one bundle is held at a time, so the peak is the output plus the largest bundle
	const blob = new Uint8Array(offset);
	for (const [bundle, parts] of copies) {
		const members = await bytesOf(blobs, bundle);
		for (const { from, to, length } of parts) {
			const part = members.subarray(from, from + length);
			if (part.byteLength !== length) {
				throw new BuildsmithError('Unsatisfiable', `${bundle} is shorter than its index`, {
					stage: 'layout'
				});
			}
			blob.set(part, to);
		}
	}
	return { tree, pack: { blob, index } };
}
