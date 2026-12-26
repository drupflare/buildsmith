/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import { digestOf, type Digest } from '../../src/core/hash';
import type { BlobStore, TreeEntry, TreeStore } from '../../src/core/types';
import { putBytes, readBytes } from '../../src/storage/cas';

const enc = new TextEncoder();
const MIB = 1024 * 1024;

function streamOf(bytes: Uint8Array, piece: number): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (let at = 0; at < bytes.byteLength; at += piece) {
				controller.enqueue(bytes.subarray(at, at + piece));
			}
			controller.close();
		}
	});
}

function patterned(size: number): Uint8Array {
	const out = new Uint8Array(size);
	for (let i = 0; i < size; i++) out[i] = (i * 31 + (i >> 8)) & 0xff;
	return out;
}

function fileEntry(path: string, text: string): TreeEntry {
	const bytes = enc.encode(text);
	return { path, mode: '100644', size: bytes.byteLength, digest: digestOf('sha256', bytes) };
}

/** Behaviors every blob store must share. The same table runs against memory and each real store. */
export function blobStoreContract(name: string, make: () => Promise<BlobStore>): void {
	describe(`${name} blob store`, () => {
		it('round trips bytes under the sha256 digest of their content', async () => {
			const store = await make();
			const bytes = enc.encode('hello world');
			const digest = await putBytes(store, bytes);
			expect(digest).toBe(digestOf('sha256', bytes));
			expect(await store.has(digest)).toBe(true);
			expect(await readBytes(store, digest)).toEqual(bytes);
		});

		it('hashes with sha1 when asked', async () => {
			const store = await make();
			const digest = await putBytes(store, enc.encode('abc'), 'sha1');
			expect(digest).toBe(digestOf('sha1', enc.encode('abc')));
			expect(await readBytes(store, digest)).toEqual(enc.encode('abc'));
		});

		it('reports a missing blob as absent', async () => {
			const store = await make();
			const digest = digestOf('sha256', enc.encode('never stored'));
			expect(await store.has(digest)).toBe(false);
			expect(await store.get(digest)).toBeNull();
		});

		it('stores nothing when the content does not match the expected digest', async () => {
			const store = await make();
			const wrong = digestOf('sha256', enc.encode('other'));
			await expect(
				store.putVerified(wrong, streamOf(enc.encode('content'), 64))
			).rejects.toMatchObject({ code: 'IntegrityMismatch' });
			expect(await store.has(digestOf('sha256', enc.encode('content')))).toBe(false);
		});

		it('round trips an empty blob', async () => {
			const store = await make();
			const digest = await putBytes(store, new Uint8Array(0));
			expect(await store.has(digest)).toBe(true);
			expect(await readBytes(store, digest)).toEqual(new Uint8Array(0));
		});

		it('reads a range that crosses the 1 MiB boundary', async () => {
			const store = await make();
			const bytes = patterned(2 * MIB + 100);
			const digest = await putBytes(store, bytes);
			const stream = await store.get(digest, { offset: MIB - 10, length: 30 });
			expect(stream).not.toBeNull();
			const reader = stream!.getReader();
			const parts: Uint8Array[] = [];
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				parts.push(value);
			}
			const got = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
			let at = 0;
			for (const part of parts) {
				got.set(part, at);
				at += part.byteLength;
			}
			expect(got).toEqual(bytes.subarray(MIB - 10, MIB + 20));
		});

		it('refuses a range outside the blob', async () => {
			const store = await make();
			const digest = await putBytes(store, enc.encode('short'));
			await expect(store.get(digest, { offset: 3, length: 10 })).rejects.toThrow(RangeError);
			await expect(store.get(digest, { offset: -1, length: 2 })).rejects.toThrow(RangeError);
		});

		it('round trips a blob larger than one chunk when it arrives in pieces', async () => {
			const store = await make();
			const bytes = patterned(2 * MIB + 333);
			const digest = await store.putVerified(
				digestOf('sha256', bytes),
				streamOf(bytes, 100_000)
			);
			expect(digest).toBe(digestOf('sha256', bytes));
			const back = await readBytes(store, digest);
			expect(back?.byteLength).toBe(bytes.byteLength);
			expect(Buffer.compare(back!, bytes)).toBe(0);
		});

		it('removes a blob on delete and ignores a missing one', async () => {
			const store = await make();
			const digest = await putBytes(store, enc.encode('gone soon'));
			await store.delete!(digest);
			expect(await store.has(digest)).toBe(false);
			await expect(store.delete!(digest)).resolves.toBeUndefined();
		});
	});
}

/** Behaviors every tree store must share. */
export function treeStoreContract(name: string, make: () => Promise<TreeStore>): void {
	describe(`${name} tree store`, () => {
		it('stores a tree and reads it back under the same digest, sorted by path', async () => {
			const store = await make();
			const manifest = await store.put([fileEntry('b.txt', 'b'), fileEntry('a/x.txt', 'a')]);
			expect(manifest.entries.map((e) => e.path)).toEqual(['a/x.txt', 'b.txt']);
			expect(await store.get(manifest.digest)).toEqual(manifest);
		});

		it('returns null for a digest it does not hold', async () => {
			const store = await make();
			expect(await store.get(digestOf('sha256', enc.encode('no tree')))).toBeNull();
		});

		it('refuses an unsafe path', async () => {
			const store = await make();
			await expect(store.put([fileEntry('../escape', 'x')])).rejects.toMatchObject({
				code: 'PolicyDenied'
			});
		});

		it('round trips a manifest larger than one 2 MB row', async () => {
			const store = await make();
			const shared: Digest = digestOf('sha256', enc.encode('shared content'));
			const entries: TreeEntry[] = Array.from({ length: 30_000 }, (_, i) => ({
				path: `vendor/package-${i}/src/nested/file-${i}.php`,
				mode: '100644',
				size: 13,
				digest: shared
			}));
			const manifest = await store.put(entries);
			const back = await store.get(manifest.digest);
			expect(back?.entries.length).toBe(30_000);
			expect(back).toEqual(manifest);
		});
	});
}
