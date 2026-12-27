import type { BlobStore, TreeManifest } from '../core/types';

/** A pinned tree and the store that holds its file bytes. */
export interface BakeInput {
	tree: TreeManifest;
	blobs: BlobStore;
}

/** One file of a built runtime, at the path the consumer serves or mounts it from. */
export interface BakedFile {
	path: string;
	bytes: Uint8Array;
}
