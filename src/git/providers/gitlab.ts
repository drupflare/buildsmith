import { BuildsmithError } from '../../core/errors';
import type { CommitRequest, CommitResult, FileChange } from '../changes';
import {
	authorize,
	checkPaths,
	checkRequest,
	conflict,
	ensureOk,
	invalidReply,
	positive,
	readJson,
	refusal,
	send,
	split,
	toBase64,
	withCommits
} from './common';
import type { CommitProvider, ProviderContext } from './types';

const SHA = /^[0-9a-f]{40}$/i;

// unverified: the Commits API docs state no action count limit, so this placeholder stays
const DEFAULT_MAX_CHANGES = 1000;
// the Commits API docs state a default 300 MB request limit
const DEFAULT_MAX_BYTES = 300_000_000;

/** Options for {@link createGitLabProvider}. */
export interface GitLabProviderOptions {
	/** Project path, including any nested groups. */
	repo: string;
	/** Origin of the GitLab instance. Defaults to `https://gitlab.com`. */
	origin?: string;
	/** Most actions in one commit. Defaults to an unverified placeholder. */
	maxChanges?: number;
	/** Most content bytes in one commit. Defaults to an unverified placeholder. */
	maxBytes?: number;
}

interface Action {
	[key: string]: unknown;
}

/**
 * Creates a GitLab commit provider over the Commits API. Each request sends `start_sha` set to the
 * expected head with `force: false`, so GitLab refuses a commit that would not sit on that head. A
 * write becomes `create` or `update` after a HEAD check on the file, and a rename becomes `move`.
 * The reply does not carry the root tree ID, so `tree` is left undefined in the result.
 *
 * @param options - Project path, origin and optional per-commit ceilings.
 * @returns A commit provider for the project.
 * @throws {TypeError} If the project path, origin or a ceiling is invalid.
 * @since 1.0.0
 */
export function createGitLabProvider(options: GitLabProviderOptions): CommitProvider {
	const { repo } = options;
	if (
		!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/.test(repo) ||
		repo.split('/').some((p) => p === '..')
	)
		throw new TypeError('Invalid GitLab project path');
	const origin = new URL(options.origin ?? 'https://gitlab.com');
	if (
		origin.protocol !== 'https:' ||
		origin.username ||
		origin.password ||
		origin.pathname !== '/'
	)
		throw new TypeError('GitLab origin must be an https origin');
	const base = `${origin.origin}/api/v4/projects/${encodeURIComponent(repo)}/repository`;
	const limits = {
		maxChanges: positive('maxChanges', options.maxChanges ?? DEFAULT_MAX_CHANGES),
		maxBytes: positive('maxBytes', options.maxBytes ?? DEFAULT_MAX_BYTES),
		source: 'unverified' as const
	};
	const lease = (ctx: ProviderContext, purpose: 'read' | 'write') =>
		authorize(ctx, origin.host, repo, purpose);

	async function head(branch: string, ctx: ProviderContext): Promise<string> {
		const response = await send(ctx, `${base}/commits/${encodeURIComponent(branch)}`, {
			headers: { accept: 'application/json', authorization: await lease(ctx, 'read') }
		});
		if (!response.ok) throw await refusal(ctx, response);
		const id = ((await readJson(response)) as { id?: unknown } | null)?.id;
		if (typeof id !== 'string' || !SHA.test(id)) throw invalidReply();
		return id.toLowerCase();
	}

	async function exists(ctx: ProviderContext, path: string, ref: string): Promise<boolean> {
		const response = await send(
			ctx,
			`${base}/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`,
			{ method: 'HEAD', headers: { authorization: await lease(ctx, 'read') } }
		);
		if (response.status === 404) return false;
		if (!response.ok) throw await refusal(ctx, response);
		return true;
	}

	async function toAction(
		ctx: ProviderContext,
		change: FileChange,
		expected: string
	): Promise<Action> {
		if (change.kind === 'rename')
			return { action: 'move', file_path: change.to, previous_path: change.from };
		if (change.kind === 'delete') return { action: 'delete', file_path: change.path };
		if (change.kind === 'chmod')
			return {
				action: 'chmod',
				file_path: change.path,
				execute_filemode: change.mode === '100755'
			};
		const action: Action = {
			action: (await exists(ctx, change.path, expected)) ? 'update' : 'create',
			file_path: change.path,
			content: toBase64(change.content),
			encoding: 'base64'
		};
		if (change.mode !== undefined) action.execute_filemode = change.mode === '100755';
		return action;
	}

	return {
		kind: 'gitlab',
		limits,
		head,
		async commit(request: CommitRequest, ctx: ProviderContext): Promise<CommitResult> {
			checkRequest(request);
			checkPaths(request.changes);
			ctx.meter.spend('files', request.changes.length);
			const expectedHead = request.expectedHead.toLowerCase();
			if ((await head(request.branch, ctx)) !== expectedHead)
				throw conflict({ expectedHead });

			const actions: { action: Action; bytes: number }[] = [];
			for (const change of request.changes) {
				actions.push({
					action: await toAction(ctx, change, expectedHead),
					bytes: change.kind === 'write' ? change.content.byteLength : 0
				});
			}
			const groups = split(actions, limits.maxChanges, (item) => item.bytes, limits.maxBytes);
			const commits: string[] = [];
			let expected = expectedHead;
			try {
				for (const group of groups) {
					const commit = await createCommit(
						ctx,
						request,
						expected,
						group.map((item) => item.action)
					);
					commits.push(commit);
					expected = commit;
				}
			} catch (error) {
				throw withCommits(error, commits);
			}
			return { commit: expected, commits };
		}
	};

	async function createCommit(
		ctx: ProviderContext,
		request: CommitRequest,
		expected: string,
		actions: Action[]
	): Promise<string> {
		const body: Record<string, unknown> = {
			branch: request.branch,
			commit_message: request.message,
			actions,
			start_sha: expected,
			force: false
		};
		if (request.author) {
			body.author_name = request.author.name;
			body.author_email = request.author.email;
			if (request.author.date) body.author_date = request.author.date.toISOString();
		}
		const response = await send(
			ctx,
			`${base}/commits`,
			{
				method: 'POST',
				headers: {
					accept: 'application/json',
					'content-type': 'application/json',
					authorization: await lease(ctx, 'write')
				},
				body: JSON.stringify(body)
			},
			true
		);
		await ensureOk(ctx, response);
		const reply = (await readJson(response, true)) as {
			id?: unknown;
			parent_ids?: unknown;
		} | null;
		if (typeof reply?.id !== 'string' || !SHA.test(reply.id)) throw invalidReply('unknown');
		const commit = reply.id.toLowerCase();
		const parents = Array.isArray(reply.parent_ids) ? reply.parent_ids : [];
		if (parents.length !== 1 || String(parents[0]).toLowerCase() !== expected)
			throw new BuildsmithError(
				'Conflict',
				'GitLab applied the commit on a different parent',
				{
					stage: 'publish',
					retrySafe: false,
					remedy: 'read head() and inspect the commit before rebuilding',
					detail: { commit }
				}
			);
		return commit;
	}
}
