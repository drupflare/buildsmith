/// <reference lib="esnext.disposable" />

/** A supported Git hosting service. */
export type GitProvider = 'github' | 'gitlab' | 'artifacts';

/** Repository methods used by Buildsmith from a Cloudflare Artifacts binding. */
export interface ArtifactsRepositoryHandle {
	log(options?: { ref?: string; limit?: number; offset?: number }): Promise<{ hash: string }[]>;
	readFile(options: { ref: string; path: string }): Promise<Blob | null>;
	info(): Promise<{ remote: string }>;
	readCommit?(hash: string): Promise<{ treeHash: string } | null>;
	readTree?(
		hash: string
	): Promise<{ name: string; hash: string; type: string; mode: string }[] | null>;
	[Symbol.dispose](): void;
}

/** A Cloudflare Artifacts namespace binding. The binding selects the namespace. */
export interface ArtifactsBinding {
	get(name: string): Promise<ArtifactsRepositoryHandle>;
}

/** A Git repository and its provider-specific connection settings. */
export interface GitRepository {
	provider: GitProvider;
	/** Repository path, including owner or nested groups. */
	repo: string;
	/** Token for the requested operation, if the repository is private. */
	token?: string;
	/** Artifacts namespace binding, required for binding-backed operations. */
	binding?: ArtifactsBinding;
	/** Cloudflare account ID for Artifacts REST requests. */
	accountId?: string;
	/** Artifacts namespace for REST requests; the binding already selects its namespace. */
	namespace?: string;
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
 * Resolves a branch or tag to a commit ID through GitHub, GitLab, or Cloudflare Artifacts.
 * Artifacts accepts a Workers binding or an account ID, namespace, and Cloudflare API token.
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
	if (!ref || /[\u0000-\u001f\u007f]/.test(ref)) throw new TypeError('Invalid Git ref');
	if (repository.provider === 'artifacts') {
		let history: { hash?: unknown }[];
		if (repository.binding) {
			const handle = await repository.binding.get(repository.repo);
			try {
				history = await handle.log({ ref, limit: 1 });
			} finally {
				handle[Symbol.dispose]();
			}
		} else {
			const url = artifactsRestUrl(repository, 'log');
			url.searchParams.set('ref', ref);
			url.searchParams.set('limit', '1');
			const response = await fetcher(url.toString(), {
				headers: headers(repository.token),
				redirect: 'error'
			});
			if (!response.ok)
				throw new GitProviderError(
					'Git provider could not resolve the ref',
					response.status
				);
			const body = (await response.json()) as { success?: boolean; result?: unknown };
			if (!body?.success || !Array.isArray(body.result))
				throw new GitProviderError('Artifacts returned an invalid response');
			history = body.result;
		}
		const hash = history[0]?.hash;
		if (typeof hash !== 'string' || !/^[0-9a-f]{40}$/i.test(hash))
			throw new GitProviderError('Artifacts could not resolve the ref');
		return hash.toLowerCase();
	}
	const path = repositoryPath(repository.repo);
	if (repository.provider !== 'github' && repository.provider !== 'gitlab')
		throw new TypeError('Unsupported Git provider');
	if (repository.provider === 'github' && repository.repo.split('/').length !== 2)
		throw new TypeError('Invalid GitHub repository path');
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

function artifactsRestUrl(repository: GitRepository, endpoint: string): URL {
	if (
		!repository.accountId ||
		!/^[a-f0-9]{32}$/i.test(repository.accountId) ||
		!repository.namespace ||
		!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,61}[a-zA-Z0-9._]$/.test(repository.namespace) ||
		!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(repository.repo) ||
		repository.repo === '.' ||
		repository.repo === '..' ||
		!repository.token
	) {
		throw new TypeError(
			'Artifacts REST requires an account ID, namespace, repository name, and API token'
		);
	}
	return new URL(
		`https://api.cloudflare.com/client/v4/accounts/${repository.accountId}/artifacts/namespaces/${encodeURIComponent(repository.namespace)}/repos/${encodeURIComponent(repository.repo)}${endpoint ? `/${endpoint}` : ''}`
	);
}

/**
 * Reads a file using an Artifacts binding or the Cloudflare REST API. The binding returns null for
 * a missing file or ref; REST reports a 404, which can also mean the repository is missing.
 * The returned Blob retains raw bytes and provides text and stream access.
 *
 * @param repository - Artifacts repository and binding or REST settings.
 * @param ref - Branch, tag, or commit ID.
 * @param path - Repository-relative file path.
 * @param fetcher - Optional fetch implementation for REST access.
 * @returns File contents, or null if absent.
 * @since 1.0.0
 */
export async function readArtifactsFile(
	repository: GitRepository,
	ref: string,
	path: string,
	fetcher: typeof fetch = fetch
): Promise<Blob | null> {
	if (
		repository.provider !== 'artifacts' ||
		!ref ||
		/[\u0000-\u001f\u007f]/.test(ref) ||
		!path ||
		path.startsWith('/') ||
		path.includes('\\') ||
		/[\u0000-\u001f\u007f]/.test(path) ||
		path.split('/').some((p) => !p || p === '.' || p === '..')
	)
		throw new TypeError('Invalid Artifacts file request');
	if (repository.binding) {
		const handle = await repository.binding.get(repository.repo);
		try {
			return await handle.readFile({ ref, path });
		} finally {
			handle[Symbol.dispose]();
		}
	}
	const url = artifactsRestUrl(repository, 'file');
	url.searchParams.set('ref', ref);
	url.searchParams.set('path', path);
	const response = await fetcher(url.toString(), {
		headers: headers(repository.token),
		redirect: 'error'
	});
	if (!response.ok)
		throw new GitProviderError('Artifacts could not read the file', response.status);
	return response.blob();
}

/**
 * Gets the exact Git remote returned by an Artifacts binding or REST API. The binding handle is
 * disposed after the lookup. Git requests require a separate repository-scoped token.
 *
 * @param repository - Artifacts repository with a namespace binding or REST settings.
 * @param fetcher - Optional fetch implementation for REST access.
 * @returns The provider-returned Git remote.
 * @since 1.0.0
 */
export async function artifactsRemote(
	repository: GitRepository,
	fetcher: typeof fetch = fetch
): Promise<string> {
	if (repository.provider !== 'artifacts')
		throw new TypeError('An Artifacts repository is required');
	if (repository.binding) {
		const handle = await repository.binding.get(repository.repo);
		try {
			return (await handle.info()).remote;
		} finally {
			handle[Symbol.dispose]();
		}
	}
	const response = await fetcher(artifactsRestUrl(repository, '').toString(), {
		headers: headers(repository.token),
		redirect: 'error'
	});
	if (!response.ok)
		throw new GitProviderError('Artifacts could not retrieve the repository', response.status);
	const body = (await response.json()) as { success?: boolean; result?: { remote?: unknown } };
	if (!body?.success || typeof body.result?.remote !== 'string' || !body.result.remote)
		throw new GitProviderError('Artifacts returned an invalid remote');
	return body.result.remote;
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
	if (repository.provider === 'artifacts')
		throw new TypeError('Artifacts does not provide snapshot archive URLs');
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
