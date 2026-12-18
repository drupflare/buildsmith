import type { Host, TreeEntry, TreeHandle, TreeManifest } from '../../src/core/types';
import { putBytes } from '../../src/storage/cas';

/** Stores `files` in the host's blob and tree stores and returns the tree. */
export async function makeTree(
	host: Pick<Host, 'blobs' | 'trees'>,
	files: Record<string, string | Uint8Array>
): Promise<{ handle: TreeHandle; manifest: TreeManifest }> {
	const entries: TreeEntry[] = [];
	for (const [path, content] of Object.entries(files)) {
		const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
		entries.push({
			path,
			mode: '100644',
			size: bytes.byteLength,
			digest: await putBytes(host.blobs, bytes)
		});
	}
	const manifest = await host.trees.put(entries);
	return { handle: { digest: manifest.digest }, manifest };
}
