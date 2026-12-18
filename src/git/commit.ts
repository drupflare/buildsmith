import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import type { Host } from '../core/types';
import type { CommitRequest, CommitResult } from './changes';
import { applyChanges, type GitBaseTree } from './edit';
import { fetchTree } from './fetch';
import { createGitCommit, type GitIdentity } from './objects';
import { pushCommit } from './receive';

/** Options for {@link commitChanges}. */
export interface CommitChangesOptions {
	/** HTTPS clone URL with no credentials in it. */
	remote: string;
	request: CommitRequest;
	/** `clock` supplies the commit time when `request.author.date` is not set; it returns milliseconds. */
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials' | 'clock'>;
	meter: BudgetMeter;
	/** Host policy for the remote. Defaults to `publicHttpsRemote`. */
	allowRemote?: (url: URL) => boolean;
	signal?: AbortSignal;
}

/**
 * Creates one commit on a branch from a list of file changes and pushes it. The branch is fetched
 * for its tree objects only, since an edit never reads blob bytes, and untouched entries are
 * reused by ID. The fetched head must equal `request.expectedHead`, and the push checks it again
 * atomically. The author is also the committer, and the time zone is `+0000`; the request has no
 * zone field. A change set that leaves the tree unchanged pushes nothing and returns the head
 * with an empty `commits` list. Throws `Conflict` (retry safe) when the branch is not at
 * `expectedHead`. Other errors come from {@link fetchTree}, {@link applyChanges} and
 * {@link pushCommit}. Throws TypeError when the request has no author or no time source.
 */
export async function commitChanges(options: CommitChangesOptions): Promise<CommitResult> {
	const { remote, request, host, meter, allowRemote, signal } = options;
	const author = request.author;
	if (!author) throw new TypeError('A commit needs an author');
	const date = author.date ?? (host.clock ? new Date(host.clock()) : undefined);
	if (!date) throw new TypeError('Pass author.date or host.clock for the commit time');
	const identity: GitIdentity = {
		name: author.name,
		email: author.email,
		timestamp: Math.floor(date.getTime() / 1000),
		timezone: '+0000'
	};
	const expectedHead = request.expectedHead.toLowerCase();

	const fetched = await fetchTree({
		remote,
		ref: `refs/heads/${request.branch}`,
		host,
		meter,
		allowRemote,
		paths: [],
		signal
	});
	if (fetched.commit !== expectedHead)
		throw new BuildsmithError(
			'Conflict',
			`${request.branch} is at ${fetched.commit}, not ${expectedHead}`,
			{
				stage: 'publish',
				remedy: 'fetch the branch, rebase the change onto it and commit again',
				retrySafe: true,
				detail: { branch: request.branch, expectedHead, actual: fetched.commit }
			}
		);

	const base: GitBaseTree = { root: fetched.tree, trees: fetched.trees };
	const applied = await applyChanges(base, request.changes);
	if (applied.noop) return { commit: expectedHead, tree: applied.root, commits: [] };

	const commit = await createGitCommit(
		applied.root,
		expectedHead,
		identity,
		identity,
		request.message
	);
	await pushCommit({
		remote,
		branch: request.branch,
		expectedHead,
		commit,
		objects: applied.objects,
		host,
		meter,
		allowRemote,
		signal
	});
	return { commit: commit.id, tree: applied.root, commits: [commit.id] };
}
