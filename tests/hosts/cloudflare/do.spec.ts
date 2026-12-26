import { describe, expect, it } from 'vitest';
import type { Digest } from '../../../src/core/hash';
import { createDoBlobStore, createDoTreeStore } from '../../../src/hosts/cloudflare/do';
import { createMemoryBlobStore, readBytes } from '../../../src/storage/cas';
import { createMemoryTreeStore } from '../../../src/storage/manifest';
import { blobStoreContract, treeStoreContract } from '../store-contract';
import { fakeSqlStorage } from './fake-sql';

const MIB = 1024 * 1024;

blobStoreContract('memory', async () => createMemoryBlobStore());
treeStoreContract('memory', async () => createMemoryTreeStore());
blobStoreContract('durable object', async () => createDoBlobStore(fakeSqlStorage()));
treeStoreContract('durable object', async () => createDoTreeStore(fakeSqlStorage()));

describe('durable object blob store', () => {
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
});

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}
