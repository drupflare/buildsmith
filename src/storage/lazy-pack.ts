import { BuildsmithError } from '../core/errors';
import type { BlobStore, TreeManifest } from '../core/types';
import { readBytes } from './cas';

/** One file of a lazy pack, in the shape `@drupflare/cartridge` reads. */
export interface LazyPackEntry {
	/** Path. */
	p: string;
	/** Offset of the member in the blob. */
	o: number;
	/** Length of the member. */
	c: number;
	/** Length of the file. */
	l: number;
	/** Modification time in milliseconds. */
	m: number;
	/** Present when the member is the file as it is, not deflated. */
	s?: 1;
}

export interface LazyPack {
	blob: Uint8Array;
	index: LazyPackEntry[];
}

/**
 * Packs the files of a tree with each one compressed on its own, so an interpreter can inflate a
 * file when PHP first opens it instead of holding the whole tree. The index is what goes in
 * `<name>.pf.json` and the blob in `<name>.pf.bin`.
 */
export async function lazyPack(
	tree: TreeManifest,
	blobs: BlobStore,
	options: { include?: (path: string) => boolean; mtime?: number } = {}
): Promise<LazyPack> {
	const index: LazyPackEntry[] = [];
	const members: Uint8Array[] = [];
	let offset = 0;
	for (const entry of tree.entries) {
		if (entry.mode !== '100644' && entry.mode !== '100755') continue;
		if (options.include && !options.include(entry.path)) continue;
		const bytes = entry.digest ? await readBytes(blobs, entry.digest) : null;
		if (bytes === null) {
			throw new BuildsmithError('IntegrityMismatch', `${entry.path} is not in the store`, {
				stage: 'layout'
			});
		}
		const deflated = await deflate(bytes);
		const stored = deflated.byteLength >= bytes.byteLength;
		const member = stored ? bytes : deflated;
		index.push({
			p: entry.path,
			o: offset,
			c: member.byteLength,
			l: bytes.byteLength,
			m: options.mtime ?? 0,
			...(stored ? { s: 1 as const } : {})
		});
		members.push(member);
		offset += member.byteLength;
	}
	const blob = new Uint8Array(offset);
	for (const [i, member] of members.entries()) blob.set(member, index[i]!.o);
	return { blob, index };
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Response(bytes as Uint8Array<ArrayBuffer>).body!.pipeThrough(
		new CompressionStream('deflate-raw')
	);
	return new Uint8Array(await new Response(stream).arrayBuffer());
}
