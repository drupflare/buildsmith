import { LanePool, serveLane } from '@gmitch215/folio/workers';
import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readZipTree } from '../../../src/archive';
import { defaultLimits } from '../../../src/archive/limits';
import { defaultBudget } from '../../../src/core/budget';
import { BuildsmithError } from '../../../src/core/errors';
import type { BlobStore, Digest, TreeManifest } from '../../../src/core/types';
import { bakeTasks } from '../../../src/hosts/cloudflare/bake-tasks';
import {
	extractOnLanes,
	fetchOnLanes,
	type ExtractSpec
} from '../../../src/hosts/cloudflare/lanes';
import { createMemoryBlobStore, putBytes } from '../../../src/storage/cas';
import { lazyPack } from '../../../src/storage/lazy-pack';
import { buildManifest } from '../../../src/storage/manifest';
import { Vfs } from '../../../src/storage/vfs';
import { fakeSqlStorage } from './fake-sql';

const limits = defaultLimits(defaultBudget('latency'));
const text = (value: string) => new TextEncoder().encode(value);

function noise(length: number): Uint8Array {
	const out = new Uint8Array(length);
	let seed = 7;
	for (let i = 0; i < length; i++) {
		seed = (seed * 1103515245 + 12345) >>> 0;
		out[i] = seed >>> 24;
	}
	return out;
}

const archives = {
	'https://example.test/core.zip': zipSync({
		'core-10.0/composer.json': text('{"name":"drupal/core"}'),
		'core-10.0/src/Kernel.php': text('<?php\n'.repeat(4000)),
		'core-10.0/LICENSE.txt': text('GPL'),
		'core-10.0/images/logo.bin': noise(3000)
	}),
	'https://example.test/mod.zip': zipSync({
		'mod-2.1/mod.info.yml': text('name: mod'),
		'mod-2.1/src/Plugin.php': text('<?php class P {}\n'.repeat(500))
	}),
	'https://example.test/lib.zip': zipSync({
		'lib-3.0/src/Lib.php': text('<?php'),
		'lib-3.0/data/random.bin': noise(2048)
	})
};

const dirs = [
	['https://example.test/core.zip', 'vendor/drupal/core'],
	['https://example.test/mod.zip', 'web/modules/mod'],
	['https://example.test/lib.zip', 'vendor/acme/lib']
] as const;

function laneSetup(blobs: BlobStore, fetch: typeof globalThis.fetch) {
	const lane = serveLane(bakeTasks({ blobs, limits, fetch }));
	const pool: LanePool = new LanePool(fakeSqlStorage(), {
		width: 2,
		transport: { work: () => lane.work(pool) }
	});
	return pool;
}

async function serialTree(blobs: BlobStore): Promise<TreeManifest> {
	const vfs = new Vfs(await buildManifest([]), blobs);
	for (const [url, dir] of dirs) {
		for await (const file of readZipTree(archives[url], limits, {
			strip: 'auto',
			links: 'keep'
		})) {
			vfs.write(`${dir}/${file.path}`, file.bytes, { executable: (file.mode & 0o111) !== 0 });
		}
	}
	return vfs.commit();
}

const fakeFetch = (async (url: string) =>
	new Response(archives[url as keyof typeof archives])) as typeof globalThis.fetch;

describe('lanes bake', () => {
	it('fetches, extracts and packs to the same tree and pack as the serial path', async () => {
		const serialBlobs = createMemoryBlobStore();
		const serial = await serialTree(serialBlobs);

		const blobs = createMemoryBlobStore();
		const pool = laneSetup(blobs, fakeFetch);
		const digests = await fetchOnLanes(
			pool,
			'b1',
			dirs.map(([url]) => url)
		);
		expect(digests).toEqual(
			await Promise.all(dirs.map(([url]) => putBytes(createMemoryBlobStore(), archives[url])))
		);
		const specs: ExtractSpec[] = dirs.map(([, dir], i) => ({ digest: digests[i]!, dir }));
		const { tree, pack: packed } = await extractOnLanes(pool, blobs, 'b1', specs);
		expect(tree.digest).toBe(serial.digest);
		expect(tree.entries).toEqual(serial.entries);

		const expected = await lazyPack(serial, serialBlobs);
		expect(packed.index).toEqual(expected.index);
		expect(packed.blob).toEqual(expected.blob);
		expect(packed.index.some((entry) => entry.s === 1)).toBe(true);
		expect(packed.index.some((entry) => entry.s === undefined)).toBe(true);
	});

	it('refuses an archive with a .git entry, and the phase names the failure', async () => {
		const blobs = createMemoryBlobStore();
		const pool = laneSetup(blobs, fakeFetch);
		const bad = await putBytes(blobs, zipSync({ 'bad-1.0/.git/config': text('[core]') }));
		const error = await extractOnLanes(pool, blobs, 'bad', [
			{ digest: bad, dir: 'vendor/bad' }
		]).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(BuildsmithError);
		expect((error as Error).message).toMatch(/failed/);
	});

	it('reports a missing archive as unsatisfiable instead of extracting nothing', async () => {
		const blobs = createMemoryBlobStore();
		const pool = laneSetup(blobs, fakeFetch);
		const missing = ('sha256:' + '0'.repeat(64)) as Digest;
		const error = await extractOnLanes(pool, blobs, 'miss', [
			{ digest: missing, dir: 'vendor/x' }
		]).catch((caught: unknown) => caught);
		expect((error as BuildsmithError).code).toBe('Unsatisfiable');
	});

	it('calls fetch with no receiver, as workerd requires', async () => {
		const strict = function (this: unknown, url: string) {
			if (this !== undefined && this !== globalThis)
				throw new TypeError('Illegal invocation');
			return fakeFetch(url);
		} as unknown as typeof globalThis.fetch;
		const blobs = createMemoryBlobStore();
		const pool = laneSetup(blobs, strict);
		const [digest] = await fetchOnLanes(pool, 'w', ['https://example.test/core.zip']);
		expect(digest).toBe(await putBytes(createMemoryBlobStore(), archives[dirs[0][0]]));
	});

	it('refuses a non-https or private URL before any request is sent', async () => {
		const calls: string[] = [];
		const spy = (async (url: string) => {
			calls.push(url);
			return new Response(new Uint8Array(1));
		}) as typeof globalThis.fetch;
		for (const target of [
			'http://example.test/a.zip',
			'https://127.0.0.1/a.zip',
			'https://localhost/a.zip'
		]) {
			const pool = laneSetup(createMemoryBlobStore(), spy);
			await expect(fetchOnLanes(pool, 's', [target])).rejects.toThrow(/failed/);
		}
		expect(calls).toEqual([]);
	});

	it('checks every redirect hop, so a public URL cannot bounce to a private host', async () => {
		const calls: string[] = [];
		const bounce = (async (url: string) => {
			calls.push(url);
			return new Response(null, {
				status: 302,
				headers: { location: 'https://10.0.0.5/a.zip' }
			});
		}) as typeof globalThis.fetch;
		const pool = laneSetup(createMemoryBlobStore(), bounce);
		await expect(fetchOnLanes(pool, 's', ['https://example.test/a.zip'])).rejects.toThrow(
			/failed/
		);
		expect(new Set(calls)).toEqual(new Set(['https://example.test/a.zip']));
	});
});
