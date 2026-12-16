import { describe, expect, it } from 'vitest';
import { canonicalDigest } from '../../src/core/canonical';
import { digestOf } from '../../src/core/hash';
import type { TreeEntry } from '../../src/core/types';
import { buildManifest, createMemoryTreeStore, diffManifests } from '../../src/storage/manifest';

const content = (text: string) => new TextEncoder().encode(text);

function file(path: string, text = path, mode: TreeEntry['mode'] = '100644'): TreeEntry {
	return { path, mode, size: text.length, digest: digestOf('sha256', content(text)) };
}

describe('buildManifest', () => {
	it('sorts paths by UTF-8 bytes, not UTF-16 code units', async () => {
		const fullwidthTilde = String.fromCharCode(0xff5e);
		const manifest = await buildManifest([file('\u{1F600}'), file(fullwidthTilde)]);
		expect(manifest.entries.map((e) => e.path)).toEqual([fullwidthTilde, '\u{1F600}']);
	});

	it('gives the same digest for any input order', async () => {
		const a = await buildManifest([file('b'), file('a/c')]);
		const b = await buildManifest([file('a/c'), file('b')]);
		expect(a.digest).toBe(b.digest);
		expect(a.digest).toBe(canonicalDigest(a.entries));
	});

	it.each([
		['empty', ''],
		['leading slash', '/a'],
		['backslash', 'a\\b'],
		['NUL', 'a\0b'],
		['dot segment', './a'],
		['dot-dot segment', 'a/../b'],
		['trailing slash', 'a/'],
		['empty segment', 'a//b']
	])('rejects a %s path', async (_name, path) => {
		await expect(buildManifest([file(path)])).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('rejects duplicate paths', async () => {
		await expect(buildManifest([file('a'), file('a', 'other')])).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
	});

	it('refuses paths that collide when lowercased unless allowed', async () => {
		await expect(buildManifest([file('README'), file('readme')])).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		const manifest = await buildManifest([file('README'), file('readme')], {
			caseCollisions: 'allow'
		});
		expect(manifest.entries).toHaveLength(2);
	});
});

describe('diffManifests', () => {
	it('lists added, removed, modified and mode-changed paths', async () => {
		const a = await buildManifest([file('keep'), file('gone'), file('edit'), file('run')]);
		const b = await buildManifest([
			file('keep'),
			file('edit', 'changed'),
			file('run', 'run', '100755'),
			file('new')
		]);
		expect(diffManifests(a, b)).toEqual({
			added: ['new'],
			removed: ['gone'],
			modified: ['edit'],
			modeChanged: ['run']
		});
	});
});

describe('file and directory conflicts', () => {
	it('refuses a path that is both a file and a directory, even when not adjacent', async () => {
		await expect(buildManifest([file('a'), file('a-b'), file('a/b')])).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
	});

	it('refuses an entry that sits under a symlink', async () => {
		const link: TreeEntry = { path: 'a', mode: '120000', size: 1, target: 'b' };
		await expect(buildManifest([link, file('a/x')])).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
	});

	it('refuses every manifest that holds an escaping link or a chain that escapes', async () => {
		const link = (path: string, target: string): TreeEntry => ({
			path,
			mode: '120000',
			size: target.length,
			target
		});
		await expect(buildManifest([link('l', '../outside')])).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		await expect(
			buildManifest([link('dir/up', '..'), link('l', 'dir/up/..')])
		).rejects.toMatchObject({ code: 'PolicyDenied' });
		await expect(buildManifest([link('a', 'b'), link('b', 'a')])).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		await expect(
			buildManifest([file('real'), link('ok', 'real'), link('dir/up', '..')])
		).resolves.toBeDefined();
	});

	it('sees a changed gitlink commit as modified', async () => {
		const link = (commit: string): TreeEntry => ({
			path: 'sub',
			mode: '160000',
			size: 0,
			commit
		});
		const a = await buildManifest([link('a'.repeat(40))]);
		const b = await buildManifest([link('b'.repeat(40))]);
		expect(diffManifests(a, b).modified).toEqual(['sub']);
	});
});

describe('createMemoryTreeStore', () => {
	it('stores a manifest under its digest', async () => {
		const trees = createMemoryTreeStore();
		const manifest = await trees.put([file('a')]);
		expect(await trees.get(manifest.digest)).toEqual(manifest);
		expect(await trees.get(digestOf('sha256', content('nope')))).toBeNull();
	});

	it('refuses an unsafe entry', async () => {
		const trees = createMemoryTreeStore();
		await expect(trees.put([file('../a')])).rejects.toMatchObject({ code: 'PolicyDenied' });
	});
});
