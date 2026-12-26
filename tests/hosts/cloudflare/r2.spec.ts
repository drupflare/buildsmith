import { describe, expect, it } from 'vitest';
import { digestOf } from '../../../src/core/hash';
import { createR2BlobStore } from '../../../src/hosts/cloudflare/r2';
import { BUFFERED_BLOB_LIMIT } from '../../../src/storage/blob-helpers';
import { createMemoryBlobStore } from '../../../src/storage/cas';
import { blobStoreContract } from '../store-contract';
import { fakeR2Bucket } from './fake-r2';

const enc = new TextEncoder();

blobStoreContract('memory', async () => createMemoryBlobStore());
blobStoreContract('r2', async () => createR2BlobStore(fakeR2Bucket(), { prefix: 'site/' }));

describe('r2 blob store', () => {
	it('keys each blob by prefix, algorithm and digest', async () => {
		const bucket = fakeR2Bucket();
		const store = createR2BlobStore(bucket, { prefix: 'site/' });
		const bytes = enc.encode('keyed');
		const digest = await store.putVerified(undefined, streamOf(bytes));
		const hex = digest.slice('sha256:'.length);
		expect([...bucket.objects.keys()]).toEqual([
			`site/sha256/${hex.slice(0, 2)}/${hex.slice(2)}`
		]);
		expect(bucket.objects.get([...bucket.objects.keys()][0]!)).toEqual(bytes);
	});

	it('uses no prefix by default', async () => {
		const bucket = fakeR2Bucket();
		const store = createR2BlobStore(bucket);
		const digest = await store.putVerified(undefined, streamOf(enc.encode('bare')));
		expect(await store.has(digest)).toBe(true);
		expect([...bucket.objects.keys()][0]!.startsWith('sha256/')).toBe(true);
	});

	it('refuses a blob over the buffer limit and stores nothing', async () => {
		const bucket = fakeR2Bucket();
		const store = createR2BlobStore(bucket);
		const bytes = new Uint8Array(BUFFERED_BLOB_LIMIT + 1);
		await expect(store.putVerified(undefined, streamOf(bytes))).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
		expect(bucket.objects.size).toBe(0);
		expect(await store.has(digestOf('sha256', bytes))).toBe(false);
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
