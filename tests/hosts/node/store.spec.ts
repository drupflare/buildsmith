/// <reference types="node" />
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { digestOf } from '../../../src/core/hash';
import {
	createFsBlobStore,
	createFsTreeStore,
	createNodeHost
} from '../../../src/hosts/node/store';
import { createMemoryBlobStore } from '../../../src/storage/cas';
import { createMemoryTreeStore } from '../../../src/storage/manifest';
import { blobStoreContract, treeStoreContract } from '../store-contract';

const roots: string[] = [];
const newRoot = () => {
	const root = mkdtempSync(join(tmpdir(), 'buildsmith-store-'));
	roots.push(root);
	return root;
};
const enc = new TextEncoder();

afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

blobStoreContract('memory', async () => createMemoryBlobStore());
treeStoreContract('memory', async () => createMemoryTreeStore());
blobStoreContract('node', async () => createFsBlobStore(newRoot()));
treeStoreContract('node', async () => createFsTreeStore(newRoot()));

describe('node store layout and safety', () => {
	it('writes a blob at root/<algorithm>/<2 hex>/<rest>', async () => {
		const root = newRoot();
		const store = createFsBlobStore(root);
		const bytes = enc.encode('layout');
		const digest = digestOf('sha256', bytes);
		const hex = digest.slice('sha256:'.length);
		await store.putVerified(digest, streamOf(bytes));
		expect(readFileSync(join(root, 'sha256', hex.slice(0, 2), hex.slice(2)))).toEqual(
			Buffer.from(bytes)
		);
		expect(readdirSync(join(root, 'tmp'))).toEqual([]);
	});

	it('leaves no temp file and no blob after an integrity mismatch', async () => {
		const root = newRoot();
		const store = createFsBlobStore(root);
		await expect(
			store.putVerified(
				digestOf('sha256', enc.encode('other')),
				streamOf(enc.encode('content'))
			)
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
		expect(readdirSync(join(root, 'tmp'))).toEqual([]);
		expect(await store.has(digestOf('sha256', enc.encode('content')))).toBe(false);
	});

	it('keeps blobs across store instances on the same root', async () => {
		const root = newRoot();
		const digest = await createFsBlobStore(root).putVerified(
			undefined,
			streamOf(enc.encode('kept'))
		);
		expect(await createFsBlobStore(root).has(digest)).toBe(true);
	});

	it('refuses a blob file that is a symbolic link', async () => {
		const root = newRoot();
		const store = createFsBlobStore(root);
		const bytes = enc.encode('target');
		const digest = digestOf('sha256', bytes);
		const hex = digest.slice('sha256:'.length);
		const dir = join(root, 'sha256', hex.slice(0, 2));
		mkdirSync(dir, { recursive: true });
		const outside = join(newRoot(), 'secret');
		writeFileSync(outside, bytes);
		symlinkSync(outside, join(dir, hex.slice(2)));
		await expect(store.get(digest)).rejects.toMatchObject({ code: 'PolicyDenied' });
		expect(await store.has(digest)).toBe(false);
	});

	it('refuses a directory inside the root that is a symbolic link', async () => {
		const root = newRoot();
		const outside = newRoot();
		const bytes = enc.encode('x');
		const digest = digestOf('sha256', bytes);
		const hex = digest.slice('sha256:'.length);
		mkdirSync(join(root, 'sha256'));
		symlinkSync(outside, join(root, 'sha256', hex.slice(0, 2)));
		const store = createFsBlobStore(root);
		await expect(store.get(digest)).rejects.toMatchObject({ code: 'PolicyDenied' });
		await expect(store.putVerified(digest, streamOf(bytes))).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		expect(readdirSync(outside)).toEqual([]);
	});

	it('recovers after a store directory is removed under a live store', async () => {
		const root = newRoot();
		const store = createFsBlobStore(root);
		await store.putVerified(undefined, streamOf(enc.encode('first')));
		rmSync(join(root, 'tmp'), { recursive: true });
		await expect(
			store.putVerified(undefined, streamOf(enc.encode('second')))
		).rejects.toMatchObject({ code: 'ENOENT' });
		const digest = await store.putVerified(undefined, streamOf(enc.encode('third')));
		expect(await store.has(digest)).toBe(true);
	});
});

describe('createNodeHost', () => {
	it('returns a host whose blobs and trees persist under the root', async () => {
		const root = newRoot();
		const host = createNodeHost({ root });
		const digest = await host.blobs.putVerified(undefined, streamOf(enc.encode('host')));
		const manifest = await host.trees.put([{ path: 'a.txt', mode: '100644', size: 4, digest }]);
		const again = createNodeHost({ root });
		expect(await again.blobs.has(digest)).toBe(true);
		expect(await again.trees.get(manifest.digest)).toEqual(manifest);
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
