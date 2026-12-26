import { defaultLimits, type ArchiveLimits } from '../../archive/limits';
import { defaultBudget } from '../../core/budget';
import type { Host, TreeEntry, TreeHandle } from '../../core/types';
import { putBytes } from '../../storage/cas';
import { download, unpack, type DownloadOptions } from './extension';
import { joomlaRelease, type JoomlaRelease } from './releases';

const MiB = 1024 * 1024;

export interface FetchJoomlaTreeOptions extends DownloadOptions {
	host: Pick<Host, 'fetch' | 'blobs' | 'trees' | 'credentials'>;
	/** Limits on the unpacked distribution. Default: the budget's archive limits, with room for the full package. */
	limits?: ArchiveLimits;
}

/**
 * Downloads the pinned full package of a Joomla major, checks its digest, and stores it as a tree.
 * The tree is the distribution as the archive holds it, with the top folder stripped when it has one.
 *
 * @throws {BuildsmithError} `UnsupportedFeature` for a major with no pin, `IntegrityMismatch` when
 *   the download does not match its pinned digest, and the download errors from {@link download}.
 */
export async function fetchJoomlaTree(
	major: number,
	options: FetchJoomlaTreeOptions
): Promise<{ release: JoomlaRelease; tree: TreeHandle; files: number }> {
	const release = joomlaRelease(major);
	const bytes = await download(release.url, release.sha256, options);
	const limits = options.limits ?? {
		...defaultLimits(defaultBudget()),
		entries: 50_000,
		entryBytes: 64 * MiB,
		expandedBytes: 512 * MiB
	};
	const files = await unpack(bytes, limits);
	const entries: TreeEntry[] = [];
	for (const file of files) {
		entries.push({
			path: file.path,
			mode: file.executable ? '100755' : '100644',
			size: file.bytes.byteLength,
			digest: await putBytes(options.host.blobs, file.bytes)
		});
	}
	const manifest = await options.host.trees.put(entries);
	return { release, tree: { digest: manifest.digest }, files: files.length };
}
