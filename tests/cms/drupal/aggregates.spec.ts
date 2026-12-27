import { describe, expect, it } from 'vitest';
import type { BakeInput, BakedFile } from '../../../src/bake/types';
import {
	bakeAggregates,
	bakeDrupalStatic,
	readLibraries,
	rebaseCssUrls
} from '../../../src/cms/drupal/aggregates';
import { sha256Hex } from '../../../src/core/hash';
import type { TreeEntry } from '../../../src/core/types';
import { createMemoryBlobStore, putBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';

const enc = new TextEncoder();
const dec = new TextDecoder();

const LIBRARIES = `global-styling:
  css:
    base:
      css/base/base.css: {}
    layout:
      css/layout/layout.css: {}
  js:
    js/main.js: {}
https://cdn.example/x.js:
  js:
    https://cdn.example/x.js: {}
`;

const FILES: Record<string, string> = {
	'core/themes/olivero/olivero.libraries.yml': LIBRARIES,
	'core/themes/olivero/css/base/base.css': '@font-face{src:url(../../fonts/a.woff2)}',
	'core/themes/olivero/css/layout/layout.css': '.a{color:red}',
	'core/themes/olivero/js/main.js': 'console.log(1)'
};

async function inputOf(files: Record<string, string>): Promise<BakeInput> {
	const blobs = createMemoryBlobStore();
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		const bytes = enc.encode(text);
		const digest = await putBytes(blobs, bytes);
		entries.push({ path, mode: '100644', size: bytes.byteLength, digest });
	}
	return { tree: await buildManifest(entries), blobs };
}

/** Reads the output the way the worker does: a URL path is the tree path with a leading slash. */
function served(files: BakedFile[]): Map<string, Uint8Array> {
	return new Map(files.map((f) => [`/${f.path}`, f.bytes] as const));
}

describe('readLibraries', () => {
	it('reads each library in declaration order and skips files under vendor', async () => {
		const input = await inputOf({
			...FILES,
			'vendor/x/x.libraries.yml': 'hidden:\n  js:\n    a.js: {}\n'
		});

		const { libraries, skipped } = await readLibraries(input);

		expect(libraries).toEqual([
			{
				id: 'olivero/global-styling',
				css: [
					'core/themes/olivero/css/base/base.css',
					'core/themes/olivero/css/layout/layout.css'
				],
				js: ['core/themes/olivero/js/main.js']
			},
			{ id: 'olivero/https', css: [], js: [] }
		]);
		expect(skipped).toBe(0);
	});

	it('counts a library name it cannot parse', async () => {
		const input = await inputOf({
			'core/x.libraries.yml': 'bad name:\n  js:\n    a.js: {}\n'
		});

		const { libraries, skipped } = await readLibraries(input);

		expect(libraries).toEqual([]);
		expect(skipped).toBe(1);
	});
});

describe('rebaseCssUrls', () => {
	it('rewrites a relative target to the path it resolved to in the source', () => {
		const css = 'src:url(../../fonts/a.woff2)';

		expect(rebaseCssUrls(css, '/core/themes/olivero/css/base/base.css')).toBe(
			'src:url(/core/themes/olivero/fonts/a.woff2)'
		);
	});

	it('leaves absolute, scheme, protocol-relative and fragment targets alone', () => {
		const css = 'a{b:url(/x.svg)} c{d:url(https://e/f.png)} g{h:url(//i/j.png)} k{l:url(#m)}';

		expect(rebaseCssUrls(css, '/core/a/b.css')).toBe(css);
	});
});

describe('bakeAggregates', () => {
	it('writes one content-named aggregate per library kind and a manifest the worker reads', async () => {
		const out = served(await bakeAggregates(await inputOf(FILES)));

		const manifest = JSON.parse(dec.decode(out.get('/agg/manifest.json')));
		const css = manifest.libraries['olivero/global-styling'].css as string;
		const js = manifest.libraries['olivero/global-styling'].js as string;

		expect(css).toMatch(/^[0-9a-f]{16}\.css$/);
		expect(js).toMatch(/^[0-9a-f]{16}\.js$/);
		expect(dec.decode(out.get(`/agg/${css}`))).toBe(
			'/* base.css */\n' +
				'@font-face{src:url(/core/themes/olivero/fonts/a.woff2)}\n' +
				'/* layout.css */\n' +
				'.a{color:red}\n'
		);
		expect(dec.decode(out.get(`/agg/${js}`))).toBe('/* main.js */\nconsole.log(1)\n;\n');
	});

	it('names each aggregate by the hash of its bytes', async () => {
		const out = served(await bakeAggregates(await inputOf(FILES)));
		const manifest = JSON.parse(dec.decode(out.get('/agg/manifest.json')));
		const css = manifest.libraries['olivero/global-styling'].css as string;

		expect(css).toBe(`${sha256Hex(out.get(`/agg/${css}`)!).slice(0, 16)}.css`);
	});

	it('lists the web path of every source file each aggregate replaces', async () => {
		const out = served(await bakeAggregates(await inputOf(FILES)));
		const manifest = JSON.parse(dec.decode(out.get('/agg/manifest.json')));

		expect(manifest.files['olivero/global-styling']).toEqual({
			css: [
				'/core/themes/olivero/css/base/base.css',
				'/core/themes/olivero/css/layout/layout.css'
			],
			js: ['/core/themes/olivero/js/main.js']
		});
	});

	it('leaves out a file the tree does not hold and still lists it in the manifest', async () => {
		const { 'core/themes/olivero/css/layout/layout.css': _, ...rest } = FILES;
		const out = served(await bakeAggregates(await inputOf(rest)));
		const manifest = JSON.parse(dec.decode(out.get('/agg/manifest.json')));
		const css = manifest.libraries['olivero/global-styling'].css as string;

		expect(dec.decode(out.get(`/agg/${css}`))).toBe(
			'/* base.css */\n@font-face{src:url(/core/themes/olivero/fonts/a.woff2)}\n'
		);
		expect(manifest.files['olivero/global-styling'].css).toHaveLength(2);
	});

	it('drops a library with no readable file, so its tags stay in the page', async () => {
		const out = served(
			await bakeAggregates(
				await inputOf({
					'core/x.libraries.yml': 'gone:\n  js:\n    missing.js: {}\n'
				})
			)
		);
		const manifest = JSON.parse(dec.decode(out.get('/agg/manifest.json')));

		expect(manifest.libraries).toEqual({});
		expect([...out.keys()]).toEqual(['/agg/manifest.json']);
	});

	it('keeps the source bytes, byte order mark included', async () => {
		const out = served(
			await bakeAggregates(
				await inputOf({
					...FILES,
					'core/themes/olivero/js/main.js': '\uFEFFx()'
				})
			)
		);
		const manifest = JSON.parse(dec.decode(out.get('/agg/manifest.json')));
		const js = manifest.libraries['olivero/global-styling'].js as string;

		expect(dec.decode(out.get(`/agg/${js}`))).toBe('/* main.js */\n\uFEFFx()\n;\n');
	});

	it('is the same bytes on every run', async () => {
		const input = await inputOf(FILES);

		expect(await bakeAggregates(input)).toEqual(await bakeAggregates(input));
	});
});

describe('bakeDrupalStatic', () => {
	it('copies served files under core, modules and themes and nothing else', async () => {
		const input = await inputOf({
			'core/misc/drupal.js': 'a',
			'core/tests/t.js': 'skip',
			'modules/contrib/token/x.css': 'b',
			'themes/olivero/logo.png': 'c',
			'sites/default/x.js': 'outside'
		});

		const files = await bakeDrupalStatic(input);

		expect(files.map((f) => f.path)).toEqual([
			'core/misc/drupal.js',
			'modules/contrib/token/x.css',
			'themes/olivero/logo.png'
		]);
	});
});
