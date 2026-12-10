/** A supported public Git hosting service. */
export type GitProvider = 'github' | 'gitlab';

/** A repository on GitHub.com or GitLab.com. */
export interface GitRepository {
	provider: GitProvider;
	/** Repository path, including owner or nested groups. */
	repo: string;
	/** Token for the requested operation, if the repository is private. */
	token?: string;
}

/** A file to add or replace, or a path to delete. */
export type GitFileChange =
	{ path: string; content: string | Uint8Array } | { path: string; delete: true };

/** A provider response that did not describe a successful operation. */
export class GitProviderError extends Error {
	constructor(
		message: string,
		readonly status?: number
	) {
		super(message);
		this.name = 'GitProviderError';
	}
}

function repositoryPath(repo: string): string {
	const parts = repo.split('/');
	if (
		parts.length < 2 ||
		parts.some((part) => !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part) || part === '..')
	) {
		throw new TypeError('Invalid repository path');
	}
	return parts.map(encodeURIComponent).join('/');
}

function headers(token?: string): Record<string, string> {
	return { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

/**
 * Resolves a branch or tag to a commit ID through GitHub or GitLab.
 *
 * @param repository - Provider, repository path and optional token.
 * @param ref - Branch, tag, or commit accepted by the provider.
 * @param fetcher - Optional fetch implementation for the host.
 * @returns The provider's commit object ID.
 * @throws {GitProviderError} If the provider rejects the request or returns an invalid object ID.
 * @since 1.0.0
 */
export async function resolveRef(
	repository: GitRepository,
	ref: string,
	fetcher: typeof fetch = fetch
): Promise<string> {
	const path = repositoryPath(repository.repo);
	if (repository.provider !== 'github' && repository.provider !== 'gitlab')
		throw new TypeError('Unsupported Git provider');
	if (repository.provider === 'github' && repository.repo.split('/').length !== 2)
		throw new TypeError('Invalid GitHub repository path');
	if (!ref || /[\u0000-\u001f\u007f]/.test(ref)) throw new TypeError('Invalid Git ref');
	const url =
		repository.provider === 'github'
			? `https://api.github.com/repos/${path}/commits/${encodeURIComponent(ref)}`
			: `https://gitlab.com/api/v4/projects/${encodeURIComponent(repository.repo)}/repository/commits/${encodeURIComponent(ref)}`;
	const response = await fetcher(url, { headers: headers(repository.token), redirect: 'error' });
	if (!response.ok)
		throw new GitProviderError('Git provider could not resolve the ref', response.status);
	const body = (await response.json()) as { sha?: unknown; id?: unknown };
	const sha = repository.provider === 'github' ? body?.sha : body?.id;
	if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha))
		throw new GitProviderError('Git provider returned an invalid commit ID');
	return sha.toLowerCase();
}

/**
 * Creates one GitHub commit using the provider's atomic expected-head check.
 * The caller must supply the branch's current commit ID; a changed branch is rejected.
 *
 * @param repository - GitHub repository and token with contents write access.
 * @param branch - Branch name.
 * @param expectedHead - Expected 40-character commit ID.
 * @param message - Commit message.
 * @param changes - File additions, replacements, and deletions.
 * @param fetcher - Optional fetch implementation for the host.
 * @returns The new commit ID.
 * @throws {GitProviderError} If GitHub rejects the commit or returns an invalid response.
 * @since 1.0.0
 */
export async function commitGitHub(
	repository: GitRepository,
	branch: string,
	expectedHead: string,
	message: string,
	changes: readonly GitFileChange[],
	fetcher: typeof fetch = fetch
): Promise<string> {
	if (repository.provider !== 'github' || !repository.token)
		throw new TypeError('A GitHub repository and token are required');
	const path = repositoryPath(repository.repo);
	if (repository.repo.split('/').length !== 2)
		throw new TypeError('Invalid GitHub repository path');
	if (
		!branch ||
		/[\u0000-\u001f\u007f]/.test(branch) ||
		!/^[0-9a-f]{40}$/i.test(expectedHead) ||
		!message.trim() ||
		changes.length === 0
	)
		throw new TypeError('Invalid commit input');
	const additions: { path: string; contents: string }[] = [];
	const deletions: { path: string }[] = [];
	const seen = new Set<string>();
	for (const change of changes) {
		if (
			!change.path ||
			change.path.startsWith('/') ||
			change.path.includes('\\') ||
			change.path.split('/').some((p) => !p || p === '.' || p === '..') ||
			/[\u0000-\u001f\u007f]/.test(change.path) ||
			seen.has(change.path)
		)
			throw new TypeError('Invalid or duplicate file path');
		seen.add(change.path);
		if ('delete' in change) deletions.push({ path: change.path });
		else {
			const bytes =
				typeof change.content === 'string'
					? new TextEncoder().encode(change.content)
					: change.content;
			let binary = '';
			for (const byte of bytes) binary += String.fromCharCode(byte);
			additions.push({ path: change.path, contents: btoa(binary) });
		}
	}
	const response = await fetcher('https://api.github.com/graphql', {
		method: 'POST',
		headers: { ...headers(repository.token), 'content-type': 'application/json' },
		redirect: 'error',
		body: JSON.stringify({
			query: 'mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
			variables: {
				input: {
					branch: { repositoryNameWithOwner: path, branchName: branch },
					expectedHeadOid: expectedHead,
					message: { headline: message },
					fileChanges: { additions, deletions }
				}
			}
		})
	});
	if (!response.ok) throw new GitProviderError('GitHub rejected the commit', response.status);
	const body = (await response.json()) as {
		data?: { createCommitOnBranch?: { commit?: { oid?: unknown } } };
		errors?: unknown;
	};
	const oid = body?.data?.createCommitOnBranch?.commit?.oid;
	if (body?.errors || typeof oid !== 'string' || !/^[0-9a-f]{40}$/i.test(oid))
		throw new GitProviderError('GitHub did not create the commit');
	return oid.toLowerCase();
}

/**
 * Returns the provider archive URL for a pinned commit. Archives are source snapshots and do not
 * carry Git history or guarantee the metadata of an exact Git tree.
 *
 * @param repository - Public provider and repository path.
 * @param commit - Full 40-character commit ID.
 * @returns The archive URL.
 * @throws {TypeError} If the repository or commit is invalid.
 * @since 1.0.0
 */
export function snapshotArchiveUrl(repository: GitRepository, commit: string): string {
	const path = repositoryPath(repository.repo);
	if (!/^[0-9a-f]{40}$/i.test(commit)) throw new TypeError('Invalid commit ID');
	if (repository.provider === 'github') {
		if (repository.repo.split('/').length !== 2)
			throw new TypeError('Invalid GitHub repository path');
		return `https://codeload.github.com/${path}/tar.gz/${commit.toLowerCase()}`;
	}
	if (repository.provider === 'gitlab')
		return `https://gitlab.com/${path}/-/archive/${commit.toLowerCase()}/${encodeURIComponent(repository.repo.split('/').at(-1)!)}-${commit.toLowerCase()}.tar.gz`;
	throw new TypeError('Unsupported Git provider');
}
