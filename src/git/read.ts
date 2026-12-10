import { GitProviderError, readArtifactsFile, type GitRepository } from './providers';

/** A direct child of a Git tree. */
export interface GitTreeEntry {
	path: string;
	id: string;
	type: 'blob' | 'tree' | 'commit';
	mode: string;
}

function project(repository: GitRepository): string {
	if (
		!/^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/.test(repository.repo) ||
		repository.repo.split('/').some((p) => p === '..')
	)
		throw new TypeError('Invalid repository path');
	return repository.repo;
}

function filePath(path: string): void {
	if (
		!path ||
		path.startsWith('/') ||
		path.includes('\\') ||
		/[\u0000-\u001f\u007f]/.test(path) ||
		path.split('/').some((p) => !p || p === '.' || p === '..')
	)
		throw new TypeError('Invalid Git path');
}

function requestHeaders(repository: GitRepository): Record<string, string> {
	return {
		accept: 'application/json',
		...(repository.token ? { authorization: `Bearer ${repository.token}` } : {})
	};
}

/**
 * Reads a file at a pinned commit from GitHub, GitLab, or Artifacts. A Blob retains the original
 * bytes and exposes `.text()`, `.arrayBuffer()`, and `.stream()` to the caller.
 *
 * @param repository - Repository and optional credentials.
 * @param commit - Full Git commit ID.
 * @param path - Repository-relative file path.
 * @param fetcher - Optional HTTP implementation.
 * @returns The file, or null when an Artifacts binding reports it absent.
 * @since 1.0.0
 */
export async function readGitFile(
	repository: GitRepository,
	commit: string,
	path: string,
	fetcher: typeof fetch = fetch
): Promise<Blob | null> {
	if (!/^[0-9a-f]{40}$/i.test(commit)) throw new TypeError('A pinned Git commit ID is required');
	filePath(path);
	if (repository.provider === 'artifacts')
		return readArtifactsFile(repository, commit, path, fetcher);
	const repo = project(repository);
	let url: string;
	if (repository.provider === 'github') {
		if (repo.split('/').length !== 2) throw new TypeError('Invalid GitHub repository path');
		url = `https://api.github.com/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${commit}`;
	} else if (repository.provider === 'gitlab') {
		url = `https://gitlab.com/api/v4/projects/${encodeURIComponent(repo)}/repository/files/${encodeURIComponent(path)}/raw?ref=${commit}`;
	} else throw new TypeError('Unsupported Git provider');
	const response = await fetcher(url, {
		headers:
			repository.provider === 'github'
				? { ...requestHeaders(repository), accept: 'application/vnd.github.raw+json' }
				: requestHeaders(repository),
		redirect: 'error'
	});
	if (!response.ok)
		throw new GitProviderError('Git provider could not read the file', response.status);
	return response.blob();
}

/**
 * Lists one page of the immediate children of a directory at a pinned commit. GitLab may return a
 * next page; GitHub returns the whole immediate tree or rejects a truncated response.
 *
 * @param repository - GitHub, GitLab, or binding-backed Artifacts repository.
 * @param commit - Full Git commit ID.
 * @param path - Directory relative to the repository root, or an empty string for the root.
 * @param page - GitLab page number, beginning at 1.
 * @param fetcher - Optional HTTP implementation.
 * @returns Tree entries and an optional next GitLab page.
 * @since 1.0.0
 */
export async function listGitTree(
	repository: GitRepository,
	commit: string,
	path = '',
	page = 1,
	fetcher: typeof fetch = fetch
): Promise<{ entries: GitTreeEntry[]; nextPage?: number }> {
	if (!/^[0-9a-f]{40}$/i.test(commit) || !Number.isSafeInteger(page) || page < 1)
		throw new TypeError('Invalid commit or page');
	if (path) filePath(path);
	if (repository.provider === 'artifacts') {
		if (!repository.binding || page !== 1)
			throw new TypeError('An Artifacts binding is required for tree listing');
		const handle = await repository.binding.get(repository.repo);
		try {
			if (!handle.readCommit || !handle.readTree)
				throw new GitProviderError('Artifacts tree reads are unavailable');
			const result = await handle.readCommit(commit);
			let tree = result?.treeHash;
			if (!tree || !/^[0-9a-f]{40}$/i.test(tree))
				throw new GitProviderError(
					'Artifacts commit does not exist or has an invalid tree'
				);
			const segments = path ? path.split('/') : [];
			for (let depth = 0; ; depth++) {
				const body = await handle.readTree(tree);
				if (!body) throw new GitProviderError('Artifacts tree does not exist');
				const prefix = segments.slice(0, depth).join('/');
				const entries: GitTreeEntry[] = body.map((item) => {
					if (
						!item.name ||
						item.name.includes('/') ||
						!/^[0-9a-f]{40}$/i.test(item.hash) ||
						!['blob', 'tree', 'exec', 'symlink', 'gitlink'].includes(item.type)
					)
						throw new GitProviderError('Artifacts returned an invalid tree entry');
					return {
						path: prefix ? `${prefix}/${item.name}` : item.name,
						id: item.hash,
						type:
							item.type === 'tree'
								? 'tree'
								: item.type === 'gitlink'
									? 'commit'
									: 'blob',
						mode: item.mode
					};
				});
				if (depth === segments.length) return { entries };
				const wanted = prefix ? `${prefix}/${segments[depth]}` : segments[depth];
				const entry = entries.find((item) => item.path === wanted && item.type === 'tree');
				if (!entry) throw new GitProviderError('Artifacts directory does not exist', 404);
				tree = entry.id;
			}
		} finally {
			handle[Symbol.dispose]();
		}
	}
	const repo = project(repository);
	if (repository.provider === 'github') {
		if (repo.split('/').length !== 2 || page !== 1)
			throw new TypeError('Invalid GitHub repository or page');
		const base = `https://api.github.com/repos/${repo}/git`;
		const commitResponse = await fetcher(`${base}/commits/${commit}`, {
			headers: requestHeaders(repository),
			redirect: 'error'
		});
		if (!commitResponse.ok)
			throw new GitProviderError('GitHub could not read the commit', commitResponse.status);
		const body = (await commitResponse.json()) as { tree?: { sha?: unknown } };
		let tree = body?.tree?.sha;
		if (typeof tree !== 'string' || !/^[0-9a-f]{40}$/i.test(tree))
			throw new GitProviderError('GitHub returned an invalid commit tree');
		const segments = path ? path.split('/') : [];
		for (let depth = 0; ; depth++) {
			const response = await fetcher(`${base}/trees/${tree}`, {
				headers: requestHeaders(repository),
				redirect: 'error'
			});
			if (!response.ok)
				throw new GitProviderError('GitHub could not list the tree', response.status);
			const result = (await response.json()) as { truncated?: unknown; tree?: unknown };
			if (result?.truncated !== false || !Array.isArray(result.tree))
				throw new GitProviderError('GitHub directory is not a complete tree');
			const prefix = segments.slice(0, depth).join('/');
			const entries: GitTreeEntry[] = result.tree.map(
				(item: { path?: unknown; sha?: unknown; type?: unknown; mode?: unknown }) => {
					if (
						typeof item.path !== 'string' ||
						!item.path ||
						item.path.includes('/') ||
						typeof item.sha !== 'string' ||
						!/^[0-9a-f]{40}$/i.test(item.sha) ||
						(item.type !== 'blob' && item.type !== 'tree' && item.type !== 'commit') ||
						typeof item.mode !== 'string'
					)
						throw new GitProviderError('GitHub returned an invalid tree entry');
					return {
						path: prefix ? `${prefix}/${item.path}` : item.path,
						id: item.sha,
						type: item.type,
						mode: item.mode
					};
				}
			);
			if (depth === segments.length) return { entries };
			const wanted = prefix ? `${prefix}/${segments[depth]}` : segments[depth];
			const entry = entries.find((item) => item.path === wanted && item.type === 'tree');
			if (!entry) throw new GitProviderError('GitHub directory does not exist', 404);
			tree = entry.id;
		}
	}
	if (repository.provider !== 'gitlab')
		throw new TypeError('Tree listing is unavailable for this provider');
	const url = new URL(
		`https://gitlab.com/api/v4/projects/${encodeURIComponent(repo)}/repository/tree`
	);
	url.searchParams.set('ref', commit);
	url.searchParams.set('per_page', '100');
	url.searchParams.set('page', String(page));
	if (path) url.searchParams.set('path', path);
	const response = await fetcher(url.toString(), {
		headers: requestHeaders(repository),
		redirect: 'error'
	});
	if (!response.ok) throw new GitProviderError('GitLab could not list the tree', response.status);
	const body = (await response.json()) as unknown;
	if (!Array.isArray(body)) throw new GitProviderError('GitLab returned an invalid tree');
	const entries: GitTreeEntry[] = body.map(
		(item: { path?: unknown; id?: unknown; type?: unknown; mode?: unknown }): GitTreeEntry => {
			if (
				typeof item.path !== 'string' ||
				typeof item.id !== 'string' ||
				!/^[0-9a-f]{40}$/i.test(item.id) ||
				(item.type !== 'blob' && item.type !== 'tree' && item.type !== 'commit') ||
				typeof item.mode !== 'string'
			)
				throw new GitProviderError('GitLab returned an invalid tree entry');
			return { path: item.path, id: item.id, type: item.type, mode: item.mode };
		}
	);
	const next = response.headers.get('x-next-page');
	if (
		next &&
		(!/^\d+$/.test(next) || !Number.isSafeInteger(Number(next)) || Number(next) <= page)
	)
		throw new GitProviderError('GitLab returned an invalid next page');
	return {
		entries,
		...(next ? { nextPage: Number(next) } : body.length === 100 ? { nextPage: page + 1 } : {})
	};
}
