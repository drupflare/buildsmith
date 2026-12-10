import { GitProviderError, resolveRef, type GitRepository } from './providers';

/** A GitLab commit action. Existing files require their last commit ID as a concurrency check. */
export type GitLabChange =
	| { action: 'create'; path: string; content: string | Uint8Array; executable?: boolean }
	| { action: 'update'; path: string; content: string | Uint8Array; lastCommitId: string }
	| { action: 'delete'; path: string; lastCommitId: string }
	| {
			action: 'move';
			path: string;
			previousPath: string;
			lastCommitId: string;
			content?: string | Uint8Array;
	  }
	| { action: 'chmod'; path: string; executable: boolean; lastCommitId: string };

/** The resulting commit and whether GitLab actually used the expected parent. */
export interface GitLabCommitResult {
	commit: string;
	parent: string;
	/** False means the branch moved after the preliminary check, even though the write succeeded. */
	expectedParent: boolean;
}

function validatePath(path: string): void {
	if (
		!path ||
		path.startsWith('/') ||
		path.includes('\\') ||
		/[\u0000-\u001f\u007f]/.test(path) ||
		path.split('/').some((p) => !p || p === '.' || p === '..')
	)
		throw new TypeError('Invalid Git path');
}

/**
 * Creates a GitLab commit with file-level last-commit checks. The branch is checked before the
 * request; GitLab's batch API does not provide an atomic expected-branch-head check. Inspect
 * `expectedParent` after a successful write to detect a branch change during the request.
 * A network failure can leave the result unknown; inspect the remote before retrying.
 *
 * @param repository - GitLab repository and write token.
 * @param branch - Target branch.
 * @param expectedHead - Commit expected at the branch tip before the request.
 * @param message - Commit message.
 * @param changes - File operations with last-commit IDs for existing files.
 * @param fetcher - Optional HTTP implementation.
 * @returns Created commit and the parent reported by GitLab.
 * @since 1.0.0
 */
export async function commitGitLab(
	repository: GitRepository,
	branch: string,
	expectedHead: string,
	message: string,
	changes: readonly GitLabChange[],
	fetcher: typeof fetch = fetch
): Promise<GitLabCommitResult> {
	if (
		repository.provider !== 'gitlab' ||
		!repository.token ||
		!branch ||
		/[\u0000-\u001f\u007f]/.test(branch) ||
		!/^[0-9a-f]{40}$/i.test(expectedHead) ||
		!message.trim() ||
		!changes.length
	)
		throw new TypeError('Invalid GitLab commit input');
	const paths = new Set<string>();
	const actions = changes.map((change) => {
		if (!['create', 'update', 'delete', 'move', 'chmod'].includes(change.action))
			throw new TypeError('Unsupported GitLab action');
		validatePath(change.path);
		if (paths.has(change.path)) throw new TypeError('Duplicate Git path');
		paths.add(change.path);
		if (change.action === 'move') validatePath(change.previousPath);
		if (change.action !== 'create' && !/^[0-9a-f]{40}$/i.test(change.lastCommitId))
			throw new TypeError('Invalid last commit ID');
		const action: Record<string, unknown> = { action: change.action, file_path: change.path };
		if ('lastCommitId' in change) action.last_commit_id = change.lastCommitId;
		if (change.action === 'move') action.previous_path = change.previousPath;
		if ('executable' in change && change.executable !== undefined)
			action.execute_filemode = change.executable;
		if ('content' in change && change.content !== undefined) {
			const bytes =
				typeof change.content === 'string'
					? new TextEncoder().encode(change.content)
					: change.content;
			let binary = '';
			for (const byte of bytes) binary += String.fromCharCode(byte);
			action.content = btoa(binary);
			action.encoding = 'base64';
		}
		return action;
	});
	if ((await resolveRef(repository, branch, fetcher)) !== expectedHead.toLowerCase())
		throw new GitProviderError('GitLab branch changed before the commit', 409);
	const url = `https://gitlab.com/api/v4/projects/${encodeURIComponent(repository.repo)}/repository/commits`;
	const response = await fetcher(url, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${repository.token}`,
			'content-type': 'application/json',
			accept: 'application/json'
		},
		redirect: 'error',
		body: JSON.stringify({ branch, commit_message: message, actions })
	});
	if (!response.ok) throw new GitProviderError('GitLab rejected the commit', response.status);
	const body = (await response.json()) as { id?: unknown; parent_ids?: unknown };
	if (
		typeof body?.id !== 'string' ||
		!/^[0-9a-f]{40}$/i.test(body.id) ||
		!Array.isArray(body.parent_ids) ||
		body.parent_ids.length !== 1 ||
		typeof body.parent_ids[0] !== 'string' ||
		!/^[0-9a-f]{40}$/i.test(body.parent_ids[0])
	)
		throw new GitProviderError('GitLab returned an invalid commit');
	const parent = body.parent_ids[0].toLowerCase();
	return {
		commit: body.id.toLowerCase(),
		parent,
		expectedParent: parent === expectedHead.toLowerCase()
	};
}
