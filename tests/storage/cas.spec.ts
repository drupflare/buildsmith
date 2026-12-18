import { describe, expect, it } from 'vitest';
import { BuildsmithError } from '../../src/core/errors';
import { digestOf } from '../../src/core/hash';
import { createMemoryBlobStore, putBytes, readBytes } from '../../src/storage/cas';

const enc = new TextEncoder();

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		}
	});
}

describe('memory blob store', () => {
	it('round trips bytes under their sha256 digest', async () => {
		const store = createMemoryBlobStore();
		const bytes = enc.encode('hello world');
		const digest = await putBytes(store, bytes);
		expect(digest).toBe(digestOf('sha256', bytes));
		expect(await store.has(digest)).toBe(true);
		expect(await readBytes(store, digest)).toEqual(bytes);
	});

	it('hashes with sha1 when asked', async () => {
		const store = createMemoryBlobStore();
		const digest = await putBytes(store, enc.encode('abc'), 'sha1');
		expect(digest).toBe(digestOf('sha1', enc.encode('abc')));
	});

	it('stores nothing when the expected digest differs', async () => {
		const store = createMemoryBlobStore();
		const wrong = digestOf('sha256', enc.encode('other'));
		const err = await store.putVerified(wrong, streamOf(enc.encode('hello'))).catch((e) => e);
		expect(err).toBeInstanceOf(BuildsmithError);
		expect(err.code).toBe('IntegrityMismatch');
		expect(store.keys()).toEqual([]);
		expect(store.size()).toBe(0);
	});

	it('verifies a digest that arrives across several chunks', async () => {
		const store = createMemoryBlobStore();
		const digest = digestOf('sha256', enc.encode('hello world'));
		const got = await store.putVerified(
			digest,
			streamOf(enc.encode('hello '), enc.encode('world'))
		);
		expect(got).toBe(digest);
		expect(await readBytes(store, digest)).toEqual(enc.encode('hello world'));
	});

	it('refuses a new blob that would pass maxBytes and stores nothing', async () => {
		const store = createMemoryBlobStore({ maxBytes: 8 });
		await putBytes(store, enc.encode('12345'));
		await expect(putBytes(store, enc.encode('6789'))).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
		expect(store.size()).toBe(5);
		expect(store.keys()).toHaveLength(1);
	});

	it('does not count a blob it already holds against maxBytes', async () => {
		const store = createMemoryBlobStore({ maxBytes: 5 });
		await putBytes(store, enc.encode('12345'));
		await putBytes(store, enc.encode('12345'));
		expect(store.size()).toBe(5);
	});

	it('returns a byte range and rejects a range past the end', async () => {
		const store = createMemoryBlobStore();
		const digest = await putBytes(store, enc.encode('0123456789'));
		const part = await store.get(digest, { offset: 2, length: 3 });
		expect(new Uint8Array(await new Response(part).arrayBuffer())).toEqual(enc.encode('234'));
		await expect(store.get(digest, { offset: 8, length: 5 })).rejects.toBeInstanceOf(
			RangeError
		);
	});

	it('deletes a blob and gives its bytes back to the size count', async () => {
		const store = createMemoryBlobStore();
		const digest = await putBytes(store, enc.encode('spilled'));
		await putBytes(store, enc.encode('kept'));
		await store.delete(digest);
		expect(await store.has(digest)).toBe(false);
		expect(store.size()).toBe(4);
		await store.delete(digest);
		expect(store.size()).toBe(4);
	});

	it('returns null for an absent key', async () => {
		const store = createMemoryBlobStore();
		const digest = digestOf('sha256', enc.encode('x'));
		expect(await store.has(digest)).toBe(false);
		expect(await store.get(digest)).toBeNull();
		expect(await readBytes(store, digest)).toBeNull();
	});
});
