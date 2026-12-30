import { describe, expect, it } from 'vitest';
import {
	APP_STATIC_BEGIN,
	appStaticFiles,
	appStaticIgnoreBlock,
	appStaticPlan,
	appStaticRoots,
	refuseReservedRoots,
	withAppStaticBlock
} from '../../src/apps/static';
import type { BakeInput } from '../../src/bake/types';
import { BuildsmithError } from '../../src/core/errors';
import type { TreeEntry } from '../../src/core/types';
import { createMemoryBlobStore, putBytes } from '../../src/storage/cas';
import { buildManifest } from '../../src/storage/manifest';

const enc = new TextEncoder();

async function inputOf(
	files: Record<string, string>,
	links: Record<string, string> = {}
): Promise<BakeInput> {
	const blobs = createMemoryBlobStore();
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		const bytes = enc.encode(text);
		entries.push({
			path,
			mode: '100644',
			size: bytes.byteLength,
			digest: await putBytes(blobs, bytes)
		});
	}
	for (const [path, target] of Object.entries(links)) {
		const bytes = enc.encode(target);
		entries.push({
			path,
			mode: '120000',
			size: bytes.byteLength,
			digest: await putBytes(blobs, bytes),
			target
		});
	}
	return { tree: await buildManifest(entries), blobs };
}

const BASE = '/*\n!/robots.txt\n';

describe('appStaticFiles', () => {
	it('serves the public tree at its own paths, minus PHP and dotfiles', async () => {
		const input = await inputOf({
			'public/index.php': '<?php',
			'public/.htaccess': 'deny all',
			'public/css/app.css': 'body{}',
			'public/js/app.js': 'x',
			'public/favicon.ico': 'ico',
			'public/.well-known/security.txt': 'contact',
			'app/Http/Kernel.php': '<?php'
		});
		const paths = (await appStaticFiles(input)).map((file) => file.path);
		expect(paths.sort()).toEqual(['css/app.css', 'favicon.ico', 'js/app.js']);
	});

	it('leaves out a public/storage directory of runtime uploads', async () => {
		const input = await inputOf({
			'public/css/app.css': 'body{}',
			'public/storage/upload.png': 'png'
		});
		const paths = (await appStaticFiles(input)).map((file) => file.path);
		expect(paths).toEqual(['css/app.css']);
	});

	it('leaves out the public/storage link, which is not a regular file', async () => {
		const input = await inputOf(
			{ 'public/css/app.css': 'body{}' },
			{ 'public/storage': 'css' }
		);
		const paths = (await appStaticFiles(input)).map((file) => file.path);
		expect(paths).toEqual(['css/app.css']);
	});
});

describe('refuseReservedRoots', () => {
	const file = (path: string) => ({ path, bytes: new Uint8Array() });

	it('refuses a public name the deploy already serves or writes', () => {
		expect(() => refuseReservedRoots([file('robots.txt')])).toThrow('robots.txt');
		expect(() => refuseReservedRoots([file('core/app.css')])).toThrow('core');
		expect(() => refuseReservedRoots([file('laravel/app.js')])).toThrow('laravel');
	});

	it('accepts an app directory and file with no reserved name', () => {
		expect(() => refuseReservedRoots([file('css/app.css'), file('favicon.ico')])).not.toThrow();
	});

	it('refuses a root name that is a glob, not a literal path', () => {
		expect(() => refuseReservedRoots([file('*/app.css')])).toThrow('*');
		expect(() => refuseReservedRoots([file('a?b.css')])).toThrow('a?b.css');
	});

	it('refuses a root name with a line break, which would start a new ignore rule', () => {
		expect(() => refuseReservedRoots([file('css\n!/*/app.css')])).toThrow(BuildsmithError);
	});

	it('refuses a root name that starts with ! or #, or is a relative segment', () => {
		expect(() => refuseReservedRoots([file('!secret/a.css')])).toThrow('!secret');
		expect(() => refuseReservedRoots([file('#note/a.css')])).toThrow('#note');
		expect(() => refuseReservedRoots([file('../a.css')])).toThrow('..');
	});

	it('refuses a reserved name that differs only by case', () => {
		expect(() => refuseReservedRoots([file('Core/app.css')])).toThrow('Core');
		expect(() => refuseReservedRoots([file('ROBOTS.txt')])).toThrow('ROBOTS.txt');
	});

	it('keeps a dollar sign in a name literal, so it survives the block replacement', () => {
		const block = appStaticIgnoreBlock({ dirs: ['$&'], files: [] });
		const once = withAppStaticBlock(BASE, block);
		const twice = withAppStaticBlock(once, block);
		expect(twice).toContain('!/$&/\n');
		expect(twice.split(APP_STATIC_BEGIN)).toHaveLength(2);
	});
});

describe('appStaticIgnoreBlock', () => {
	it('refuses a name carrying a block marker, and ends the block only on a whole line', () => {
		const name = 'a# buildsmith app-static end!box.vars';
		expect(() => appStaticIgnoreBlock({ dirs: [], files: [name] })).toThrow(BuildsmithError);
		const earlier = `${APP_STATIC_BEGIN}\n!/${name}\n# buildsmith app-static end\n`;
		const block = appStaticIgnoreBlock({ dirs: ['css'], files: [] });
		expect(withAppStaticBlock(earlier, block)).toBe(block);
	});

	it('refuses a glob, a line break or a leading ! when it is called without the bake', () => {
		expect(() => appStaticIgnoreBlock({ dirs: ['*'], files: [] })).toThrow(BuildsmithError);
		expect(() => appStaticIgnoreBlock({ dirs: [], files: ['a\nb'] })).toThrow(BuildsmithError);
		expect(() => appStaticIgnoreBlock({ dirs: ['!x'], files: [] })).toThrow(BuildsmithError);
	});
});

describe('appStaticRoots', () => {
	it('splits the top level into directories and root files', () => {
		const files = [{ path: 'css/app.css' }, { path: 'css/b.css' }, { path: 'favicon.ico' }];
		expect(appStaticRoots(files)).toEqual({ dirs: ['css'], files: ['favicon.ico'] });
	});
});

describe('the managed allowlist block', () => {
	it('un-ignores each directory and root file', () => {
		expect(appStaticIgnoreBlock({ dirs: ['css'], files: ['favicon.ico'] })).toContain(
			'!/css/\n!/favicon.ico\n'
		);
	});

	it('replaces an earlier block rather than adding a second one', () => {
		const once = withAppStaticBlock(BASE, appStaticIgnoreBlock({ dirs: ['css'], files: [] }));
		const twice = withAppStaticBlock(once, appStaticIgnoreBlock({ dirs: ['js'], files: [] }));
		expect(twice.split(APP_STATIC_BEGIN)).toHaveLength(2);
		expect(twice).toContain('!/js/');
		expect(twice).not.toContain('!/css/');
		expect(twice.startsWith(BASE)).toBe(true);
	});

	it('reads back the plan entries the block names', () => {
		const text = withAppStaticBlock(
			BASE,
			appStaticIgnoreBlock({ dirs: ['css'], files: ['favicon.ico'] })
		);
		expect(appStaticPlan(text)).toEqual([
			{ path: 'assets/css', dir: true },
			{ path: 'assets/favicon.ico' }
		]);
	});

	it('reads no plan entries from an ignore file without the block', () => {
		expect(appStaticPlan(BASE)).toEqual([]);
	});
});
