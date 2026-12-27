import { describe, expect, it } from 'vitest';
import { bakeAssets, cacheHeaders, type AssetRules } from '../../src/bake/assets';
import type { BakeInput } from '../../src/bake/types';
import type { TreeEntry } from '../../src/core/types';
import { createMemoryBlobStore, putBytes } from '../../src/storage/cas';
import { buildManifest } from '../../src/storage/manifest';

const enc = new TextEncoder();
const dec = new TextDecoder();

const RULES: AssetRules = {
	under: ['core/', 'modules/'],
	serve: /\.(css|js|woff2?|png)$/i,
	skip: [/\/tests?\//i, /\.pcss\.css$/i]
};

async function inputOf(
	files: Record<string, string>,
	links: Record<string, string> = {}
): Promise<BakeInput> {
	const blobs = createMemoryBlobStore();
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		const bytes = enc.encode(text);
		const digest = await putBytes(blobs, bytes);
		entries.push({ path, mode: '100644', size: bytes.byteLength, digest });
	}
	for (const [path, target] of Object.entries(links)) {
		const bytes = enc.encode(target);
		const digest = await putBytes(blobs, bytes);
		entries.push({ path, mode: '120000', size: bytes.byteLength, digest, target });
	}
	return { tree: await buildManifest(entries), blobs };
}

describe('cacheHeaders', () => {
	it('gives one rule per prefix and extension, immutable only for versioned css and js', () => {
		const headers = cacheHeaders(
			['core/a.css', 'core/b.js', 'core/c.png', 'modules/d.css', 'other/e.css'],
			['core/', 'modules/']
		);

		expect(headers).toBe(
			'/core/*.css\n  Cache-Control: public, max-age=31536000, immutable\n' +
				'/core/*.js\n  Cache-Control: public, max-age=31536000, immutable\n' +
				'/core/*.png\n  Cache-Control: public, max-age=31536000\n' +
				'/modules/*.css\n  Cache-Control: public, max-age=31536000, immutable\n'
		);
	});
});

describe('bakeAssets', () => {
	it('keeps served files under the given prefixes and drops skipped ones', async () => {
		const input = await inputOf({
			'core/misc/drupal.js': 'a',
			'core/misc/drupal.pcss.css': 'source',
			'core/tests/a.js': 'test',
			'core/lib/Drupal.php': '<?php',
			'core/misc/x.JS': 'b',
			'modules/contrib/token/css/x.css': 'c',
			'themes/olivero/x.css': 'outside a served prefix'
		});

		const files = await bakeAssets(input, RULES);

		expect(files.map((f) => f.path)).toEqual([
			'core/misc/drupal.js',
			'core/misc/x.JS',
			'modules/contrib/token/css/x.css'
		]);
	});

	it('skips links and gitlinks, which a static copy never ships', async () => {
		const input = await inputOf({ 'core/b.js': 'b' }, { 'core/a.js': 'b.js' });

		const files = await bakeAssets(input, RULES);

		expect(files.map((f) => f.path)).toEqual(['core/b.js']);
	});

	it('serves each file at the path it was stored under, with its exact bytes', async () => {
		const input = await inputOf({ 'core/misc/drupal.js': 'console.log(1);\n' });

		const served = new Map(
			(await bakeAssets(input, RULES)).map((f) => [`/${f.path}`, f.bytes] as const)
		);

		expect(dec.decode(served.get('/core/misc/drupal.js'))).toBe('console.log(1);\n');
	});

	it('is the same bytes on every run', async () => {
		const input = await inputOf({ 'core/a.js': 'a', 'modules/b.css': 'b' });

		const first = await bakeAssets(input, RULES);
		const second = await bakeAssets(input, RULES);

		expect(second).toEqual(first);
	});

	it('refuses a tree whose blob the store does not hold', async () => {
		const input = await inputOf({ 'core/a.js': 'a' });
		const digest = input.tree.entries[0]!.digest!;
		await input.blobs.delete?.(digest);

		await expect(bakeAssets(input, RULES)).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
	});

	it('refuses a blob whose length differs from the entry size', async () => {
		const blobs = createMemoryBlobStore();
		const digest = await putBytes(blobs, enc.encode('five!'));
		const tree = await buildManifest([{ path: 'core/a.js', mode: '100644', size: 3, digest }]);

		await expect(bakeAssets({ tree, blobs }, RULES)).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
	});
});
