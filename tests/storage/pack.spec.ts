/// <reference types="node" />
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { BuildsmithError } from '../../src/core/errors';
import type { BlobStore, ByteRange, CompressionPolicy } from '../../src/core/types';
import { createFsBlobStore } from '../../src/hosts/node/store';
import { createMemoryBlobStore } from '../../src/storage/cas';
import { openPack, readPackMember, writePack, type PackFile } from '../../src/storage/pack';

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
			const root = mkdtempSync(join(tmpdir(), 'buildsmith-pack-'));
			roots.push(root);
			return createFsBlobStore(root);
		}
	]
];

const auto: CompressionPolicy = { mode: 'auto' };

function files(count: number): PackFile[] {
	const out: PackFile[] = [];
	for (let i = 0; i < count; i++) {
		const line = `module ${i} says hello to the world\n`;
		out.push({
			path: `web/modules/m${i}/file.txt`,
			bytes: enc.encode(line.repeat(20 + (i % 7)))
		});
	}
	return out;
}

/** Returns the bytes a store gives back for any read, changed by `damage`. */
function damaged(backing: BlobStore, damage: (bytes: Uint8Array) => Uint8Array): BlobStore {
	return {
		...backing,
		async get(key: Parameters<BlobStore['get']>[0], range?: ByteRange) {
			const stream = await backing.get(key, range);
			if (!stream) return null;
			const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
			return new ReadableStream({
				start(controller) {
					controller.enqueue(damage(bytes));
					controller.close();
				}
			});
		}
	};
}

describe.each(stores)('indexed packs on the %s store', (_name, make) => {
	it('packs many small files into cells and reads each one back', async () => {
		const blobs = make();
		const input = files(3000);
		const { digest } = await writePack(blobs, input, { policy: auto, cellBytes: 64 * 1024 });
		const pack = await openPack(blobs, digest);
		expect(pack.index.cells.length).toBeGreaterThan(1);
		expect(pack.index.members.length).toBe(3000);
		for (const file of input.filter((_, i) => i % 97 === 0)) {
			expect(await readPackMember(blobs, pack, file.path)).toEqual(file.bytes);
		}
	});

	it('gives a member larger than a cell a cell of its own', async () => {
		const blobs = make();
		const big = new Uint8Array(20_000);
		crypto.getRandomValues(big);
		const input = [
			...files(4),
			{ path: 'big.bin', bytes: big },
			...files(4).map((f) => ({ ...f, path: `after/${f.path}` }))
		];
		const { digest } = await writePack(blobs, input, { policy: auto, cellBytes: 8 * 1024 });
		const pack = await openPack(blobs, digest);
		const member = pack.members.get('big.bin')!;
		expect(member.storedSize).toBeGreaterThan(8 * 1024);
		expect(pack.index.members.filter((m) => m.cell === member.cell)).toHaveLength(1);
		expect(await readPackMember(blobs, pack, 'big.bin')).toEqual(big);
		expect(await readPackMember(blobs, pack, 'after/web/modules/m0/file.txt')).toEqual(
			files(1)[0]!.bytes
		);
	});

	it('reads one member with a range read of only its stored bytes', async () => {
		const backing = make();
		const { digest } = await writePack(backing, files(500), {
			policy: auto,
			cellBytes: 64 * 1024
		});
		const pack = await openPack(backing, digest);
		const path = 'web/modules/m250/file.txt';
		const member = pack.members.get(path)!;
		const spy = vi.spyOn(backing, 'get');
		await readPackMember(backing, pack, path);
		const cellReads = spy.mock.calls.filter(([key]) => key === pack.index.cells[member.cell]);
		expect(cellReads).toHaveLength(1);
		expect(cellReads[0]![1]).toEqual({ offset: member.offset, length: member.storedSize });
	});

	it('stores incompressible members raw inside a pack', async () => {
		const blobs = make();
		const noise = new Uint8Array(40_000);
		crypto.getRandomValues(noise);
		const input = [{ path: 'noise.bin', bytes: noise }, ...files(3)];
		const { digest } = await writePack(blobs, input, { policy: auto });
		const pack = await openPack(blobs, digest);
		expect(pack.members.get('noise.bin')!.codec).toBe('raw');
		expect(await readPackMember(blobs, pack, 'noise.bin')).toEqual(noise);
	});

	it('returns null for a path the pack does not hold', async () => {
		const blobs = make();
		const { digest } = await writePack(blobs, files(3), { policy: auto });
		const pack = await openPack(blobs, digest);
		expect(await readPackMember(blobs, pack, 'missing.txt')).toBeNull();
	});

	it('refuses a pack with a duplicate path rather than keeping one of them', async () => {
		const blobs = make();
		const dup = [...files(2), files(1)[0]!];
		const err = await writePack(blobs, dup, { policy: auto }).catch((e) => e);
		expect(err).toBeInstanceOf(BuildsmithError);
		expect(err.code).toBe('Conflict');
	});

	it('fails with IntegrityMismatch when a cell changes after it was written', async () => {
		const backing = make();
		const { digest } = await writePack(backing, files(200), {
			policy: auto,
			cellBytes: 16 * 1024
		});
		const pack = await openPack(backing, digest);
		const tampered = damaged(backing, (bytes) => {
			bytes[0]! ^= 0xff;
			return bytes;
		});
		const err = await readPackMember(tampered, pack, 'web/modules/m0/file.txt').catch((e) => e);
		expect(err.code).toBe('IntegrityMismatch');
	});

	it('fails with IntegrityMismatch when the index changes after it was written', async () => {
		const backing = make();
		const { digest } = await writePack(backing, files(3), { policy: auto });
		const tampered = damaged(backing, (bytes) => {
			bytes[bytes.length - 2]! ^= 0x01;
			return bytes;
		});
		const err = await openPack(tampered, digest).catch((e) => e);
		expect(err.code).toBe('IntegrityMismatch');
	});

	it('fails with IntegrityMismatch when a cell the index names is gone', async () => {
		const backing = make();
		const { digest } = await writePack(backing, files(3), { policy: auto });
		const pack = await openPack(backing, digest);
		const gone: BlobStore = { ...backing, get: async () => null };
		const err = await readPackMember(gone, pack, 'web/modules/m0/file.txt').catch((e) => e);
		expect(err.code).toBe('IntegrityMismatch');
	});

	it('stops a write when the signal is aborted', async () => {
		const blobs = make();
		const controller = new AbortController();
		controller.abort(new Error('stop'));
		const err = await writePack(blobs, files(10), {
			policy: auto,
			signal: controller.signal
		}).catch((e) => e);
		expect(err.message).toBe('stop');
	});
});
