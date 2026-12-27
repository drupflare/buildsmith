/// <reference types="node" />
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { TreeEntry } from '../../../src/core/types';
import { createFsBlobStore } from '../../../src/hosts/node/store';
import { readTree, writeTree } from '../../../src/hosts/node/tree-dir';
import { putBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';

const roots: string[] = [];
const newRoot = () => {
	const root = mkdtempSync(join(tmpdir(), 'buildsmith-tree-dir-'));
	roots.push(root);
	return root;
};
const enc = (text: string) => new TextEncoder().encode(text);
const streamOf = (bytes: Uint8Array) =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});

afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

async function fileEntry(
	host: { blobs: ReturnType<typeof createFsBlobStore> },
	path: string,
	text: string,
	mode: '100644' | '100755'
): Promise<TreeEntry> {
	const bytes = enc(text);
	return { path, mode, size: bytes.length, digest: await putBytes(host.blobs, bytes) };
}

describe('writeTree and readTree', () => {
	it('round-trips files, modes and links to the same manifest digest', async () => {
		const host = { blobs: createFsBlobStore(newRoot()) };
		const manifest = await buildManifest([
			await fileEntry(host, 'README.md', 'hi\n', '100644'),
			await fileEntry(host, 'bin/run.sh', '#!/bin/sh\n', '100755'),
			{
				path: 'current',
				mode: '120000',
				size: 3,
				digest: await putBytes(host.blobs, enc('bin')),
				target: 'bin'
			}
		]);
		const dir = newRoot();

		expect(await writeTree(manifest, dir, host)).toEqual({ written: 3, stale: [] });
		expect(statSync(join(dir, 'bin/run.sh')).mode & 0o777).toBe(0o755);
		expect((await readTree(dir, host)).digest).toBe(manifest.digest);
	});

	it('refuses a non-empty directory and reports, without deleting, the files it leaves', async () => {
		const host = { blobs: createFsBlobStore(newRoot()) };
		const manifest = await buildManifest([await fileEntry(host, 'a.txt', 'new\n', '100644')]);
		const dir = newRoot();
		writeFileSync(join(dir, 'a.txt'), 'old');
		writeFileSync(join(dir, 'extra.txt'), 'extra');

		await expect(writeTree(manifest, dir, host)).rejects.toMatchObject({ code: 'Conflict' });
		expect(readdirSync(dir).sort()).toEqual(['a.txt', 'extra.txt']);

		expect(await writeTree(manifest, dir, host, { overwrite: true })).toEqual({
			written: 1,
			stale: ['extra.txt']
		});
		expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('new\n');
		expect(readFileSync(join(dir, 'extra.txt'), 'utf8')).toBe('extra');
	});

	it('refuses a link whose target leaves the tree', async () => {
		const host = { blobs: createFsBlobStore(newRoot()) };
		await expect(
			buildManifest([
				{
					path: 'up',
					mode: '120000',
					size: 6,
					digest: await putBytes(host.blobs, enc('../../')),
					target: '../../'
				}
			])
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('refuses content that is missing or no longer hashes to its digest', async () => {
		const blobs = createFsBlobStore(newRoot());
		const manifest = await buildManifest([
			await fileEntry({ blobs }, 'a.txt', 'one', '100644')
		]);

		const tampered = { blobs: { ...blobs, get: async () => streamOf(enc('two')) } };
		await expect(writeTree(manifest, newRoot(), tampered)).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});

		const empty = { blobs: createFsBlobStore(newRoot()) };
		await expect(writeTree(manifest, newRoot(), empty)).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});

	it('reads a large tree with several files in flight, at most 32, and keeps path order', async () => {
		const dir = newRoot();
		const inner = createFsBlobStore(newRoot());
		let inFlight = 0;
		let peak = 0;
		const blobs = {
			...inner,
			async putVerified(...args: Parameters<typeof inner.putVerified>) {
				inFlight++;
				peak = Math.max(peak, inFlight);
				try {
					return await inner.putVerified(...args);
				} finally {
					inFlight--;
				}
			}
		};
		const names = Array.from({ length: 80 }, (_, i) => `f${String(i).padStart(3, '0')}.txt`);
		for (const [i, name] of names.entries()) writeFileSync(join(dir, name), `content ${i}`);

		const manifest = await readTree(dir, { blobs });
		expect(manifest.entries.map((e) => e.path)).toEqual(names);
		expect(peak).toBeGreaterThan(1);
		expect(peak).toBeLessThanOrEqual(32);
	});

	it('refuses names a checkout would fold into .git, before writing or reading anything', async () => {
		const host = { blobs: createFsBlobStore(newRoot()) };
		const dir = newRoot();
		for (const path of ['.GIT/hooks/post-checkout', 'git~1/config', '.git/config']) {
			const manifest = await buildManifest([await fileEntry(host, path, 'x', '100644')]);
			await expect(writeTree(manifest, dir, host)).rejects.toMatchObject({
				code: 'PolicyDenied'
			});
		}
		expect(readdirSync(dir)).toEqual([]);

		mkdirSync(join(dir, '.GIT', 'hooks'), { recursive: true });
		writeFileSync(join(dir, '.GIT', 'hooks', 'post-checkout'), '#!/bin/sh\n');
		await expect(readTree(dir, host)).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('skips a top-level .git and refuses a directory that does not exist', async () => {
		const host = { blobs: createFsBlobStore(newRoot()) };
		const dir = newRoot();
		writeFileSync(join(dir, 'a.txt'), 'a');
		mkdirSync(join(dir, '.git'));
		writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

		const manifest = await readTree(dir, host);
		expect(manifest.entries.map((entry) => entry.path)).toEqual(['a.txt']);
		await expect(readTree(join(dir, 'missing'), host)).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});
});
