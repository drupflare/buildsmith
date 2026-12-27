import { stat } from 'node:fs/promises';
import { BuildsmithError } from '../../core/errors';
import { digestOf, parseDigest } from '../../core/hash';
import type { Host, TreeEntry, TreeManifest } from '../../core/types';
import { putBytes, readBytes } from '../../storage/cas';
import { linkEscapes } from '../../storage/links';
import { buildManifest } from '../../storage/manifest';
import { assertSafeName, createNodeWorktreeFiles } from './worktree-files';

/** Options for {@link writeTree}. */
export interface WriteTreeOptions {
	/** Write into a directory that already holds files. Files at manifest paths are replaced. */
	overwrite?: boolean;
}

/** What {@link writeTree} did. */
export interface WriteTreeResult {
	/** Files and links written, not counting submodule directories. */
	written: number;
	/** Files under the directory that the manifest does not name. They are left in place. */
	stale: string[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const READ_CONCURRENCY = 32;

/**
 * Writes a manifest to a directory, with each file's mode. Content comes from `host.blobs` and is
 * checked against its digest. A non-empty directory is refused unless `overwrite` is set, and
 * nothing is ever deleted: files the manifest does not name come back in `stale`. Refuses a link
 * whose target leaves the tree, and a link in the way of a path.
 */
export async function writeTree(
	manifest: TreeManifest,
	dir: string,
	host: Pick<Host, 'blobs'>,
	options: WriteTreeOptions = {}
): Promise<WriteTreeResult> {
	for (const entry of manifest.entries)
		for (const part of entry.path.split('/')) assertSafeName(part);
	const files = createNodeWorktreeFiles(dir);
	const existing = await files.list();
	if (existing.length > 0 && !options.overwrite)
		throw new BuildsmithError('Conflict', `${dir} is not empty`, {
			remedy: 'write into an empty directory, or pass overwrite to write over its files'
		});

	let written = 0;
	const wanted = new Set<string>();
	for (const entry of manifest.entries) {
		wanted.add(entry.path);
		if (entry.mode === '160000') {
			await files.mkdir(entry.path);
			continue;
		}
		if (entry.mode === '120000') {
			const target = entry.target ?? '';
			if (linkEscapes(entry.path, target))
				throw new BuildsmithError(
					'PolicyDenied',
					`symlink ${JSON.stringify(entry.path)} points outside the tree`,
					{ stage: 'extract', remedy: 'remove the link or point it inside the tree' }
				);
			await files.write(entry.path, encoder.encode(target), '120000');
		} else {
			await files.write(entry.path, await contentOf(entry, host), entry.mode);
		}
		written++;
	}

	return {
		written,
		stale: existing
			.map((file) => file.path)
			.filter((path) => !wanted.has(path))
			.sort()
	};
}

/**
 * Reads a directory into a manifest, storing each file's content in `host.blobs`. Links are kept as
 * links with their targets. A top-level `.git` is skipped, so a working copy reads as its tree.
 */
export async function readTree(dir: string, host: Pick<Host, 'blobs'>): Promise<TreeManifest> {
	const info = await stat(dir).catch(() => null);
	if (!info?.isDirectory())
		throw new BuildsmithError('Unsatisfiable', `${dir} is not a directory`, {
			remedy: 'pass the directory the tree was written to'
		});

	const files = createNodeWorktreeFiles(dir);
	const found = (await files.list()).filter(
		({ path }) => path !== '.git' && !path.startsWith('.git/')
	);
	for (const { path } of found) for (const part of path.split('/')) assertSafeName(part);

	const readOne = async (path: string, mode: TreeEntry['mode']): Promise<TreeEntry> => {
		const bytes = (await files.read(path)) ?? new Uint8Array();
		const digest = await putBytes(host.blobs, bytes);
		const size = bytes.byteLength;
		return mode === '120000'
			? { path, mode, size, digest, target: decoder.decode(bytes) }
			: { path, mode, size, digest };
	};
	const entries: TreeEntry[] = [];
	for (let at = 0; at < found.length; at += READ_CONCURRENCY) {
		const settled = await Promise.allSettled(
			found.slice(at, at + READ_CONCURRENCY).map(({ path, mode }) => readOne(path, mode))
		);
		// the first failure in path order, as a serial read would have thrown
		for (const result of settled) {
			if (result.status === 'rejected') throw result.reason;
			entries.push(result.value);
		}
	}
	return buildManifest(entries);
}

async function contentOf(entry: TreeEntry, host: Pick<Host, 'blobs'>): Promise<Uint8Array> {
	if (entry.digest === undefined)
		throw new BuildsmithError('Unsatisfiable', `${entry.path} has no content digest`, {
			stage: 'extract'
		});
	const bytes = await readBytes(host.blobs, entry.digest);
	if (bytes === null)
		throw new BuildsmithError('Unsatisfiable', `content of ${entry.path} is not in the store`, {
			stage: 'extract',
			remedy: 'store the blobs before writing the tree'
		});
	const { algorithm } = parseDigest(entry.digest);
	const actual = digestOf(algorithm, bytes);
	if (actual !== entry.digest)
		throw new BuildsmithError('IntegrityMismatch', `content of ${entry.path} changed`, {
			stage: 'extract',
			detail: { expected: entry.digest, actual }
		});
	return bytes;
}
