import { tarStream } from '@drupflare/untarl';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gzip } from '../../../src/archive/gzip';
import { formatSums, openPayload, payloadName, type FetchLike } from '../../../src/bake/payload';
import { sha256Hex } from '../../../src/core/hash';
import { loadRuntime, pinnedPack, writePayload } from '../../../src/hosts/node/load-runtime';

const enc = new TextEncoder();
const CDN = 'https://cdn.test';

/** a payload tarball carrying `files` exactly as given */
async function tarballOf(files: Record<string, string>): Promise<Uint8Array> {
	const entries = Object.entries(files).map(([path, text]) => ({
		path,
		bytes: enc.encode(text)
	}));
	const manifest = {
		name: 'drupflare-worker-payload',
		version: 1,
		release: '1.2.3',
		commit: 'abc123',
		interpreter: [],
		files: entries.map((e) => ({
			path: e.path,
			bytes: e.bytes.byteLength,
			sha256: sha256Hex(e.bytes)
		})),
		totals: {
			files: entries.length,
			bytes: entries.reduce((sum, e) => sum + e.bytes.byteLength, 0)
		}
	};
	const members = [
		{ path: 'manifest.json', bytes: enc.encode(JSON.stringify(manifest)) },
		...entries
	].map((e) => ({ path: e.path, size: e.bytes.byteLength, body: e.bytes }));
	return new Uint8Array(await new Response(gzip(tarStream(members))).arrayBuffer());
}

/** a release served from a fake host, carrying `files` exactly as given */
async function release(files: Record<string, string>): Promise<FetchLike> {
	const tarball = await tarballOf(files);
	const name = payloadName('1.2.3');
	const sums = formatSums(name, sha256Hex(tarball));
	return async (url, init) => {
		const path = new URL(url).pathname;
		if (path.endsWith('/SHA256SUMS'))
			return new Response(init?.method === 'HEAD' ? null : sums);
		if (path.endsWith(name)) return new Response(tarball);
		return new Response('no', { status: 404 });
	};
}

/** a checkout whose source pins the Drupal pack at this digest and length */
async function pinCheckout(root: string, digest: string, length: number): Promise<void> {
	await mkdir(join(root, 'src/ops/generated'), { recursive: true });
	await writeFile(
		join(root, 'src/ops/generated/core-pack.ts'),
		`export const CORE_PACK_DIGEST = '${digest}';\nexport const CORE_PACK_LENGTH = ${length};\n`
	);
}

const PACK = 'PACK';
const PACK_DIGEST = sha256Hex(enc.encode(PACK));

describe('pinnedPack', () => {
	it('reads nothing when the checkout has no generated pin', async () => {
		const root = await mkdtemp(join(tmpdir(), 'buildsmith-pin-'));
		expect(pinnedPack(root)).toBeUndefined();
		await rm(root, { recursive: true });
	});

	it('reads the digest and length the source pins', async () => {
		const root = await mkdtemp(join(tmpdir(), 'buildsmith-pin-'));
		await pinCheckout(root, PACK_DIGEST, PACK.length);
		expect(pinnedPack(root)).toEqual({ digest: PACK_DIGEST, length: PACK.length });
		await rm(root, { recursive: true });
	});
});

describe('loadRuntime', () => {
	it('writes a file the release carries even when the plan does not list it', async () => {
		const root = await mkdtemp(join(tmpdir(), 'buildsmith-load-'));
		const fetch = await release({
			'assets/driver.json': '{}',
			'assets/added-later.json': '{"a":1}'
		});

		await loadRuntime(root, { tag: '1.2.3', origins: [CDN] }, { fetch });

		expect(await readFile(join(root, 'assets/added-later.json'), 'utf8')).toBe('{"a":1}');
		await rm(root, { recursive: true });
	});

	it('refuses a payload whose pack differs from the checkout pin and writes nothing', async () => {
		const root = await mkdtemp(join(tmpdir(), 'buildsmith-load-'));
		await pinCheckout(root, 'a'.repeat(64), PACK.length);
		const fetch = await release({
			'assets/driver.json': '{}',
			'assets/drupal-pf/core.pf.bin': PACK
		});

		await expect(
			loadRuntime(root, { tag: '1.2.3', origins: [CDN] }, { fetch })
		).rejects.toThrow('The payload carries a different pack');
		expect(existsSync(join(root, 'assets/driver.json'))).toBe(false);
		await rm(root, { recursive: true });
	});

	it('loads a payload whose pack matches the checkout pin', async () => {
		const root = await mkdtemp(join(tmpdir(), 'buildsmith-load-'));
		await pinCheckout(root, PACK_DIGEST, PACK.length);
		const fetch = await release({
			'assets/driver.json': '{}',
			'assets/drupal-pf/core.pf.bin': PACK
		});

		await loadRuntime(root, { tag: '1.2.3', origins: [CDN] }, { fetch });

		expect(await readFile(join(root, 'assets/drupal-pf/core.pf.bin'), 'utf8')).toBe(PACK);
		await rm(root, { recursive: true });
	});

	it('checks the pin the caller passes over the one the checkout names', async () => {
		const root = await mkdtemp(join(tmpdir(), 'buildsmith-load-'));
		await pinCheckout(root, 'a'.repeat(64), PACK.length);
		const fetch = await release({ 'assets/drupal-pf/core.pf.bin': PACK });

		await loadRuntime(
			root,
			{ tag: '1.2.3', origins: [CDN] },
			{ fetch, pin: { digest: PACK_DIGEST, length: PACK.length } }
		);

		expect(await readFile(join(root, 'assets/drupal-pf/core.pf.bin'), 'utf8')).toBe(PACK);
		await rm(root, { recursive: true });
	});

	it('leaves a kept directory as it is', async () => {
		const root = await mkdtemp(join(tmpdir(), 'buildsmith-load-'));
		await mkdir(join(root, 'assets/drupal-sql'), { recursive: true });
		await writeFile(join(root, 'assets/drupal-sql/site.sqlite'), 'user db');
		const fetch = await release({
			'assets/driver.json': '{}',
			'assets/drupal-sql/0001.json': 'shipped'
		});

		await loadRuntime(
			root,
			{ tag: '1.2.3', origins: [CDN] },
			{ fetch, keep: ['assets/drupal-sql'] }
		);

		expect(await readFile(join(root, 'assets/drupal-sql/site.sqlite'), 'utf8')).toBe('user db');
		expect(existsSync(join(root, 'assets/drupal-sql/0001.json'))).toBe(false);
		expect(await readFile(join(root, 'assets/driver.json'), 'utf8')).toBe('{}');
		await rm(root, { recursive: true });
	});
});

describe('writePayload', () => {
	it('writes an opened tarball through the same plan loadRuntime uses', async () => {
		const root = await mkdtemp(join(tmpdir(), 'buildsmith-write-'));
		const opened = await openPayload(
			await tarballOf({
				'assets/driver.json': '{}',
				'assets/added-later.json': '{"a":1}'
			})
		);

		const report = writePayload(root, opened);

		expect(report.manifest.release).toBe('1.2.3');
		expect(await readFile(join(root, 'assets/added-later.json'), 'utf8')).toBe('{"a":1}');
		await rm(root, { recursive: true });
	});

	it('refuses a pack that differs from the checkout pin before writing', async () => {
		const root = await mkdtemp(join(tmpdir(), 'buildsmith-write-'));
		await pinCheckout(root, 'a'.repeat(64), PACK.length);
		const opened = await openPayload(
			await tarballOf({
				'assets/driver.json': '{}',
				'assets/drupal-pf/core.pf.bin': PACK
			})
		);

		expect(() => writePayload(root, opened)).toThrow('The payload carries a different pack');
		expect(existsSync(join(root, 'assets/driver.json'))).toBe(false);
		await rm(root, { recursive: true });
	});

	it('refuses a hand-built payload that names a path outside its roots', async () => {
		const root = await mkdtemp(join(tmpdir(), 'buildsmith-write-'));
		const opened = await openPayload(await tarballOf({ 'assets/driver.json': '{}' }));
		opened.files.push({ path: '.git/hooks/post-checkout', bytes: new Uint8Array(1) });

		expect(() => writePayload(root, opened)).toThrow('outside its roots');
		expect(existsSync(join(root, '.git'))).toBe(false);
		expect(existsSync(join(root, 'assets/driver.json'))).toBe(false);
		await rm(root, { recursive: true });
	});
});
