import { parseDigest, type Digest } from '../../core/hash';
import type { BlobStore } from '../../core/types';
import { BUFFERED_BLOB_LIMIT, bufferVerified } from '../../storage/blob-helpers';

/** The part of an R2 bucket this store uses. An R2 bucket satisfies it. */
export interface R2BucketLike {
	head(key: string): Promise<{ size: number } | null>;
	get(
		key: string,
		options?: { range?: { offset: number; length: number } }
	): Promise<{ body: ReadableStream<Uint8Array> } | null>;
	put(key: string, value: Uint8Array): Promise<unknown>;
	delete(key: string): Promise<unknown>;
}

/**
 * A blob store in an R2 bucket. Keys are `<prefix><algorithm>/<2 hex>/<rest>`. The key depends on
 * the digest, so each blob is read whole before the put; blobs over 256 MiB are refused.
 */
export function createR2BlobStore(
	bucket: R2BucketLike,
	options: {
		prefix?: string;
		/** @internal lowers the buffer limit, so a test need not allocate 256 MiB */
		maxBytes?: number;
	} = {}
): BlobStore {
	const prefix = options.prefix ?? '';
	const maxBytes = options.maxBytes ?? BUFFERED_BLOB_LIMIT;
	const keyOf = (digest: Digest) => {
		const { algorithm, hex } = parseDigest(digest);
		return `${prefix}${algorithm}/${hex.slice(0, 2)}/${hex.slice(2)}`;
	};

	return {
		async has(key) {
			return (await bucket.head(keyOf(key))) !== null;
		},
		async get(key, range) {
			const name = keyOf(key);
			const head = await bucket.head(name);
			if (!head) return null;
			if (
				range &&
				(range.offset < 0 || range.length < 0 || range.offset + range.length > head.size)
			) {
				throw new RangeError(
					`range ${range.offset}+${range.length} is outside a blob of ${head.size} bytes`
				);
			}
			const object = await bucket.get(name, range ? { range } : undefined);
			return object?.body ?? null;
		},
		async putVerified(expected, input, options) {
			const { digest, bytes } = await bufferVerified(
				expected,
				input,
				options?.algorithm ?? 'sha256',
				maxBytes
			);
			if ((await bucket.head(keyOf(digest))) === null) await bucket.put(keyOf(digest), bytes);
			return digest;
		},
		async delete(key) {
			await bucket.delete(keyOf(key));
		}
	};
}
