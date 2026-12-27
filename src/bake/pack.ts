import { BuildsmithError } from '../core/errors';
import { isCloudKeyContent } from '../migrate/secret-patterns';
import { readBytes } from '../storage/cas';
import { lazyPack, type LazyPackEntry } from '../storage/lazy-pack';
import { overlayFiles } from './overlay';
import { STRIPPABLE, stripPhpComments } from './strip-comments';
import type { BakeInput, BakedFile } from './types';

/** The largest file the platform accepts for one asset; a bigger pack is refused. */
export const ASSET_BYTES_LIMIT = 25 * 1024 * 1024;

export interface PerFilePackOptions {
	/** Whether a tree-relative path ships; the CMS's `pack-rules.ts` decides it. */
	include: (path: string) => boolean;
	/** Modification time in milliseconds for a path. The reader skips a zero. */
	mtime?: (path: string) => number;
	limit?: number;
	/** Drops PHP comments from the packed `.php` files. `false` packs the files as written. */
	stripComments?: boolean;
}

/**
 * Writes `<name>.pf.bin` and `<name>.pf.json`: each file deflated on its own, so the reader can
 * inflate one file when PHP opens it.
 */
export async function perFilePack(
	input: BakeInput,
	name: string,
	options: PerFilePackOptions
): Promise<BakedFile[]> {
	await refuseCloudKeys(input, options.include);
	const source =
		options.stripComments === false ? input : await withoutComments(input, options.include);
	const { blob, index } = await lazyPack(source.tree, source.blobs, { include: options.include });
	const limit = options.limit ?? ASSET_BYTES_LIMIT;
	if (blob.byteLength > limit) {
		throw new BuildsmithError(
			'BudgetExhausted',
			`${name} pack is ${blob.byteLength} bytes, over the ${limit} byte asset limit`,
			{ stage: 'layout' }
		);
	}
	const entries = options.mtime ? index.map((e) => ({ ...e, m: options.mtime!(e.p) })) : index;
	return [
		{ path: `${name}.pf.bin`, bytes: blob },
		{ path: `${name}.pf.json`, bytes: new TextEncoder().encode(JSON.stringify(entries)) }
	];
}

/** The pack is served to anyone, and a cloud key file can carry any name, so its content decides. */
async function refuseCloudKeys(input: BakeInput, include: (path: string) => boolean) {
	const decoder = new TextDecoder();
	for (const entry of input.tree.entries) {
		if (!entry.digest || !include(entry.path)) continue;
		const bytes = await readBytes(input.blobs, entry.digest);
		if (bytes && isCloudKeyContent(decoder.decode(bytes))) {
			throw new BuildsmithError('PolicyDenied', `${entry.path} is a cloud key file`, {
				stage: 'transform',
				remedy: 'remove the key from the tree and read it at run time'
			});
		}
	}
}

/**
 * The tree with the comments dropped from each included PHP file; the input is left as it was.
 * @internal
 */
export async function withoutComments(
	input: BakeInput,
	include: (path: string) => boolean
): Promise<BakeInput> {
	const stripped: BakedFile[] = [];
	for (const entry of input.tree.entries) {
		if (entry.mode !== '100644' && entry.mode !== '100755') continue;
		if (!STRIPPABLE.test(entry.path) || !include(entry.path)) continue;
		const bytes = entry.digest ? await readBytes(input.blobs, entry.digest) : null;
		if (bytes === null) {
			throw new BuildsmithError('IntegrityMismatch', `${entry.path} is not in the store`, {
				stage: 'layout'
			});
		}
		stripped.push({ path: entry.path, bytes: stripPhpComments(entry.path, bytes) });
	}
	return stripped.length === 0 ? input : overlayFiles(input, stripped);
}

/** Inflates one member of a per-file pack; `null` when the index has no such path. */
export async function packMember(
	index: readonly LazyPackEntry[],
	blob: Uint8Array,
	path: string
): Promise<Uint8Array | null> {
	const entry = index.find((e) => e.p === path);
	if (!entry) return null;
	const member = blob.subarray(entry.o, entry.o + entry.c);
	if (entry.s === 1) return member;
	const stream = new Response(member as Uint8Array<ArrayBuffer>).body!.pipeThrough(
		new DecompressionStream('deflate-raw')
	);
	const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
	if (bytes.byteLength !== entry.l) {
		throw new BuildsmithError('IntegrityMismatch', `${path} inflated to the wrong length`, {
			stage: 'layout'
		});
	}
	return bytes;
}
