import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { installLock } from '../../src/composer/install';
import { parseLock, type ParsedLock } from '../../src/composer/lock';
import type { PatchSet, PatchSpec } from '../../src/composer/patches';
import { createMemoryPreparedStore, installPrepared } from '../../src/composer/prepared';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { hashBytes, toHex } from '../../src/core/hash';
import type { Policy, TreeManifest } from '../../src/core/types';
import { createMemoryBlobStore, readBytes } from '../../src/storage/cas';
import ginPatch from '../archive/fixtures/gin--2026-11-18--3583491--mr-785.patch?raw';
import ginOriginal from '../archive/fixtures/targets/gin-views-view-field--status.html.twig?raw';

const enc = (text: string) => new TextEncoder().encode(text);

const POLICY: Policy = {
	lock: 'prefer',
	objective: 'latency',
	compression: { mode: 'auto' },
	trustScope: 'test',
	budget: defaultBudget('latency')
};

interface Pkg {
	name: string;
	url: string;
	version?: string;
	type?: string;
}

const PKG_A: Pkg = { name: 'acme/a', url: 'https://packages.test/a.zip' };
const PKG_B: Pkg = { name: 'acme/b', url: 'https://packages.test/b-1.zip' };
const PKG_B2: Pkg = { name: 'acme/b', url: 'https://packages.test/b-2.zip', version: '2.0.0' };
const PKG_C: Pkg = { name: 'acme/c', url: 'https://packages.test/c.zip' };
const GIN: Pkg = {
	name: 'drupal/gin',
	type: 'drupal-theme',
	url: 'https://packages.test/gin.zip'
};
const GIN_FILE = 'templates/views/views-view-field--status.html.twig';
const GIN_INSTALLED = `themes/gin/${GIN_FILE}`;
const GIN_PATCH_URL = 'https://patches.test/gin.patch';

const zipOf = (text: string) => zipSync({ 'top-1.0/src/file.php': enc(text) });
const ginZip = zipSync({ [`gin-3.0/${GIN_FILE}`]: enc(ginOriginal) });

function lockOf(packages: Pkg[]): ParsedLock {
	return parseLock({
		'content-hash': 'x',
		packages: packages.map((p) => ({
			name: p.name,
			version: p.version ?? '1.0.0',
			type: p.type ?? 'library',
			dist: { type: 'zip', url: p.url },
			require: {},
			autoload: {}
		})),
		'packages-dev': []
	});
}

function fakeHost() {
	const served = new Map<string, Uint8Array | string>();
	const hits: string[] = [];
	const fetchFn = async (input: string | URL | Request) => {
		const url = String(input);
		hits.push(url);
		const item = served.get(url);
		if (item === undefined) return new Response('missing', { status: 404 });
		return new Response(item as BodyInit, { status: 200 });
	};
	return { fetch: fetchFn as unknown as typeof fetch, hits, served };
}

function serveAll(fake: ReturnType<typeof fakeHost>) {
	fake.served.set(PKG_A.url, zipOf('a'));
	fake.served.set(PKG_B.url, zipOf('b 1'));
	fake.served.set(PKG_B2.url, zipOf('b 2'));
	fake.served.set(PKG_C.url, zipOf('c'));
	fake.served.set(GIN.url, ginZip);
	fake.served.set(GIN_PATCH_URL, ginPatch);
}

function inputs(
	lock: ParsedLock,
	fake: ReturnType<typeof fakeHost>,
	blobs: ReturnType<typeof createMemoryBlobStore>
) {
	return {
		lock,
		composerJson: {},
		host: { fetch: fake.fetch, blobs, credentials: { lease: async () => null } },
		meter: new BudgetMeter(defaultBudget('latency')),
		policy: POLICY
	};
}

async function textOf(
	manifest: TreeManifest,
	blobs: ReturnType<typeof createMemoryBlobStore>,
	path: string
) {
	const entry = manifest.entries.find((e) => e.path === path);
	if (!entry?.digest) return undefined;
	const bytes = await readBytes(blobs, entry.digest);
	return bytes ? new TextDecoder().decode(bytes) : undefined;
}

describe('installPrepared', () => {
	it('returns the stored tree with no fetch when the key hits', async () => {
		const fake = fakeHost();
		serveAll(fake);
		const blobs = createMemoryBlobStore();
		const store = createMemoryPreparedStore();
		const lock = lockOf([PKG_A, PKG_B]);

		const first = await installPrepared({ ...inputs(lock, fake, blobs), store });
		expect(first.mode).toBe('full');

		fake.hits.length = 0;
		const second = await installPrepared({ ...inputs(lock, fake, blobs), store });
		expect(second.mode).toBe('hit');
		expect(fake.hits).toEqual([]);
		expect(second.manifest).toEqual(first.manifest);
	});

	it('fetches only the upgraded package and matches a clean install', async () => {
		const fake = fakeHost();
		serveAll(fake);
		const blobs = createMemoryBlobStore();
		const store = createMemoryPreparedStore();

		const first = await installPrepared({
			...inputs(lockOf([PKG_A, PKG_B]), fake, blobs),
			store
		});
		fake.hits.length = 0;

		const lock = lockOf([PKG_A, PKG_B2]);
		const next = await installPrepared({
			...inputs(lock, fake, blobs),
			store,
			previous: first.record
		});
		expect(next.mode).toBe('delta');
		expect(fake.hits).toEqual([PKG_B2.url]);
		expect(await textOf(next.manifest, blobs, 'vendor/acme/b/src/file.php')).toBe('b 2');

		const clean = await installLock(inputs(lock, fake, createMemoryBlobStore()));
		expect(next.manifest).toEqual(clean.manifest);
	});

	it('adds and removes packages and matches a clean install', async () => {
		const fake = fakeHost();
		serveAll(fake);
		const blobs = createMemoryBlobStore();
		const store = createMemoryPreparedStore();

		const first = await installPrepared({
			...inputs(lockOf([PKG_A, PKG_B]), fake, blobs),
			store
		});
		fake.hits.length = 0;

		const lock = lockOf([PKG_A, PKG_C]);
		const next = await installPrepared({
			...inputs(lock, fake, blobs),
			store,
			previous: first.record
		});
		expect(next.mode).toBe('delta');
		expect(fake.hits).toEqual([PKG_C.url]);
		expect(next.manifest.entries.some((e) => e.path.startsWith('vendor/acme/b/'))).toBe(false);

		const clean = await installLock(inputs(lock, fake, createMemoryBlobStore()));
		expect(next.manifest).toEqual(clean.manifest);
	});

	it('rebuilds a patched package when its patch set changes', async () => {
		const fake = fakeHost();
		serveAll(fake);
		const blobs = createMemoryBlobStore();
		const store = createMemoryPreparedStore();
		const lock = lockOf([GIN, PKG_A]);
		const gin: PatchSpec = {
			description: 'fix: gin status field',
			url: GIN_PATCH_URL,
			sha256: toHex(hashBytes('sha256', enc(ginPatch))),
			depth: 1,
			source: 'root'
		};
		const patches: PatchSet = new Map([['drupal/gin', [gin]]]);

		const first = await installPrepared({ ...inputs(lock, fake, blobs), store, patches });
		expect(await textOf(first.manifest, blobs, GIN_INSTALLED)).not.toBe(ginOriginal);

		fake.hits.length = 0;
		const next = await installPrepared({
			...inputs(lock, fake, blobs),
			store,
			previous: first.record
		});
		expect(next.mode).toBe('delta');
		expect(fake.hits).toEqual([]);
		expect(await textOf(next.manifest, blobs, GIN_INSTALLED)).toBe(ginOriginal);

		const clean = await installLock(inputs(lock, fake, createMemoryBlobStore()));
		expect(next.manifest).toEqual(clean.manifest);
	});

	it('falls back to a full install when a stored blob is missing', async () => {
		const fake = fakeHost();
		serveAll(fake);
		const blobs = createMemoryBlobStore();
		const store = createMemoryPreparedStore();
		const lock = lockOf([PKG_A, PKG_B]);

		const first = await installPrepared({ ...inputs(lock, fake, blobs), store });
		const missing = first.manifest.entries.find((e) => e.path === 'vendor/acme/a/src/file.php');
		await blobs.delete(missing!.digest!);

		const next = await installPrepared({
			...inputs(lock, fake, blobs),
			store,
			previous: first.record
		});
		expect(next.mode).toBe('full');

		const clean = await installLock(inputs(lock, fake, createMemoryBlobStore()));
		expect(next.manifest).toEqual(clean.manifest);
	});
});
