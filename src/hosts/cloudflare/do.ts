import { inflateSync } from 'fflate';
import { bytePair } from '../../archive/gzip';
import { BuildsmithError } from '../../core/errors';
import { digestOf, hashingStream, parseDigest, type Digest } from '../../core/hash';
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
// 3 binds a row, so 12 stay under the 100 a query takes; 4 MiB is most one statement holds at once
const CHUNKS_PER_QUERY = 4;

// node:zlib is native; runtimes without getBuiltinModule (workerd, browsers) take fflate.
const nodeZlib = (
	globalThis as { process?: { getBuiltinModule?(id: string): unknown } }
).process?.getBuiltinModule?.('node:zlib') as
	| { inflateRawSync(raw: Uint8Array, options: { maxOutputLength: number }): Uint8Array }
	| undefined;

/** The expanded bytes of a stored member, which must come to exactly `size`. */
function inflateMember(packed: Uint8Array, size: number): Uint8Array {
	const out = nodeZlib
		? nodeZlib.inflateRawSync(packed, { maxOutputLength: size + 1 })
		: inflateSync(packed, { out: new Uint8Array(size + 1) });
	if (out.byteLength !== size) {
		throw new Error(`a stored member inflates to ${out.byteLength} bytes, not ${size}`);
	}
	// a copy, since a Buffer from node:zlib views Node's shared pool
	return new Uint8Array(out);
}

/** The `length` bytes of `input` from `offset`, which stops reading once they are out. */
function sliceStream(
	input: ReadableStream<Uint8Array>,
	offset: number,
	length: number
): ReadableStream<Uint8Array> {
	let skip = offset;
	let take = length;
	return input.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				let part = chunk;
				if (skip > 0) {
					const cut = Math.min(skip, part.byteLength);
					skip -= cut;
					part = part.subarray(cut);
				}
				const cut = Math.min(take, part.byteLength);
				if (cut > 0) controller.enqueue(part.subarray(0, cut));
				take -= cut;
				if (take === 0) controller.terminate();
			},
			flush() {
				if (take > 0) throw new Error('a stored member inflates to less than its size');
			}
		})
	);
}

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
	// a deflated blob's chunks hold its raw member; `stored` is that member's length
	sql.exec(
		'CREATE TABLE IF NOT EXISTS buildsmith_deflated (digest TEXT PRIMARY KEY, stored INTEGER NOT NULL)'
	);

	const metaOf = (digest: Digest): { size: number; stored: number | null } | null => {
		const rows = sql
			.exec(
				'SELECT b.size AS size, d.stored AS stored FROM buildsmith_blobs AS b LEFT JOIN buildsmith_deflated AS d ON d.digest = b.digest WHERE b.digest = ?',
				digest
			)
			.toArray();
		if (rows.length === 0) return null;
		return {
			size: rows[0]!.size as number,
			stored: (rows[0]!.stored as number | null) ?? null
		};
	};
	const sizeOf = (digest: Digest): number | null => metaOf(digest)?.size ?? null;

	const rowOf = (key: Digest, seq: number): Uint8Array | null => {
		const rows = sql
			.exec('SELECT data FROM buildsmith_chunks WHERE digest = ? AND seq = ?', key, seq)
			.toArray();
		return rows.length > 0 ? new Uint8Array(rows[0]!.data as ArrayBuffer) : null;
	};

	// rows of a digest's chunks, one statement each, so a write holds a few rows at most
	const writeChunks = (digest: Digest, bytes: Uint8Array) => {
		const chunks = Math.ceil(bytes.byteLength / CHUNK_BYTES);
		for (let first = 0; first < chunks; first += CHUNKS_PER_QUERY) {
			const last = Math.min(chunks, first + CHUNKS_PER_QUERY);
			const values: (string | number | ArrayBuffer)[] = [];
			for (let seq = first; seq < last; seq++) {
				// a copy, since a Buffer's slice is a view of its whole pool
				const part = new Uint8Array(
					bytes.subarray(seq * CHUNK_BYTES, (seq + 1) * CHUNK_BYTES)
				);
				values.push(digest, seq, part.buffer as ArrayBuffer);
			}
			const rows = Array.from({ length: last - first }, () => '(?, ?, ?)').join(', ');
			sql.exec(
				`INSERT OR IGNORE INTO buildsmith_chunks (digest, seq, data) VALUES ${rows}`,
				...values
			);
		}
	};

	const remove = (key: Digest) => {
		sql.exec('DELETE FROM buildsmith_blobs WHERE digest = ?', key);
		sql.exec('DELETE FROM buildsmith_deflated WHERE digest = ?', key);
		sql.exec('DELETE FROM buildsmith_chunks WHERE digest = ?', key);
	};

	return {
		getSync(key) {
			const meta = metaOf(key);
			if (meta === null) return null;
			const { size } = meta;
			if (meta.stored !== null) {
				const packed = new Uint8Array(meta.stored);
				for (const row of sql
					.exec('SELECT seq, data FROM buildsmith_chunks WHERE digest = ?', key)
					.toArray()) {
					packed.set(
						new Uint8Array(row.data as ArrayBuffer),
						(row.seq as number) * CHUNK_BYTES
					);
				}
				return inflateMember(packed, size);
			}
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
			const meta = metaOf(key);
			if (meta === null) return null;
			const { size } = meta;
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
			if (meta.stored !== null) {
				// ponytail: deflated ranges inflate from the start; seek table if ranges run hot
				const stored = meta.stored;
				let seq = 0;
				const packed = new ReadableStream<Uint8Array>({
					pull(controller) {
						if (seq * CHUNK_BYTES >= stored) return controller.close();
						const data = rowOf(key, seq);
						if (!data) {
							return controller.error(new Error(`blob ${key} has no chunk ${seq}`));
						}
						seq++;
						controller.enqueue(data);
					}
				});
				return sliceStream(
					packed.pipeThrough(bytePair(new DecompressionStream('deflate-raw'))),
					start,
					length
				);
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
		// a tree holds tens of thousands of small files, and a stream and a row buffer each is gigabytes
		putSync(bytes, algorithm = 'sha256') {
			const digest = digestOf(algorithm, bytes);
			// a blob held already keeps its rows; a deflated one must not gain raw rows
			if (sizeOf(digest) !== null) return digest;
			writeChunks(digest, bytes);
			sql.exec('DELETE FROM buildsmith_deflated WHERE digest = ?', digest);
			sql.exec(
				'INSERT OR IGNORE INTO buildsmith_blobs (digest, size) VALUES (?, ?)',
				digest,
				bytes.byteLength
			);
			return digest;
		},
		async putVerified(expected, input, options) {
			const hashing = hashingStream(options?.algorithm ?? 'sha256');
			const reader = input.pipeThrough(hashing.stream).getReader();
			// the digest is known only at the end, so a blob of several rows waits under this key
			const pending = `pending:${crypto.randomUUID()}`;
			let row = new Uint8Array(0);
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
						const take = Math.min(CHUNK_BYTES - used, value.byteLength - at);
						if (row.byteLength < used + take) {
							const bigger = new Uint8Array(
								Math.min(CHUNK_BYTES, Math.max(used + take, row.byteLength * 2))
							);
							bigger.set(row.subarray(0, used));
							row = bigger;
						}
						row.set(value.subarray(at, at + take), used);
						used += take;
						at += take;
						size += take;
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
				// clears a marker left by a put that died before its blob row
				sql.exec('DELETE FROM buildsmith_deflated WHERE digest = ?', digest);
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
		async putDeflated(expected, size, deflated) {
			const hashing = hashingStream(parseDigest(expected).algorithm);
			let at = 0;
			let inflated = 0;
			const member = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (at >= deflated.byteLength) return controller.close();
					const next = Math.min(at + CHUNK_BYTES, deflated.byteLength);
					controller.enqueue(deflated.subarray(at, next));
					at = next;
				}
			});
			const bounded = new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					inflated += chunk.byteLength;
					if (inflated > size) throw new Error(`more than ${size} bytes`);
					controller.enqueue(chunk);
				}
			});
			const refuse = (reason: string) =>
				new BuildsmithError(
					'IntegrityMismatch',
					`${expected} does not match its member: ${reason}`,
					{
						remedy: 'fetch the content again or fix the expected digest',
						detail: { expected, size }
					}
				);
			// verified before any row is written, so a refusal stores nothing
			try {
				await member
					.pipeThrough(bytePair(new DecompressionStream('deflate-raw')))
					.pipeThrough(bounded)
					.pipeThrough(hashing.stream)
					.pipeTo(new WritableStream<Uint8Array>());
			} catch (error) {
				throw refuse(error instanceof Error ? error.message : 'it does not inflate');
			}
			if (inflated !== size) throw refuse(`it inflates to ${inflated} bytes`);
			const actual = hashing.digest();
			if (actual !== expected) throw refuse(`it inflates to ${actual}`);
			if (sizeOf(expected) !== null) return;
			try {
				writeChunks(expected, deflated);
				sql.exec(
					'INSERT OR REPLACE INTO buildsmith_deflated (digest, stored) VALUES (?, ?)',
					expected,
					deflated.byteLength
				);
				sql.exec(
					'INSERT OR IGNORE INTO buildsmith_blobs (digest, size) VALUES (?, ?)',
					expected,
					size
				);
			} catch (error) {
				remove(expected);
				throw error;
			}
		},
		async delete(key) {
			remove(key);
		}
	};
}

/** A tree store in Durable Object SQLite. Manifests are chunked like blobs. */
export function createDoTreeStore(sql: DoSqlStorage): TreeStore {
	return createTreeOverBlobs(createDoBlobStore(sql));
}
