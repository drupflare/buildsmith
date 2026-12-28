import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { digestOf, type Digest } from '../../../src/core/hash';
import { createDoBlobStore, createDoTreeStore } from '../../../src/hosts/cloudflare/do';
import { createMemoryBlobStore, readBytes } from '../../../src/storage/cas';
import { createMemoryTreeStore } from '../../../src/storage/manifest';
import { blobStoreContract, treeStoreContract } from '../store-contract';
import { fakeSqlStorage } from './fake-sql';

const MIB = 1024 * 1024;

type Inflater = new (format: 'deflate-raw') => {
	writable: WritableStream<Uint8Array>;
	readable: ReadableStream<Uint8Array>;
};

blobStoreContract('memory', async () => createMemoryBlobStore());
treeStoreContract('memory', async () => createMemoryTreeStore());
blobStoreContract('durable object', async () => createDoBlobStore(fakeSqlStorage()));
treeStoreContract('durable object', async () => createDoTreeStore(fakeSqlStorage()));

describe('durable object blob store', () => {
	it('stores bytes in memory without a stream, as the same rows the stream writes', async () => {
		const [direct, streamed] = [fakeSqlStorage(), fakeSqlStorage()];
		const bytes = new Uint8Array(MIB + 7).map((_, i) => i % 251);
		const store = createDoBlobStore(direct);
		const digest = store.putSync!(bytes);
		expect(await createDoBlobStore(streamed).putVerified(digest, streamOf(bytes))).toBe(digest);
		// toEqual walks a megabyte element by element, which runs past the timeout on a slow runner
		const rows = (sql: ReturnType<typeof fakeSqlStorage>) =>
			sql.db
				.prepare('SELECT seq, data FROM buildsmith_chunks WHERE digest = ? ORDER BY seq')
				.all(digest)
				.map((row) => [row.seq, digestOf('sha256', row.data as Uint8Array)]);
		expect(rows(direct)).toEqual(rows(streamed));
		expect(Buffer.from((await readBytes(store, digest))!).equals(bytes)).toBe(true);
		expect(store.putSync!(bytes)).toBe(digest);
		expect(await store.has(store.putSync!(new Uint8Array(0)))).toBe(true);
	});

	it('splits a blob into chunks of at most 1 MiB, each well under a 2 MB row', async () => {
		const sql = fakeSqlStorage();
		const store = createDoBlobStore(sql);
		const bytes = new Uint8Array(2 * MIB + 5);
		const digest = await store.putVerified(undefined, streamOf(bytes));
		const count = sql.db
			.prepare(
				'SELECT COUNT(*) AS n, MAX(length(data)) AS largest FROM buildsmith_chunks WHERE digest = ?'
			)
			.get(digest) as {
			n: number;
			largest: number;
		};
		expect(count.n).toBe(3);
		expect(count.largest).toBe(MIB);
		expect(count.largest).toBeLessThan(2 * MIB);
	});

	it('writes rows while the stream is still arriving, so it never holds the blob', async () => {
		const sql = fakeSqlStorage();
		const store = createDoBlobStore(sql);
		const rows = () =>
			(sql.db.prepare('SELECT COUNT(*) AS n FROM buildsmith_chunks').get() as { n: number })
				.n;
		let sent = 0;
		let seen = 0;
		const digest = await store.putVerified(
			undefined,
			new ReadableStream<Uint8Array>({
				pull(controller) {
					if (sent === 8) {
						seen = rows();
						return controller.close();
					}
					controller.enqueue(new Uint8Array(MIB).fill(sent++));
				}
			})
		);
		expect(seen).toBeGreaterThanOrEqual(5);
		expect(rows()).toBe(8);
		const back = await readBytes(store, digest);
		expect([back!.byteLength, back![7 * MIB]]).toEqual([8 * MIB, 7]);
	});

	it('leaves no rows behind when the stream fails or the digest is wrong', async () => {
		const sql = fakeSqlStorage();
		const store = createDoBlobStore(sql);
		let sent = 0;
		const failing = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent++ === 3) return controller.error(new Error('the upload broke off'));
				controller.enqueue(new Uint8Array(MIB));
			}
		});
		await expect(store.putVerified(undefined, failing)).rejects.toThrow('the upload broke off');
		const wrong = `sha256:${'0'.repeat(64)}` as Digest;
		await expect(
			store.putVerified(wrong, streamOf(new Uint8Array(3 * MIB)))
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
		for (const table of ['buildsmith_chunks', 'buildsmith_blobs']) {
			expect(sql.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
		}
	});

	it('writes chunks four to a statement, then the size row, and skips rows already held', async () => {
		const sql = fakeSqlStorage();
		const store = createDoBlobStore(sql);
		const statements: number[] = [];
		const exec = sql.exec;
		sql.exec = (query, ...bindings) => {
			statements.push(bindings.length);
			return exec(query, ...bindings);
		};
		const bytes = new Uint8Array(9 * MIB + 3).map((_, i) => i % 251);
		const digest = store.putSync!(bytes);
		// the leading 1 is the held check; the 1 before the size row clears a deflated marker
		expect(statements).toEqual([1, 12, 12, 6, 1, 2]);
		const back = await readBytes(store, digest);
		expect([back!.byteLength, back![9 * MIB + 2]]).toEqual([
			bytes.byteLength,
			bytes[9 * MIB + 2]
		]);
		expect(store.putSync!(bytes)).toBe(digest);
		expect(sql.db.prepare('SELECT COUNT(*) AS n FROM buildsmith_chunks').get()).toEqual({
			n: 10
		});
	});

	it('sizes the stream row to the blob, so a small blob allocates no 1 MiB row', async () => {
		const store = createDoBlobStore(fakeSqlStorage());
		const bytes = new Uint8Array(5000).fill(9);
		const real = Uint8Array;
		const sizes: number[] = [];
		(globalThis as { Uint8Array: unknown }).Uint8Array = new Proxy(real, {
			construct(target, args, newTarget) {
				if (typeof args[0] === 'number') sizes.push(args[0]);
				return Reflect.construct(target, args, newTarget);
			}
		});
		try {
			await store.putVerified(undefined, streamOf(bytes));
		} finally {
			(globalThis as { Uint8Array: unknown }).Uint8Array = real;
		}
		expect(sizes.filter((n) => n >= MIB)).toEqual([]);
	});

	it('keeps each chunk its own bytes when the stream arrives in uneven reads', async () => {
		const store = createDoBlobStore(fakeSqlStorage());
		const pieces = [3000, 1_000_000, 100_000].map((n, k) => new Uint8Array(n).fill(k + 1));
		const digest = await store.putVerified(
			undefined,
			new ReadableStream<Uint8Array>({
				start(controller) {
					for (const piece of pieces) controller.enqueue(piece);
					controller.close();
				}
			})
		);
		const expected = new Uint8Array(1_103_000);
		let at = 0;
		for (const piece of pieces) {
			expected.set(piece, at);
			at += piece.byteLength;
		}
		expect(Buffer.from((await readBytes(store, digest))!).equals(expected)).toBe(true);
	});
});

describe('durable object deflated blobs', () => {
	// about 4.8 bits of entropy a byte, so a member is near 0.6 of its file
	const prose = (length: number, seed = 5): Uint8Array => {
		const out = new Uint8Array(length);
		let state = seed;
		for (let i = 0; i < length; i++) {
			state = (Math.imul(state, 1103515245) + 12345) >>> 0;
			const letter = (state >>> 16) % 27;
			out[i] = letter === 26 ? 32 : 97 + letter;
		}
		return out;
	};

	const count = (sql: ReturnType<typeof fakeSqlStorage>, table: string) =>
		(sql.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

	it('reads a deflated blob as its expanded bytes, whole, in a range and synchronously', async () => {
		const store = createDoBlobStore(fakeSqlStorage());
		const bytes = prose(3 * MIB + 5);
		const digest = digestOf('sha256', bytes);
		await store.putDeflated!(digest, bytes.byteLength, deflateRawSync(bytes));
		expect(await store.has(digest)).toBe(true);
		// digests, since vitest compares a 3 MB array element by element and takes seconds
		const same = (got: Uint8Array | null, want: Uint8Array) =>
			got !== null && digestOf('sha256', got) === digestOf('sha256', want);
		expect(same(await readBytes(store, digest), bytes)).toBe(true);
		const ranged = await store.get(digest, { offset: MIB - 3, length: 2 * MIB + 2 });
		const slice = new Uint8Array(await new Response(ranged).arrayBuffer());
		expect(same(slice, bytes.subarray(MIB - 3, 3 * MIB - 1))).toBe(true);
		expect(same(store.getSync!(digest), bytes)).toBe(true);
		expect(store.getSync!(digest)!.constructor).toBe(Uint8Array);
		await expect(store.get(digest, { offset: bytes.byteLength, length: 1 })).rejects.toThrow(
			RangeError
		);
	});

	it('stores the member as rows, and the blob row keeps the expanded size', async () => {
		const sql = fakeSqlStorage();
		const store = createDoBlobStore(sql);
		const bytes = prose(3 * MIB);
		const member = deflateRawSync(bytes);
		const digest = digestOf('sha256', bytes);
		await store.putDeflated!(digest, bytes.byteLength, member);
		const rows = sql.db.prepare(
			'SELECT COUNT(*) AS n, SUM(length(data)) AS stored FROM buildsmith_chunks WHERE digest = ?'
		);
		expect(rows.get(digest)).toEqual({ n: 2, stored: member.byteLength });
		const blob = sql.db.prepare('SELECT size FROM buildsmith_blobs WHERE digest = ?');
		expect(blob.get(digest)).toEqual({ size: bytes.byteLength });
	});

	it('refuses a wrong digest, a wrong size or bytes that do not inflate, and stores nothing', async () => {
		const sql = fakeSqlStorage();
		const store = createDoBlobStore(sql);
		const bytes = prose(2 * MIB);
		const digest = digestOf('sha256', bytes);
		const member = deflateRawSync(bytes);
		const wrong = `sha256:${'0'.repeat(64)}` as Digest;
		await expect(store.putDeflated!(wrong, bytes.byteLength, member)).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
		for (const size of [bytes.byteLength - 1, bytes.byteLength + 1]) {
			await expect(store.putDeflated!(digest, size, member)).rejects.toMatchObject({
				code: 'IntegrityMismatch'
			});
		}
		await expect(
			store.putDeflated!(digest, bytes.byteLength, new Uint8Array([1, 2, 3, 4, 5]))
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
		for (const table of ['buildsmith_chunks', 'buildsmith_blobs', 'buildsmith_deflated']) {
			expect(count(sql, table)).toBe(0);
		}
		expect(await store.has(digest)).toBe(false);
	});

	it('inflates in pieces well under the file, never the whole file at once', async () => {
		const host = globalThis as unknown as { DecompressionStream: Inflater };
		const RealDecompression = host.DecompressionStream;
		const pieces: number[] = [];
		class Tapped {
			readonly writable: WritableStream<Uint8Array>;
			readonly readable: ReadableStream<Uint8Array>;
			constructor(format: 'deflate-raw') {
				const inner = new RealDecompression(format);
				this.writable = inner.writable;
				this.readable = inner.readable.pipeThrough(
					new TransformStream<Uint8Array, Uint8Array>({
						transform(chunk, controller) {
							pieces.push(chunk.byteLength);
							controller.enqueue(chunk);
						}
					})
				);
			}
		}
		const bytes = prose(3 * MIB);
		const store = createDoBlobStore(fakeSqlStorage());
		host.DecompressionStream = Tapped;
		try {
			const member = deflateRawSync(bytes);
			await store.putDeflated!(digestOf('sha256', bytes), bytes.byteLength, member);
		} finally {
			host.DecompressionStream = RealDecompression;
		}
		expect(pieces.reduce((sum, n) => sum + n, 0)).toBe(bytes.byteLength);
		expect(Math.max(...pieces)).toBeLessThan(MIB);
	});

	it('leaves a held blob alone when it is put again, raw or deflated', async () => {
		const sql = fakeSqlStorage();
		const store = createDoBlobStore(sql);
		const bytes = prose(MIB + 1);
		const digest = digestOf('sha256', bytes);
		await store.putDeflated!(digest, bytes.byteLength, deflateRawSync(bytes));
		const rows = count(sql, 'buildsmith_chunks');
		await store.putDeflated!(digest, bytes.byteLength, deflateRawSync(bytes));
		expect(store.putSync!(bytes)).toBe(digest);
		expect(count(sql, 'buildsmith_chunks')).toBe(rows);
		await store.delete!(digest);
		expect(await store.has(digest)).toBe(false);
		expect(count(sql, 'buildsmith_deflated')).toBe(0);
	});
});

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}
