import { canonicalJson } from '../core/canonical';
import { BuildsmithError } from '../core/errors';
import { hashingStream, type Digest, type HashAlgorithm } from '../core/hash';
import type { BlobStore, TreeEntry, TreeManifest, TreeStore } from '../core/types';
import { readBytes } from './cas';
import { buildManifest } from './manifest';

/**
 * Largest blob the buffered stores accept. They hold a whole blob before its digest, and so its
 * key, is known. The limit is the capacity budget's working memory.
 */
export const BUFFERED_BLOB_LIMIT = 256 * 1024 * 1024;

/**
 * Reads a stream to the end, hashes it, and returns the digest with the bytes. Throws
 * `BudgetExhausted` past `maxBytes` and `IntegrityMismatch` when `expected` differs.
 */
export async function bufferVerified(
	expected: Digest | undefined,
	input: ReadableStream<Uint8Array>,
	algorithm: HashAlgorithm,
	maxBytes: number = BUFFERED_BLOB_LIMIT
): Promise<{ digest: Digest; bytes: Uint8Array }> {
	const hashing = hashingStream(algorithm);
	const reader = input.pipeThrough(hashing.stream).getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new BuildsmithError(
				'BudgetExhausted',
				`blob is over the ${maxBytes} byte limit`,
				{
					remedy: 'split the content into smaller blobs or use a store without this limit',
					detail: { counter: 'bytes', limit: maxBytes, attempted: total }
				}
			);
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
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { digest, bytes };
}

/**
 * A tree store that keeps each manifest as its canonical JSON in a blob store. The canonical JSON
 * of the entries hashes to the manifest digest, so the blob is found under that digest.
 */
export function createTreeOverBlobs(blobs: BlobStore): TreeStore {
	return {
		async put(entries: readonly TreeEntry[]): Promise<TreeManifest> {
			const manifest = await buildManifest(entries);
			const bytes = new TextEncoder().encode(canonicalJson(manifest.entries));
			await blobs.putVerified(
				manifest.digest,
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(bytes);
						controller.close();
					}
				})
			);
			return manifest;
		},
		async get(digest: Digest): Promise<TreeManifest | null> {
			const bytes = await readBytes(blobs, digest);
			if (!bytes) return null;
			try {
				const entries = JSON.parse(new TextDecoder().decode(bytes));
				return Array.isArray(entries) ? { entries, digest } : null;
			} catch {
				return null;
			}
		}
	};
}
