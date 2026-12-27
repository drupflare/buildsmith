import { BuildsmithError } from '../core/errors';
import { hashingStream, type Digest, type HashAlgorithm } from '../core/hash';
import type { BlobStore } from '../core/types';

/** An in-memory {@link BlobStore} that reports its size and keys. */
export interface MemoryBlobStore extends BlobStore {
	/** Total stored bytes. Each blob counts once however often it was put. */
	size(): number;
	keys(): Digest[];
	delete(key: Digest): Promise<void>;
}

/**
 * Creates an in-memory blob store. `putVerified` throws `BudgetExhausted` when a new blob would take
 * stored bytes past `maxBytes`, and `IntegrityMismatch` when the content differs from `expected`;
 * a failed put stores nothing. `get` streams views of the stored bytes, so callers must not write
 * to them.
 */
export function createMemoryBlobStore(options: { maxBytes?: number } = {}): MemoryBlobStore {
	const maxBytes = options.maxBytes ?? Infinity;
	const blobs = new Map<Digest, Uint8Array>();
	let size = 0;

	return {
		async has(key) {
			return blobs.has(key);
		},
		async get(key, range) {
			const bytes = blobs.get(key);
			if (!bytes) return null;
			let view = bytes;
			if (range) {
				const end = range.offset + range.length;
				if (range.offset < 0 || range.length < 0 || end > bytes.byteLength) {
					throw new RangeError(
						`range ${range.offset}+${range.length} is outside a blob of ${bytes.byteLength} bytes`
					);
				}
				view = bytes.subarray(range.offset, end);
			}
			return new ReadableStream({
				start(controller) {
					controller.enqueue(view);
					controller.close();
				}
			});
		},
		async putVerified(expected, input, options) {
			const hashing = hashingStream(options?.algorithm ?? 'sha256');
			const reader = input.pipeThrough(hashing.stream).getReader();
			const chunks: Uint8Array[] = [];
			let total = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > maxBytes) {
					await reader.cancel();
					throw overBudget(maxBytes, total);
				}
				chunks.push(value);
			}

			const digest = hashing.digest();
			if (expected !== undefined && expected !== digest) {
				throw new BuildsmithError(
					'IntegrityMismatch',
					`expected ${expected} but the content hashes to ${digest}`,
					{
						remedy: 'fetch the content again or fix the expected digest',
						detail: { expected, actual: digest }
					}
				);
			}
			if (blobs.has(digest)) return digest;
			if (size + total > maxBytes) throw overBudget(maxBytes, size + total);

			const bytes = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				bytes.set(chunk, offset);
				offset += chunk.byteLength;
			}
			blobs.set(digest, bytes);
			size += total;
			return digest;
		},
		async delete(key) {
			const bytes = blobs.get(key);
			if (!bytes) return;
			blobs.delete(key);
			size -= bytes.byteLength;
		},
		size: () => size,
		keys: () => [...blobs.keys()]
	};
}

/** Stores bytes in a blob store and returns their digest. */
export function putBytes(
	store: BlobStore,
	bytes: Uint8Array,
	algorithm?: HashAlgorithm
): Promise<Digest> {
	if (store.putSync) return new Promise((resolve) => resolve(store.putSync!(bytes, algorithm)));
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
	return store.putVerified(undefined, stream, { algorithm });
}

/**
 * Reads a whole blob, or returns null when the store does not hold it. A blob held in one chunk is
 * returned as a view of the store's bytes, so callers must not write to it.
 */
export async function readBytes(store: BlobStore, digest: Digest): Promise<Uint8Array | null> {
	const stream = await store.get(digest);
	if (!stream) return null;
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		total += value.byteLength;
	}
	if (chunks.length === 1) return chunks[0]!;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function overBudget(limit: number, attempted: number): BuildsmithError {
	return new BuildsmithError('BudgetExhausted', `blob store limit of ${limit} bytes reached`, {
		remedy: 'raise maxBytes or remove blobs the job no longer needs',
		detail: { counter: 'bytes', limit, attempted }
	});
}
