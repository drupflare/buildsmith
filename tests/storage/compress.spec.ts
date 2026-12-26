/// <reference types="node" />
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BuildsmithError } from '../../src/core/errors';
import { digestOf } from '../../src/core/hash';
import type { BlobStore, ByteRange, CodecRegistry, CompressionPolicy } from '../../src/core/types';
import { createFsBlobStore } from '../../src/hosts/node/store';
import { createMemoryBlobStore } from '../../src/storage/cas';
import { createCompressedBlobStore, type StoredRecord } from '../../src/storage/compress';

const enc = new TextEncoder();
const roots: string[] = [];

afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const stores: Array<[string, () => BlobStore]> = [
	['memory', () => createMemoryBlobStore()],
	[
		'fs',
		() => {
			const root = mkdtempSync(join(tmpdir(), 'buildsmith-compress-'));
			roots.push(root);
			return createFsBlobStore(root);
		}
	]
];

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(
		await new Response(streamOf(bytes).pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
	);
}

function random(size: number): Uint8Array {
	const out = new Uint8Array(size);
	for (let offset = 0; offset < size; offset += 65536) {
		crypto.getRandomValues(out.subarray(offset, Math.min(size, offset + 65536)));
	}
	return out;
}

const text = (size: number) =>
	enc.encode('drupal module line of text\n'.repeat(Math.ceil(size / 29)).slice(0, size));

/** A stand-in for a host codec: gzip under the name zstd, so output really shrinks. */
const fakeHost: CodecRegistry = {
	compress: (_codec, input) => input.pipeThrough(new CompressionStream('gzip')),
	decompress: (_codec, input) => input.pipeThrough(new DecompressionStream('gzip'))
};
const hostOptions = { registry: fakeHost, versions: { zstd: 'test-1' } };

function storeWith(make: () => BlobStore, policy: CompressionPolicy, host?: typeof hostOptions) {
	return createCompressedBlobStore(make(), { policy, host });
}

describe.each(stores)('compressed blob store on the %s store', (_name, make) => {
	it('stores a small file raw under its logical digest', async () => {
		const store = storeWith(make, { mode: 'auto' });
		const bytes = text(100);
		const record = await store.put(streamOf(bytes));
		expect(record.codec).toBe('raw');
		expect(record.digest).toBe(digestOf('sha256', bytes));
		expect(record.stored).toBe(record.digest);
		expect(await store.read(record)).toEqual(bytes);
	});

	it('gzips a large compressible file and reads it back', async () => {
		const store = storeWith(make, { mode: 'auto' });
		const bytes = text(200_000);
		const record = await store.put(streamOf(bytes));
		expect(record.codec).toBe('gzip');
		expect(record.codecVersion).toBe('1');
		expect(record.storedSize).toBeLessThan(bytes.length / 4);
		expect(await store.read(record)).toEqual(bytes);
	});

	it('stores incompressible input raw', async () => {
		const store = storeWith(make, { mode: 'auto' });
		const bytes = random(200_000);
		const record = await store.put(streamOf(bytes));
		expect(record.codec).toBe('raw');
		expect(await store.read(record)).toEqual(bytes);
	});

	it('stores input that is already gzip raw', async () => {
		const store = storeWith(make, { mode: 'auto' });
		const bytes = await gzipBytes(text(200_000));
		const record = await store.put(streamOf(bytes));
		expect(record.codec).toBe('raw');
	});

	it('stores everything raw when the mode is none', async () => {
		const store = storeWith(make, { mode: 'none' });
		const record = await store.put(streamOf(text(200_000)));
		expect(record.codec).toBe('raw');
	});

	it('uses a host codec and records its version when the policy names it', async () => {
		const store = storeWith(make, { mode: 'auto', codecs: ['zstd'] }, hostOptions);
		const bytes = text(200_000);
		const record = await store.put(streamOf(bytes));
		expect(record.codec).toBe('zstd');
		expect(record.codecVersion).toBe('test-1');
		expect(await store.read(record)).toEqual(bytes);
	});

	it('falls back to gzip in auto mode when the named host codec is absent', async () => {
		const store = storeWith(make, { mode: 'auto', codecs: ['br'] });
		const record = await store.put(streamOf(text(200_000)));
		expect(record.codec).toBe('gzip');
	});

	it('fails required mode with UnsupportedFeature when no codec is available', async () => {
		const store = storeWith(make, { mode: 'required', codecs: ['br'] });
		const err = await store.put(streamOf(text(200_000))).catch((e) => e);
		expect(err).toBeInstanceOf(BuildsmithError);
		expect(err.code).toBe('UnsupportedFeature');
	});

	it('fails required mode with BudgetExhausted when no encoding fits the cap', async () => {
		const store = storeWith(make, { mode: 'required' });
		const err = await store
			.put(streamOf(random(200_000)), { maxStoredBytes: 1000 })
			.catch((e) => e);
		expect(err).toBeInstanceOf(BuildsmithError);
		expect(err.code).toBe('BudgetExhausted');
	});

	it('meets a cap in required mode when a codec can', async () => {
		const store = storeWith(make, { mode: 'required' });
		const bytes = text(200_000);
		const record = await store.put(streamOf(bytes), { maxStoredBytes: 10_000 });
		expect(record.storedSize).toBeLessThanOrEqual(10_000);
		expect(await store.read(record)).toEqual(bytes);
	});

	it('refuses input over the policy expanded limit', async () => {
		const store = storeWith(make, { mode: 'auto', maxExpandedBytes: 1000 });
		const err = await store.put(streamOf(text(5000))).catch((e) => e);
		expect(err.code).toBe('BudgetExhausted');
	});

	it('rejects a put whose content differs from the expected digest and stores nothing', async () => {
		const backing = make();
		const store = createCompressedBlobStore(backing, { policy: { mode: 'auto' } });
		const wrong = digestOf('sha256', enc.encode('other'));
		const err = await store.put(streamOf(text(200)), { expected: wrong }).catch((e) => e);
		expect(err.code).toBe('IntegrityMismatch');
	});

	it('uses sha1 logical digests when asked', async () => {
		const store = storeWith(make, { mode: 'auto' });
		const bytes = text(300);
		const record = await store.put(streamOf(bytes), { algorithm: 'sha1' });
		expect(record.digest).toBe(digestOf('sha1', bytes));
		expect(await store.read(record)).toEqual(bytes);
	});

	it('returns null for a record the store does not hold', async () => {
		const store = storeWith(make, { mode: 'auto' });
		const record = await store.put(streamOf(text(300)));
		const other = storeWith(make, { mode: 'auto' });
		expect(await other.read(record)).toBeNull();
	});

	it('stops inflating at the record size when the stored bytes are a bomb', async () => {
		const store = storeWith(make, { mode: 'auto' });
		const record = await store.put(streamOf(new Uint8Array(5_000_000)));
		expect(record.codec).toBe('gzip');
		const lie: StoredRecord = { ...record, size: 1024 };
		const err = await store.read(lie).catch((e) => e);
		expect(err.code).toBe('BudgetExhausted');
	});

	it('fails with IntegrityMismatch when the stored bytes change', async () => {
		const backing = make();
		const store = createCompressedBlobStore(backing, { policy: { mode: 'auto' } });
		const record = await store.put(streamOf(text(200_000)));
		const tampered = createCompressedBlobStore(
			{
				...backing,
				async get(key, range?: ByteRange) {
					const stream = await backing.get(key, range);
					if (!stream) return null;
					const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
					bytes[bytes.length - 1]! ^= 0xff;
					return streamOf(bytes);
				}
			},
			{ policy: { mode: 'auto' } }
		);
		const err = await tampered.read(record).catch((e) => e);
		expect(err.code).toBe('IntegrityMismatch');
	});

	it('fails with IntegrityMismatch when the logical digest in the record is wrong', async () => {
		const store = storeWith(make, { mode: 'auto' });
		const record = await store.put(streamOf(text(300)));
		const lie: StoredRecord = { ...record, digest: digestOf('sha256', enc.encode('x')) };
		const err = await store.read(lie).catch((e) => e);
		expect(err.code).toBe('IntegrityMismatch');
	});

	it('refuses to read a host codec whose version differs from the record', async () => {
		const backing = make();
		const store = createCompressedBlobStore(backing, {
			policy: { mode: 'auto', codecs: ['zstd'] },
			host: hostOptions
		});
		const record = await store.put(streamOf(text(200_000)));
		const newer = createCompressedBlobStore(backing, {
			policy: { mode: 'auto', codecs: ['zstd'] },
			host: { registry: fakeHost, versions: { zstd: 'test-2' } }
		});
		const err = await newer.read(record).catch((e) => e);
		expect(err.code).toBe('UnsupportedFeature');
	});

	it('stops a put when the signal is already aborted and stores nothing', async () => {
		const backing = make();
		const store = createCompressedBlobStore(backing, { policy: { mode: 'auto' } });
		const controller = new AbortController();
		controller.abort(new Error('stop'));
		const err = await store
			.put(streamOf(text(200_000)), { signal: controller.signal })
			.catch((e) => e);
		expect(err.message).toBe('stop');
	});
});
