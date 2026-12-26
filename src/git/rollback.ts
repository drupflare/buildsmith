import { BuildsmithError } from '../core/errors';
import type { BlobStore, TreeEntry } from '../core/types';
import { readBytes } from '../storage/cas';
import type { CommitRequest, CommitResult, FileChange } from './changes';
import { fetchTree } from './fetch';
import type { CommitProvider, ProviderContext } from './providers/types';

/** Options for {@link rollbackCommit}. */
export interface RollbackOptions {
	/** https clone URL with no credentials, used to read the trees and file bytes of both commits. */
	remote: string;
	provider: CommitProvider;
	ctx: ProviderContext;
	/** Holds the file bytes read from the parent while the rollback is built. */
	blobs: BlobStore;
	/** Branch name without `refs/heads/`. */
	branch: string;
	/** The commit the edit created. The branch must still point at it. */
	pushed: string;
	/** The commit whose tree is restored, usually the head the edit started from. */
	parent: string;
	author?: CommitRequest['author'];
	message?: string;
}

/**
 * Pushes a new commit on `branch` whose tree equals the tree of `parent`, on top of `pushed`. It
 * reads the branch head first. When the head is `parent`, the edit never landed and nothing
 * changes. When the head is neither `pushed` nor `parent`, it throws `Conflict` (retry safe) and
 * changes nothing. Otherwise it writes the file differences through `provider.commit`, which
 * carries `pushed` as the expected head, so nothing is forced. Throws `UnsupportedFeature` when a
 * link or submodule differs, since a commit request cannot hold one; nothing is sent then.
 */
export async function rollbackCommit(options: RollbackOptions): Promise<CommitResult> {
	const { remote, provider, ctx, blobs, branch } = options;
	const pushed = options.pushed.toLowerCase();
	const parent = options.parent.toLowerCase();

	const head = (await provider.head(branch, ctx)).toLowerCase();
	if (head === parent) return { commit: parent, commits: [] };
	if (head !== pushed)
		throw new BuildsmithError('Conflict', `${branch} is at ${head}, not ${pushed}`, {
			stage: 'publish',
			remedy: 'read the branch and decide the rollback again from its head',
			retrySafe: true,
			detail: { branch, expectedHead: pushed, actual: head }
		});

	const from = await readTree(remote, pushed, options);
	const to = await readTree(remote, parent, options);
	const changes = await restoreChanges(from.entries, to.entries, blobs);
	if (changes.length === 0) return { commit: pushed, tree: from.tree, commits: [] };

	return provider.commit(
		{
			branch,
			expectedHead: pushed,
			message: options.message ?? `Roll back ${pushed}`,
			author: options.author,
			changes
		},
		ctx
	);
}

async function readTree(
	remote: string,
	commit: string,
	options: RollbackOptions
): Promise<{ tree: string; entries: readonly TreeEntry[] }> {
	const { ctx, blobs } = options;
	const fetched = await fetchTree({
		remote,
		ref: commit,
		host: { fetch: ctx.host.fetch, blobs, credentials: ctx.host.credentials },
		meter: ctx.meter,
		allowRemote: (url) => ctx.allowRemote(url),
		signal: ctx.signal
	});
	return { tree: fetched.tree, entries: fetched.manifest.entries };
}

/**
 * The file writes and deletes that turn the `from` tree into the `to` tree. Deletes come first so a
 * file that becomes a directory, or the reverse, applies in order.
 */
async function restoreChanges(
	from: readonly TreeEntry[],
	to: readonly TreeEntry[],
	blobs: BlobStore
): Promise<FileChange[]> {
	const before = new Map(from.map((entry) => [entry.path, entry]));
	const after = new Map(to.map((entry) => [entry.path, entry]));
	const deletes: FileChange[] = [];
	const writes: FileChange[] = [];

	for (const path of before.keys()) if (!after.has(path)) deletes.push({ kind: 'delete', path });

	for (const [path, entry] of after) {
		const was = before.get(path);
		if (was && same(was, entry)) continue;
		if (
			entry.mode === '120000' ||
			entry.mode === '160000' ||
			was?.mode === '120000' ||
			was?.mode === '160000'
		)
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${path} is a link or submodule and cannot be restored by a commit`,
				{ stage: 'publish', remedy: 'restore this path with native git' }
			);
		const content = entry.digest ? await readBytes(blobs, entry.digest) : null;
		if (!content)
			throw new BuildsmithError('Unsatisfiable', `the parent file ${path} was not fetched`, {
				stage: 'publish',
				remedy: 'fetch the parent commit again'
			});
		writes.push({ kind: 'write', path, content, mode: entry.mode as '100644' | '100755' });
	}
	return [...deletes, ...writes];
}

function same(a: TreeEntry, b: TreeEntry): boolean {
	return a.mode === b.mode && a.digest === b.digest && a.commit === b.commit;
}
