import { BuildsmithError } from '../../core/errors';
import { hashingStream, type Digest } from '../../core/hash';
import type { BlobStore, TreeStore } from '../../core/types';
import { createTreeOverBlobs } from '../../storage/blob-helpers';

/** The part of a Durable Object `SqlStorage` these stores use. */
export interface DoSqlStorage {
	exec(
		query: string,
		...bindings: (string | number | ArrayBuffer | null)[]
	): { toArray(): Record<string, unknown>[] };
}

// a row holds at most 2 MB, so blobs are stored as 1 MiB chunks
const CHUNK_BYTES = 1024 * 1024;

/**
 * A blob store in Durable Object SQLite. A blob's chunks go in `buildsmith_chunks` and its size
 * row in `buildsmith_blobs`. The size row is written last, so a blob cut short by an error is not
 * readable. A put holds one row in memory, so a blob's size is bounded by storage and CPU time.
 */
export function createDoBlobStore(
	sql: DoSqlStorage
): BlobStore & { getSync(digest: Digest): Uint8Array | null } {
	sql.exec(
		'CREATE TABLE IF NOT EXISTS buildsmith_blobs (digest TEXT PRIMARY KEY, size INTEGER NOT NULL)'
	);
	sql.exec(
		'CREATE TABLE IF NOT EXISTS buildsmith_chunks (digest TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (digest, seq))'
	);

	const sizeOf = (digest: Digest): number | null => {
		const rows = sql
			.exec('SELECT size FROM buildsmith_blobs WHERE digest = ?', digest)
			.toArray();
		return rows.length > 0 ? (rows[0]!.size as number) : null;
	};

	return {
		getSync(key) {
			const size = sizeOf(key);
			if (size === null) return null;
			const out = new Uint8Array(size);
			for (const row of sql
				.exec('SELECT seq, data FROM buildsmith_chunks WHERE digest = ?', key)
				.toArray()) {
				out.set(new Uint8Array(row.data as ArrayBuffer), (row.seq as number) * CHUNK_BYTES);
			}
			return out;
		},
		async has(key) {
			return sizeOf(key) !== null;
		},
		async get(key, range) {
			const size = sizeOf(key);
			if (size === null) return null;
			const start = range?.offset ?? 0;
			const length = range?.length ?? size;
			if (start < 0 || length < 0 || start + length > size) {
				throw new RangeError(`range ${start}+${length} is outside a blob of ${size} bytes`);
			}
			if (length === 0) {
				return new ReadableStream<Uint8Array>({
					start(controller) {
						controller.close();
					}
				});
			}
			let seq = Math.floor(start / CHUNK_BYTES);
			const last = Math.floor((start + length - 1) / CHUNK_BYTES);
			return new ReadableStream<Uint8Array>({
				pull(controller) {
					if (seq > last) {
						controller.close();
						return;
					}
					const rows = sql
						.exec(
							'SELECT data FROM buildsmith_chunks WHERE digest = ? AND seq = ?',
							key,
							seq
						)
						.toArray();
					if (rows.length === 0) {
						controller.error(new Error(`blob ${key} has no chunk ${seq}`));
						return;
					}
					const data = new Uint8Array(rows[0]!.data as ArrayBuffer);
					const base = seq * CHUNK_BYTES;
					controller.enqueue(
						data.subarray(
							Math.max(start - base, 0),
							Math.min(start + length - base, data.byteLength)
						)
					);
					seq++;
				}
			});
		},
		async putVerified(expected, input, options) {
			const hashing = hashingStream(options?.algorithm ?? 'sha256');
			const reader = input.pipeThrough(hashing.stream).getReader();
			// the digest is known only at the end, so a blob of several rows waits under this key
			const pending = `pending:${crypto.randomUUID()}`;
			const row = new Uint8Array(CHUNK_BYTES);
			let used = 0;
			let rows = 0;
			let size = 0;
			const write = (key: string) =>
				sql.exec(
					'INSERT OR REPLACE INTO buildsmith_chunks (digest, seq, data) VALUES (?, ?, ?)',
					key,
					rows++,
					row.slice(0, used).buffer as ArrayBuffer
				);
			const discard = () =>
				sql.exec('DELETE FROM buildsmith_chunks WHERE digest = ?', pending);
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					for (let at = 0; at < value.byteLength;) {
						if (used === CHUNK_BYTES) {
							write(pending);
							used = 0;
						}
						const part = value.subarray(at, at + CHUNK_BYTES - used);
						row.set(part, used);
						used += part.byteLength;
						at += part.byteLength;
						size += part.byteLength;
					}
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
				if (sizeOf(digest) !== null) {
					discard();
					return digest;
				}
				const renamed = rows > 0;
				if (used > 0) write(renamed ? pending : digest);
				if (renamed) {
					sql.exec(
						'UPDATE OR REPLACE buildsmith_chunks SET digest = ? WHERE digest = ?',
						digest,
						pending
					);
				}
				sql.exec(
					'INSERT OR REPLACE INTO buildsmith_blobs (digest, size) VALUES (?, ?)',
					digest,
					size
				);
				return digest;
			} catch (error) {
				discard();
				throw error;
			}
		},
		async delete(key) {
			sql.exec('DELETE FROM buildsmith_blobs WHERE digest = ?', key);
			sql.exec('DELETE FROM buildsmith_chunks WHERE digest = ?', key);
		}
	};
}

/** A tree store in Durable Object SQLite. Manifests are chunked like blobs. */
export function createDoTreeStore(sql: DoSqlStorage): TreeStore {
	return createTreeOverBlobs(createDoBlobStore(sql));
}
