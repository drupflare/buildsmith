import type { Host, TreeEntry, TreeManifest } from '../../../core/types';
import { putBytes } from '../../../storage/cas';
import { buildManifest } from '../../../storage/manifest';
import type { ProjectResult } from './build';

const ROOT_FILES = new Set(['composer.json', 'composer.lock']);

/**
 * The tree a project build starts from: the root composer.json and, when the result has one, its
 * composer.lock. With `base`, the base files come along; with `dir` (a profile or package
 * repository) they move under it and the root files are replaced. Stores the entries and returns
 * the manifest.
 */
export async function projectTree(
	host: Pick<Host, 'blobs' | 'trees'>,
	result: ProjectResult,
	base: TreeManifest | undefined,
	options: { dir?: string }
): Promise<TreeManifest> {
	const entries: TreeEntry[] = [];
	for (const entry of base?.entries ?? []) {
		if (options.dir !== undefined) {
			entries.push({ ...entry, path: `${options.dir}/${entry.path}` });
		} else if (!ROOT_FILES.has(entry.path)) {
			entries.push(entry);
		}
	}
	const json = new TextEncoder().encode(`${JSON.stringify(result.composerJson, null, 4)}\n`);
	entries.push(await file(host, 'composer.json', json));
	if (result.lock !== undefined) {
		entries.push(await file(host, 'composer.lock', new TextEncoder().encode(result.lock)));
	}
	const manifest = await buildManifest(entries);
	await host.trees.put(manifest.entries);
	return manifest;
}

async function file(
	host: Pick<Host, 'blobs'>,
	path: string,
	bytes: Uint8Array
): Promise<TreeEntry> {
	return {
		path,
		mode: '100644',
		size: bytes.byteLength,
		digest: await putBytes(host.blobs, bytes)
	};
}
