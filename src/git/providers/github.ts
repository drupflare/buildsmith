import { BuildsmithError } from '../../core/errors';
import type { CommitRequest, CommitResult, FileChange } from '../changes';
import {
	authorize,
	checkPaths,
	checkRequest,
	conflict,
	ensureOk,
	fromBase64,
	invalidReply,
	now,
	positive,
	readJson,
	refusal,
	send,
	split,
	toBase64,
	withCommits
} from './common';
import type { CommitProvider, ProviderContext } from './types';

const API = 'https://api.github.com';
const HOST = 'github.com';
// the REST version the dashboard's token and repository calls were read against
const API_VERSION = '2026-03-10';
const SHA = /^[0-9a-f]{40}$/i;
// unverified: the docs do not describe the stale-head error text
const STALE_HEAD = /expected|was modified|Head branch/i;

// unverified: the createCommitOnBranch docs state no size or count limit, so these placeholders stay
const DEFAULT_MAX_CHANGES = 500;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

/** Options for {@link createGitHubProvider}. */
export interface GitHubProviderOptions {
	/** Repository as `owner/name`. */
	repo: string;
	/** Most file changes in one commit. Defaults to an unverified placeholder. */
	maxChanges?: number;
	/** Most content bytes in one GraphQL commit. Defaults to an unverified placeholder. */
	maxBytes?: number;
}

/**
 * Creates a GitHub commit provider. Commits go through the GraphQL `createCommitOnBranch`
 * mutation, which checks the expected head atomically. A commit that has a rename, a mode change,
 * a file over the byte ceiling or an author goes through the REST git-data path: blobs, a tree on
 * `base_tree`, a commit, then a non-forced ref update. A rename keeps the source entry's blob and
 * mode, and a chmod reuses the blob with the new mode. Both read the entry from a recursive listing
 * of the base tree, so no file content is read through the contents API. The listing is capped by GitHub at 100,000
 * entries and 7 MB, and a truncated listing is refused. The conflict match on the GraphQL error
 * text is unverified; the docs do not document the stale-head error.
 *
 * @param options - Repository path and optional per-commit ceilings.
 * @returns A commit provider for the repository.
 * @throws {TypeError} If the repository path or a ceiling is invalid.
 * @since 1.0.0
 */
export function createGitHubProvider(options: GitHubProviderOptions): CommitProvider {
	const { repo } = options;
	if (
		!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
		repo.split('/').some((part) => part === '.' || part === '..')
	)
		throw new TypeError('Invalid GitHub repository path');
	const limits = {
		maxChanges: positive('maxChanges', options.maxChanges ?? DEFAULT_MAX_CHANGES),
		maxBytes: positive('maxBytes', options.maxBytes ?? DEFAULT_MAX_BYTES),
		source: 'unverified' as const
	};
	return {
		kind: 'github',
		limits,
		head(branch, ctx) {
			return readHead(ctx, repo, branch);
		},
		async commit(request, ctx) {
			checkRequest(request);
			checkPaths(request.changes);
			ctx.meter.spend('files', request.changes.length);
			if ((await readHead(ctx, repo, request.branch)) !== request.expectedHead.toLowerCase())
				throw conflict({ expectedHead: request.expectedHead });
			const changes = request.changes;
			const rest =
				request.author !== undefined ||
				changes.some(
					(change) =>
						change.kind === 'rename' ||
						change.kind === 'chmod' ||
						(change.kind === 'write' &&
							(change.mode !== undefined ||
								change.content.byteLength > limits.maxBytes))
				);
			const groups = rest
				? split(changes, limits.maxChanges, () => 0)
				: split(changes, limits.maxChanges, sizeOf, limits.maxBytes);
			const commits: string[] = [];
			let expected = request.expectedHead.toLowerCase();
			let tree = '';
			try {
				for (const group of groups) {
					const made = rest
						? await restCommit(ctx, repo, request, expected, group)
						: await graphqlCommit(ctx, repo, request, expected, group);
					commits.push(made.commit);
					expected = made.commit;
					tree = made.tree;
				}
			} catch (error) {
				throw withCommits(error, commits);
			}
			return { commit: expected, tree, commits } satisfies CommitResult;
		}
	};
}

function sizeOf(change: FileChange): number {
	return change.kind === 'write' ? change.content.byteLength : 0;
}

function segments(path: string): string {
	return path.split('/').map(encodeURIComponent).join('/');
}

async function call(
	ctx: ProviderContext,
	repo: string,
	method: 'GET' | 'POST' | 'PATCH',
	path: string,
	body: unknown,
	purpose: 'read' | 'write',
	mutation = false
): Promise<Response> {
	const headers: Record<string, string> = {
		accept: 'application/vnd.github+json',
		'x-github-api-version': API_VERSION,
		authorization: await authorize(ctx, HOST, repo, purpose)
	};
	const init: RequestInit = { method, headers };
	if (body !== undefined) {
		headers['content-type'] = 'application/json';
		init.body = JSON.stringify(body);
	}
	return send(ctx, `${API}${path}`, init, mutation);
}

async function readHead(ctx: ProviderContext, repo: string, branch: string): Promise<string> {
	const response = await call(
		ctx,
		repo,
		'GET',
		`/repos/${repo}/git/ref/heads/${segments(branch)}`,
		undefined,
		'read'
	);
	await ensureOk(ctx, response);
	const body = (await readJson(response)) as { object?: { sha?: unknown } } | null;
	const sha = body?.object?.sha;
	if (typeof sha !== 'string' || !SHA.test(sha)) throw invalidReply();
	return sha.toLowerCase();
}

/** Lists every blob under a tree, keyed by path. GitHub caps a recursive listing, so a truncated one is refused. */
async function blobListing(
	ctx: ProviderContext,
	repo: string,
	tree: string
): Promise<Map<string, { sha: string; mode: string }>> {
	const response = await call(
		ctx,
		repo,
		'GET',
		`/repos/${repo}/git/trees/${tree}?recursive=1`,
		undefined,
		'read'
	);
	await ensureOk(ctx, response);
	const body = (await readJson(response)) as {
		truncated?: unknown;
		tree?: { path?: unknown; mode?: unknown; type?: unknown; sha?: unknown }[];
	} | null;
	if (body?.truncated === true)
		throw new BuildsmithError('Unsatisfiable', 'The repository tree is too large to list', {
			stage: 'publish',
			remedy: 'split the repository or commit without renames'
		});
	const blobs = new Map<string, { sha: string; mode: string }>();
	for (const item of body?.tree ?? []) {
		if (item.type !== 'blob') continue;
		if (
			typeof item.path !== 'string' ||
			typeof item.sha !== 'string' ||
			typeof item.mode !== 'string'
		)
			throw invalidReply();
		blobs.set(item.path, { sha: item.sha.toLowerCase(), mode: item.mode });
	}
	return blobs;
}

async function graphqlCommit(
	ctx: ProviderContext,
	repo: string,
	request: CommitRequest,
	expected: string,
	group: readonly FileChange[]
): Promise<{ commit: string; tree: string }> {
	const additions: { path: string; contents: string }[] = [];
	const deletions: { path: string }[] = [];
	for (const change of group) {
		if (change.kind === 'write')
			additions.push({ path: change.path, contents: toBase64(change.content) });
		else if (change.kind === 'delete') deletions.push({ path: change.path });
	}
	const [headline = '', ...rest] = request.message.split('\n');
	const body = rest.join('\n').trim();
	const response = await call(
		ctx,
		repo,
		'POST',
		'/graphql',
		{
			query: 'mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid tree { oid } } } }',
			variables: {
				input: {
					branch: { repositoryNameWithOwner: repo, branchName: request.branch },
					expectedHeadOid: expected,
					message: body ? { headline, body } : { headline },
					fileChanges: { additions, deletions }
				}
			}
		},
		'write',
		true
	);
	await ensureOk(ctx, response);
	const reply = (await readJson(response, true)) as {
		data?: {
			createCommitOnBranch?: { commit?: { oid?: unknown; tree?: { oid?: unknown } } } | null;
		} | null;
		errors?: { message?: unknown; type?: unknown }[];
	} | null;
	if (reply?.errors?.length) {
		if (reply.errors.some((error) => STALE_HEAD.test(String(error.message)))) throw conflict();
		throw new BuildsmithError('Unsatisfiable', 'GitHub rejected the commit', {
			stage: 'publish',
			remedy: 'check the file paths and the branch',
			detail: { types: reply.errors.map((error) => error.type) }
		});
	}
	const commit = reply?.data?.createCommitOnBranch?.commit;
	const oid = commit?.oid;
	const tree = commit?.tree?.oid;
	if (typeof oid !== 'string' || !SHA.test(oid) || typeof tree !== 'string' || !SHA.test(tree))
		throw invalidReply('unknown');
	return { commit: oid.toLowerCase(), tree: tree.toLowerCase() };
}

async function restCommit(
	ctx: ProviderContext,
	repo: string,
	request: CommitRequest,
	expected: string,
	group: readonly FileChange[]
): Promise<{ commit: string; tree: string }> {
	const headCommit = await call(
		ctx,
		repo,
		'GET',
		`/repos/${repo}/git/commits/${expected}`,
		undefined,
		'read'
	);
	await ensureOk(ctx, headCommit);
	const baseTree = ((await readJson(headCommit)) as { tree?: { sha?: unknown } } | null)?.tree
		?.sha;
	if (typeof baseTree !== 'string' || !SHA.test(baseTree)) throw invalidReply();

	const entries: { path: string; mode: string; type: 'blob'; sha: string | null }[] = [];
	const listing = group.some((change) => change.kind === 'rename' || change.kind === 'chmod')
		? await blobListing(ctx, repo, baseTree)
		: undefined;
	for (const change of group) {
		if (change.kind === 'rename') {
			const source = listing?.get(change.from);
			if (!source)
				throw new BuildsmithError(
					'Unsatisfiable',
					'A file to rename is missing at the head',
					{
						stage: 'publish',
						remedy: 'read head() and rebuild the commit'
					}
				);
			entries.push({ path: change.to, mode: source.mode, type: 'blob', sha: source.sha });
			entries.push({ path: change.from, mode: '100644', type: 'blob', sha: null });
			continue;
		}
		if (change.kind === 'write') {
			const blob = await call(
				ctx,
				repo,
				'POST',
				`/repos/${repo}/git/blobs`,
				{ content: toBase64(change.content), encoding: 'base64' },
				'write'
			);
			await ensureOk(ctx, blob);
			const sha = ((await readJson(blob)) as { sha?: unknown } | null)?.sha;
			if (typeof sha !== 'string' || !SHA.test(sha)) throw invalidReply();
			entries.push({ path: change.path, mode: change.mode ?? '100644', type: 'blob', sha });
		} else if (change.kind === 'delete') {
			entries.push({ path: change.path, mode: '100644', type: 'blob', sha: null });
		} else {
			const source = listing?.get(change.path);
			if (!source)
				throw new BuildsmithError(
					'Unsatisfiable',
					'A file to chmod is missing at the head',
					{
						stage: 'publish',
						remedy: 'read head() and rebuild the commit'
					}
				);
			entries.push({ path: change.path, mode: change.mode, type: 'blob', sha: source.sha });
		}
	}

	const tree = await call(
		ctx,
		repo,
		'POST',
		`/repos/${repo}/git/trees`,
		{ base_tree: baseTree, tree: entries },
		'write'
	);
	await ensureOk(ctx, tree);
	const treeSha = ((await readJson(tree)) as { sha?: unknown } | null)?.sha;
	if (typeof treeSha !== 'string' || !SHA.test(treeSha)) throw invalidReply();

	const commitBody: Record<string, unknown> = {
		message: request.message,
		tree: treeSha,
		parents: [expected]
	};
	if (request.author)
		commitBody.author = {
			name: request.author.name,
			email: request.author.email,
			date: (request.author.date ?? new Date(now(ctx))).toISOString()
		};
	const commit = await call(ctx, repo, 'POST', `/repos/${repo}/git/commits`, commitBody, 'write');
	await ensureOk(ctx, commit);
	const commitSha = ((await readJson(commit)) as { sha?: unknown } | null)?.sha;
	if (typeof commitSha !== 'string' || !SHA.test(commitSha)) throw invalidReply();

	const ref = await call(
		ctx,
		repo,
		'PATCH',
		`/repos/${repo}/git/refs/heads/${segments(request.branch)}`,
		{ sha: commitSha, force: false },
		'write',
		true
	);
	if (ref.status === 422) {
		await ref.body?.cancel();
		throw conflict({ expectedHead: expected });
	}
	await ensureOk(ctx, ref);
	return { commit: commitSha.toLowerCase(), tree: treeSha.toLowerCase() };
}

/** Options for {@link githubAppJwt}. */
export interface GitHubAppJwtOptions {
	appId: string;
	/** PKCS#8 PEM. A PKCS#1 key must be converted first. */
	privateKey: string;
	nowMs: number;
}

const b64url = (bytes: Uint8Array) =>
	toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Signs the RS256 JWT that GitHub requires before it issues an installation token. The token is
 * valid for ten minutes, and its issue time sits a minute back for clock skew. Nothing is stored.
 *
 * @param options - App ID, PKCS#8 private key and the current time in milliseconds.
 * @returns The compact JWT.
 * @throws {TypeError} If the key is PKCS#1 or not PEM.
 * @since 1.0.0
 */
export async function githubAppJwt(options: GitHubAppJwtOptions): Promise<string> {
	if (options.privateKey.includes('BEGIN RSA PRIVATE KEY'))
		throw new TypeError('GitHub App key must be PKCS#8; convert the PKCS#1 key first');
	const body = options.privateKey.replace(/-----[^-]+-----|\s/g, '');
	if (!body) throw new TypeError('GitHub App key is not PEM');
	const key = await crypto.subtle.importKey(
		'pkcs8',
		fromBase64(body) as Uint8Array<ArrayBuffer>,
		{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
		false,
		['sign']
	);
	const issued = Math.floor(options.nowMs / 1000) - 60;
	const encoder = new TextEncoder();
	const signing = `${b64url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))}.${b64url(
		encoder.encode(JSON.stringify({ iat: issued, exp: issued + 600, iss: options.appId }))
	)}`;
	const signature = new Uint8Array(
		await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(signing))
	);
	return `${signing}.${b64url(signature)}`;
}

/**
 * Exchanges an App JWT for an installation token. The caller keeps the token; nothing is stored.
 *
 * @param ctx - Provider context whose fetch and host policy are used.
 * @param options - The App JWT and installation ID.
 * @returns The token and its expiry as GitHub reports it.
 * @throws {BuildsmithError} `AuthRequired` when GitHub refuses the JWT, `NetworkFailure` otherwise.
 * @since 1.0.0
 */
export async function githubInstallationToken(
	ctx: ProviderContext,
	options: { jwt: string; installationId: string }
): Promise<{ token: string; expiresAt: string }> {
	const response = await send(
		ctx,
		`${API}/app/installations/${encodeURIComponent(options.installationId)}/access_tokens`,
		{
			method: 'POST',
			headers: {
				accept: 'application/vnd.github+json',
				'x-github-api-version': API_VERSION,
				authorization: `Bearer ${options.jwt}`
			}
		}
	);
	if (!response.ok) throw await refusal(ctx, response);
	const body = (await readJson(response)) as { token?: unknown; expires_at?: unknown } | null;
	if (typeof body?.token !== 'string' || !body.token || typeof body.expires_at !== 'string')
		throw invalidReply();
	return { token: body.token, expiresAt: body.expires_at };
}
