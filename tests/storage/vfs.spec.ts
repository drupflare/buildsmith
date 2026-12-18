import { describe, expect, it } from 'vitest';
import { digestOf } from '../../src/core/hash';
import type { BlobStore, TreeEntry, TreeManifest } from '../../src/core/types';
import { createMemoryBlobStore, putBytes, readBytes } from '../../src/storage/cas';
import { buildManifest } from '../../src/storage/manifest';
import { Vfs } from '../../src/storage/vfs';

const enc = new TextEncoder();
const dec = new TextDecoder();

async function baseTree(files: Record<string, string>, executable: string[] = []) {
	const blobs = createMemoryBlobStore();
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		const bytes = enc.encode(text);
		const digest = await putBytes(blobs, bytes);
		entries.push({
			path,
			mode: executable.includes(path) ? '100755' : '100644',
			size: bytes.length,
			digest
		});
	}
	return { blobs, base: await buildManifest(entries) };
}

function countingStore(inner: BlobStore) {
	const calls = { get: 0, put: 0 };
	const store: BlobStore = {
		has: (key) => inner.has(key),
		get: (key, range) => {
			calls.get++;
			return inner.get(key, range);
		},
		putVerified: (expected, input, options) => {
			calls.put++;
			return inner.putVerified(expected, input, options);
		}
	};
	return { store, calls };
}

function thrown(fn: () => unknown): unknown {
	try {
		fn();
	} catch (e) {
		return e;
	}
	throw new Error('expected a throw');
}

const entryOf = (manifest: TreeManifest, path: string) =>
	manifest.entries.find((e) => e.path === path);

describe('Vfs reads', () => {
	it('reads base content, checks existence and lists by directory prefix', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A', 'dir/b.txt': 'B', 'dirx.txt': 'X' });
		const vfs = new Vfs(base, blobs);
		expect(dec.decode((await vfs.read('a.txt'))!)).toBe('A');
		expect(await vfs.readText('dir/b.txt')).toBe('B');
		expect(await vfs.read('missing')).toBeNull();
		expect(vfs.exists('a.txt')).toBe(true);
		expect(vfs.exists('missing')).toBe(false);
		expect(vfs.list()).toEqual(['a.txt', 'dir/b.txt', 'dirx.txt']);
		expect(vfs.list('dir')).toEqual(['dir/b.txt']);
	});

	it('refuses an unsafe path', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A' });
		const vfs = new Vfs(base, blobs);
		expect(thrown(() => vfs.write('../x', enc.encode('x')))).toMatchObject({
			code: 'PolicyDenied'
		});
	});
});

describe('Vfs commit', () => {
	it('returns the base manifest itself when nothing changed', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A' });
		expect(await new Vfs(base, blobs).commit()).toBe(base);
	});

	it('writes, renames, chmods and deletes into a new manifest', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A', 'dir/b.txt': 'B' });
		const vfs = new Vfs(base, blobs);
		vfs.write('new.txt', enc.encode('N'));
		vfs.write('a.txt', enc.encode('A2'), { executable: true });
		vfs.rename('dir/b.txt', 'moved/b.txt');

		const manifest = await vfs.commit();
		expect(manifest.digest).not.toBe(base.digest);
		expect(entryOf(manifest, 'new.txt')).toMatchObject({
			mode: '100644',
			size: 1,
			digest: digestOf('sha256', enc.encode('N'))
		});
		expect(entryOf(manifest, 'a.txt')).toMatchObject({
			mode: '100755',
			digest: digestOf('sha256', enc.encode('A2'))
		});
		expect(entryOf(manifest, 'dir/b.txt')).toBeUndefined();
		expect(entryOf(manifest, 'moved/b.txt')).toEqual({
			...entryOf(base, 'dir/b.txt'),
			path: 'moved/b.txt'
		});
		expect(await readBytes(blobs, entryOf(manifest, 'new.txt')!.digest!)).toEqual(
			enc.encode('N')
		);
	});

	it('reads no base blob for a delete and writes each new blob once', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A', 'b.txt': 'B' });
		const { store, calls } = countingStore(blobs);
		const vfs = new Vfs(base, store);

		vfs.delete('a.txt');
		vfs.write('c.txt', enc.encode('C'));
		const first = await vfs.commit();
		expect(calls.get).toBe(0);
		expect(calls.put).toBe(1);
		expect(entryOf(first, 'a.txt')).toBeUndefined();
		expect(entryOf(first, 'b.txt')).toEqual(entryOf(base, 'b.txt'));

		await vfs.commit();
		expect(calls.put).toBe(1);
	});

	it('refuses a commit that creates a case collision and keeps the base', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A' });
		const vfs = new Vfs(base, blobs);
		vfs.write('A.TXT', enc.encode('x'));
		await expect(vfs.commit()).rejects.toMatchObject({ code: 'PolicyDenied' });
		expect(vfs.exists('A.TXT')).toBe(true);
	});

	it('commits a case collision when the Vfs allows it, and still refuses a duplicate path', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A' });
		const vfs = new Vfs(base, blobs, { caseCollisions: 'allow' });
		vfs.write('A.TXT', enc.encode('x'));
		const manifest = await vfs.commit();
		expect(manifest.entries.map((e) => e.path)).toEqual(['A.TXT', 'a.txt']);
		expect(dec.decode((await readBytes(blobs, entryOf(manifest, 'A.TXT')!.digest!))!)).toBe(
			'x'
		);
		const strict = new Vfs(base, blobs, { caseCollisions: 'refuse' });
		strict.write('A.TXT', enc.encode('x'));
		await expect(strict.commit()).rejects.toMatchObject({ code: 'PolicyDenied' });
	});
});

describe('Vfs edits', () => {
	it('keeps the executable bit on an overwrite that does not say otherwise', async () => {
		const { base, blobs } = await baseTree({ 'run.sh': 'echo' }, ['run.sh']);
		const vfs = new Vfs(base, blobs);
		vfs.write('run.sh', enc.encode('echo 2'));
		expect(vfs.entry('run.sh')).toMatchObject({ mode: '100755' });
	});

	it('changes the mode with chmod', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A' });
		const vfs = new Vfs(base, blobs);
		vfs.chmod('a.txt', true);
		expect(entryOf(await vfs.commit(), 'a.txt')).toMatchObject({ mode: '100755' });
	});

	it('refuses to rename or chmod a path that is absent', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A' });
		const vfs = new Vfs(base, blobs);
		expect(thrown(() => vfs.rename('missing', 'x'))).toMatchObject({ code: 'Unsatisfiable' });
		expect(thrown(() => vfs.chmod('missing', true))).toMatchObject({ code: 'Unsatisfiable' });
	});

	it('stores bytes at once with put and sets links with symlink', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A' });
		const vfs = new Vfs(base, blobs);
		await vfs.put('bin/run', enc.encode('echo'), { executable: true });
		vfs.symlink('link', 'a.txt');
		expect(vfs.entry('bin/run')).toMatchObject({ mode: '100755', size: 4 });
		expect(vfs.entry('bin/run')?.digest).toBeDefined();
		const committed = await vfs.commit();
		expect(entryOf(committed, 'link')).toMatchObject({ mode: '120000', target: 'a.txt' });
		expect(dec.decode((await vfs.read('bin/run')) ?? new Uint8Array())).toBe('echo');
		expect(() => vfs.symlink('x', '')).toThrow(/link target/);
	});

	it('treats a delete of an absent path as a no-op', async () => {
		const { base, blobs } = await baseTree({ 'a.txt': 'A' });
		const vfs = new Vfs(base, blobs);
		expect(() => vfs.delete('missing')).not.toThrow();
		expect(await vfs.commit()).toBe(base);
	});
});
