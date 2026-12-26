/// <reference types="node" />
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createNodeWorktreeFiles } from '../../../src/hosts/node/worktree-files';

const roots: string[] = [];
const newRoot = (prefix: string) => {
	const root = mkdtempSync(join(tmpdir(), prefix));
	roots.push(root);
	return root;
};
const enc = (text: string) => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array | null) => new TextDecoder().decode(bytes ?? new Uint8Array());

afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe('createNodeWorktreeFiles', () => {
	it('writes, reads, lists and removes files with their modes', async () => {
		const root = newRoot('buildsmith-files-');
		const files = createNodeWorktreeFiles(root);
		await files.write('a/b.txt', enc('one'), '100644');
		await files.write('run.sh', enc('#!/bin/sh\n'), '100755');
		await files.write('ln', enc('a/b.txt'), '120000');

		expect(dec(await files.read('a/b.txt'))).toBe('one');
		expect(dec(await files.read('ln'))).toBe('a/b.txt');
		expect(await files.read('missing/file')).toBeNull();
		expect(await files.list()).toEqual(
			expect.arrayContaining([
				{ path: 'a/b.txt', mode: '100644' },
				{ path: 'run.sh', mode: '100755' },
				{ path: 'ln', mode: '120000' }
			])
		);

		await files.remove('a/b.txt');
		expect(existsSync(join(root, 'a'))).toBe(false);
	});

	it('reads a byte range and a size, and never through a symlinked parent', async () => {
		const root = newRoot('buildsmith-files-');
		const outside = newRoot('buildsmith-outside-');
		writeFileSync(join(outside, 'secret.txt'), 'keep');
		symlinkSync(outside, join(root, 'link'));
		const files = createNodeWorktreeFiles(root);
		await files.write('pack/data.bin', enc('0123456789'), '100644');

		expect(dec(await files.readAt!('pack/data.bin', 2, 3))).toBe('234');
		expect(dec(await files.readAt!('pack/data.bin', 8, 5))).toBe('89');
		expect(await files.readAt!('pack/data.bin', 10, 4)).toEqual(new Uint8Array());
		expect(await files.readAt!('missing/file', 0, 4)).toBeNull();
		expect(await files.size!('pack/data.bin')).toBe(10);
		expect(await files.size!('missing/file')).toBeNull();
		await expect(files.readAt!('link/secret.txt', 0, 4)).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		await expect(files.size!('link/secret.txt')).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
	});

	it('refuses paths that climb out of the root', async () => {
		const files = createNodeWorktreeFiles(newRoot('buildsmith-files-'));
		await expect(files.write('../escape', enc('x'), '100644')).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		await expect(files.read('a/../../escape')).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('never reads, writes or removes through a symlinked parent', async () => {
		const outside = newRoot('buildsmith-outside-');
		writeFileSync(join(outside, 'secret.txt'), 'keep');
		const root = newRoot('buildsmith-files-');
		symlinkSync(outside, join(root, 'link'));
		symlinkSync(join(outside, 'secret.txt'), join(root, 'file-link'));
		const files = createNodeWorktreeFiles(root);

		await expect(files.read('link/secret.txt')).rejects.toMatchObject({ code: 'PolicyDenied' });
		await expect(files.write('link/new.txt', enc('x'), '100644')).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		await expect(files.mkdir('link/dir')).rejects.toMatchObject({ code: 'PolicyDenied' });
		await expect(files.remove('link/secret.txt')).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		await expect(files.write('file-link', enc('x'), '100644')).rejects.toMatchObject({
			code: 'PolicyDenied'
		});

		expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('keep');
		expect(existsSync(join(outside, 'new.txt'))).toBe(false);
		expect(existsSync(join(outside, 'dir'))).toBe(false);
		expect(await files.list()).toEqual(
			expect.arrayContaining([
				{ path: 'link', mode: '120000' },
				{ path: 'file-link', mode: '120000' }
			])
		);
	});
});
