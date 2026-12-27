import { BuildsmithError } from '../../core/errors';
import type { CommitRequest, CommitResult, FileChange } from '../changes';
import { createGitBlob, createGitCommit, createGitTree, type GitObject } from '../objects';
import {
	artifactsRemote,
	resolveRef,
	type ArtifactsBinding,
	type ArtifactsRepositoryHandle,
	type GitRepository
} from '../providers';
import { pushGitObjects } from '../push';
import { checkPaths, checkRequest, now, send } from './common';
import type { CommitProvider, ProviderContext, ProviderLimits } from './types';

const CF_HOST = 'api.cloudflare.com';

// documented figures from the task spec; not re-read from Cloudflare's docs in this change
// Cloudflare's Artifacts limits page: 64 MiB per push, 50,000 objects per push, 32 MiB per file
const DOCUMENTED = {
	maxBytes: 64 * 1024 * 1024,
	maxObjects: 50_000,
	maxFileBytes: 32 * 1024 * 1024
};

/** Options for {@link createArtifactsProvider}. Give a namespace binding, or an account and namespace for REST. */
export interface ArtifactsProviderOptions {
	/** Repository name inside the namespace. */
	repo: string;
	/** Namespace binding. Commits need it, because tree reads go through it. */
	binding?: ArtifactsBinding;
	/** Cloudflare account ID for REST requests. */
	accountId?: string;
	/** Artifacts namespace for REST requests. */
	namespace?: string;
}

/** An Artifacts commit provider with the ceiling probe. */
export interface ArtifactsProvider extends CommitProvider {
	limits: ProviderLimits;
	/**
	 * Reads the repository reply for `maxObjectsPerPush` and updates `limits`.
	 * Those field names were not confirmed against a live reply; without them the documented
	 * figures stay in effect. Binding-only setups keep the documented figures without a request.
	 */
	probeLimits(ctx: ProviderContext): Promise<ProviderLimits>;
}

interface Entry {
	name: string;
	hash: string;
	type: string;
	mode: string;
}

interface TreeEntry {
	mode: string;
	id: string;
	type: string;
}

interface Edit {
	parts: string[];
	op: 'put' | 'remove';
	id?: string;
	mode?: string;
}

type Lookup = (path: string) => Promise<Entry | undefined>;
type Children = (hash: string) => Promise<Map<string, Entry>>;

/**
 * Creates an Artifacts commit provider. A commit reads the head's trees through the namespace
 * binding, rebuilds each directory a change touches, and pushes the new objects with a
 * receive-pack request that checks the old ref. Refusals for the object and byte ceilings happen
 * before any request is sent. Commits need an author, because Git objects carry one.
 *
 * @param options - Repository name, and a binding or account and namespace.
 * @returns A commit provider for the Artifacts repository.
 * @throws {TypeError} If the repository name is invalid or neither a binding nor REST settings are given.
 * @since 0.1.0
 */
export function createArtifactsProvider(options: ArtifactsProviderOptions): ArtifactsProvider {
	const { repo, binding } = options;
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(repo) || repo === '.' || repo === '..')
		throw new TypeError('Invalid Artifacts repository name');
	const rest =
		options.accountId && options.namespace
			? { accountId: options.accountId, namespace: options.namespace }
			: undefined;
	if (!binding && !rest)
		throw new TypeError('Artifacts needs a binding or an account and namespace');

	const provider: ArtifactsProvider = {
		kind: 'artifacts',
		limits: { ...DOCUMENTED, source: 'documented' },
		head: (branch, ctx) => readHead(ctx, branch),
		probeLimits: async (ctx) => {
			if (!rest) return provider.limits;
			const response = await send(ctx, restUrl(rest.accountId, rest.namespace, repo), {
				headers: {
					accept: 'application/json',
					authorization: `Bearer ${await cloudflareToken(ctx, 'read')}`
				}
			});
			if (!response.ok) {
				await response.body?.cancel();
				throw new BuildsmithError(
					'NetworkFailure',
					`Artifacts answered ${response.status}`,
					{
						stage: 'publish',
						detail: { status: response.status }
					}
				);
			}
			const reply = (await response.json().catch(() => null)) as {
				result?: { limits?: { maxObjectsPerPush?: unknown } };
			} | null;
			const objects = positive(reply?.result?.limits?.maxObjectsPerPush);
			provider.limits = {
				...DOCUMENTED,
				maxObjects: objects ?? DOCUMENTED.maxObjects,
				source: objects !== undefined ? 'response' : 'documented'
			};
			return provider.limits;
		},
		commit: async (request, ctx) => {
			checkRequest(request);
			checkPaths(request.changes);
			ctx.meter.spend('files', request.changes.length);
			if (!binding)
				throw new BuildsmithError(
					'UnsupportedFeature',
					'Artifacts commits need a namespace binding to read trees',
					{
						stage: 'publish',
						remedy: 'pass the namespace binding to createArtifactsProvider'
					}
				);
			if (!request.author)
				throw new BuildsmithError('Unsatisfiable', 'Artifacts commits need an author', {
					stage: 'publish',
					remedy: 'pass author name and email'
				});
			refuseOverCeilings(request.changes, provider.limits);
			const expected = request.expectedHead.toLowerCase();
			if ((await readHead(ctx, request.branch)) !== expected)
				throw new BuildsmithError('Conflict', 'Git branch moved since expectedHead', {
					stage: 'publish',
					retrySafe: true,
					remedy: 'read head() and rebuild the commit from the new head',
					detail: { expectedHead: expected }
				});
			const built = await buildCommit(ctx, binding, expected, request);
			await publish(ctx, request.branch, expected, built.objects, provider.limits);
			return {
				commit: built.commit.id,
				tree: built.root.id,
				commits: [built.commit.id]
			} satisfies CommitResult;
		}
	};
	return provider;

	async function readHead(ctx: ProviderContext, branch: string): Promise<string> {
		const id = await resolveRef(await repository(ctx, 'read'), branch, guarded(ctx));
		return id.toLowerCase();
	}

	async function repository(
		ctx: ProviderContext,
		purpose: 'read' | 'write'
	): Promise<GitRepository> {
		if (binding) return { provider: 'artifacts', repo, binding };
		return {
			provider: 'artifacts',
			repo,
			accountId: rest!.accountId,
			namespace: rest!.namespace,
			token: await cloudflareToken(ctx, purpose)
		};
	}

	async function cloudflareToken(
		ctx: ProviderContext,
		purpose: 'read' | 'write'
	): Promise<string> {
		const lease = await ctx.host.credentials.lease({ host: CF_HOST, purpose, repo });
		if (!lease)
			throw new BuildsmithError('AuthRequired', 'No Cloudflare credential for Artifacts', {
				stage: 'publish',
				remedy: 'lease an Artifacts API token for this repository'
			});
		if (lease.scheme !== 'bearer')
			throw new BuildsmithError('UnsupportedFeature', 'Artifacts takes a bearer token', {
				stage: 'publish'
			});
		return lease.value;
	}

	async function publish(
		ctx: ProviderContext,
		branch: string,
		expected: string,
		objects: GitObject[],
		limits: ProviderLimits
	): Promise<void> {
		const remote = await artifactsRemote(await repository(ctx, 'write'), guarded(ctx)).catch(
			(cause: unknown) => {
				throw readFailure(cause);
			}
		);
		const lease = await ctx.host.credentials.lease({
			host: new URL(remote).host,
			purpose: 'write',
			repo
		});
		if (!lease)
			throw new BuildsmithError(
				'AuthRequired',
				'No Git credential for the Artifacts remote',
				{
					stage: 'publish',
					remedy: 'lease a repository-scoped token with write access'
				}
			);
		try {
			await pushGitObjects({
				remote,
				token: lease.value,
				ref: `refs/heads/${branch}`,
				expectedHead: expected,
				objects,
				maxBytes: limits.maxBytes!,
				fetch: guarded(ctx),
				allowRemote: (url) => ctx.allowRemote(url)
			});
		} catch (cause) {
			throw pushFailure(cause);
		}
	}

	async function buildCommit(
		ctx: ProviderContext,
		source: ArtifactsBinding,
		expected: string,
		request: CommitRequest
	): Promise<{ objects: GitObject[]; root: GitObject; commit: GitObject }> {
		const handle = await source.get(repo);
		try {
			if (!handle.readCommit || !handle.readTree)
				throw new BuildsmithError('UnsupportedFeature', 'This binding cannot read trees', {
					stage: 'publish'
				});
			const head = await handle.readCommit(expected);
			if (!head)
				throw new BuildsmithError(
					'Unsatisfiable',
					'Artifacts cannot read the head commit',
					{
						stage: 'publish'
					}
				);
			return await rebuild(ctx, handle, head.treeHash, expected, request);
		} finally {
			handle[Symbol.dispose]();
		}
	}

	async function rebuild(
		ctx: ProviderContext,
		handle: ArtifactsRepositoryHandle,
		rootHash: string,
		expected: string,
		request: CommitRequest
	): Promise<{ objects: GitObject[]; root: GitObject; commit: GitObject }> {
		const cache = new Map<string, Map<string, Entry>>();
		const children: Children = async (hash) => {
			const cached = cache.get(hash);
			if (cached) return cached;
			const list = await handle.readTree!(hash);
			if (!list)
				throw new BuildsmithError('Unsatisfiable', 'Artifacts tree is missing', {
					stage: 'publish'
				});
			const map = new Map(list.map((entry) => [entry.name, entry] as const));
			cache.set(hash, map);
			return map;
		};
		const lookup: Lookup = async (path) => {
			const parts = path.split('/');
			let hash = rootHash;
			for (let i = 0; i < parts.length; i++) {
				const entry = (await children(hash)).get(parts[i]!);
				if (!entry) return undefined;
				if (i === parts.length - 1) return entry;
				if (entry.type !== 'tree') return undefined;
				hash = entry.hash;
			}
			return undefined;
		};

		const objects: GitObject[] = [];
		const edits: Edit[] = [];
		for (const change of request.changes)
			edits.push(...(await toEdits(change, lookup, objects)));

		const root = await writeTree(rootHash, edits, 0, children, objects, true);
		const identity = {
			name: request.author!.name,
			email: request.author!.email,
			timestamp: Math.floor((request.author!.date ?? new Date(now(ctx))).getTime() / 1000),
			timezone: '+0000'
		};
		const commit = await createGitCommit(
			root.id,
			expected,
			identity,
			identity,
			request.message
		);
		objects.push(commit);
		return { objects, root: root.object, commit };
	}
}

async function toEdits(change: FileChange, lookup: Lookup, objects: GitObject[]): Promise<Edit[]> {
	if (change.kind === 'write') {
		const existing = await lookup(change.path);
		const blob = await createGitBlob(change.content);
		objects.push(blob);
		const mode = change.mode ?? (existing?.type === 'blob' ? modeOf(existing.mode) : '100644');
		return [edit(change.path, 'put', blob.id, mode)];
	}
	if (change.kind === 'delete') {
		await requireBlob(lookup, change.path);
		return [edit(change.path, 'remove')];
	}
	if (change.kind === 'chmod') {
		const existing = await requireBlob(lookup, change.path);
		return [edit(change.path, 'put', existing.hash, change.mode)];
	}
	const source = await requireBlob(lookup, change.from);
	return [edit(change.to, 'put', source.hash, modeOf(source.mode)), edit(change.from, 'remove')];
}

/** Rebuilds one directory from its current entries and the edits below it. Returns the tree and its entry count. */
async function writeTree(
	hash: string | undefined,
	edits: Edit[],
	depth: number,
	children: Children,
	objects: GitObject[],
	isRoot: boolean
): Promise<{ id: string; size: number; object: GitObject }> {
	const entries = new Map<string, TreeEntry>();
	if (hash)
		for (const [name, entry] of await children(hash))
			entries.set(name, { mode: modeOf(entry.mode), id: entry.hash, type: entry.type });

	const groups = new Map<string, Edit[]>();
	for (const item of edits) {
		const name = item.parts[depth]!;
		groups.set(name, [...(groups.get(name) ?? []), item]);
	}
	for (const [name, group] of groups) {
		const leaves = group.filter((item) => item.parts.length === depth + 1);
		const deeper = group.filter((item) => item.parts.length > depth + 1);
		if (leaves.length > 0 && deeper.length > 0)
			throw new BuildsmithError('Unsatisfiable', 'A path is both a file and a directory', {
				stage: 'publish',
				remedy: 'remove the file before writing below its path'
			});
		const current = entries.get(name);
		if (leaves.length > 0) {
			const leaf = leaves[0]!;
			if (leaf.op === 'remove') entries.delete(name);
			else if (current?.type === 'tree')
				throw new BuildsmithError('Unsatisfiable', 'A path is a directory', {
					stage: 'publish',
					remedy: 'write a file path, not a directory'
				});
			else entries.set(name, { mode: leaf.mode!, id: leaf.id!, type: 'blob' });
			continue;
		}
		if (current && current.type !== 'tree')
			throw new BuildsmithError('Unsatisfiable', 'A path is below a file', {
				stage: 'publish',
				remedy: 'remove the file before writing below its path'
			});
		const sub = await writeTree(current?.id, deeper, depth + 1, children, objects, false);
		if (sub.size === 0 && !isRoot) entries.delete(name);
		else entries.set(name, { mode: '40000', id: sub.id, type: 'tree' });
	}

	const object = await createGitTree(
		[...entries].map(([name, entry]) => ({
			name,
			mode: entry.mode as '100644' | '100755' | '120000' | '40000' | '160000',
			id: entry.id
		}))
	);
	objects.push(object);
	return { id: object.id, size: entries.size, object };
}

function refuseOverCeilings(changes: readonly FileChange[], limits: ProviderLimits): void {
	const dirs = new Set<string>();
	let bytes = 0;
	let writes = 0;
	for (const change of changes) {
		if (change.kind === 'write') {
			writes++;
			if (
				limits.maxFileBytes !== undefined &&
				change.content.byteLength > limits.maxFileBytes
			)
				throw new BuildsmithError(
					'Unsatisfiable',
					'A file is over the Artifacts file size',
					{
						stage: 'publish',
						remedy: 'commit the file outside Artifacts or split it',
						detail: { limit: limits.maxFileBytes, source: limits.source }
					}
				);
			bytes += change.content.byteLength;
		}
		const paths = change.kind === 'rename' ? [change.from, change.to] : [change.path];
		for (const path of paths) {
			const parts = path.split('/');
			for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
		}
	}
	if (limits.maxBytes !== undefined && bytes > limits.maxBytes)
		throw new BuildsmithError(
			'Unsatisfiable',
			'Commit content is over the Artifacts push size',
			{
				stage: 'publish',
				remedy: 'split the commit',
				detail: { bytes, limit: limits.maxBytes, source: limits.source }
			}
		);
	const objects = writes + dirs.size + 1;
	if (limits.maxObjects !== undefined && objects > limits.maxObjects)
		throw new BuildsmithError(
			'Unsatisfiable',
			'Commit needs more objects than one Artifacts push allows',
			{
				stage: 'publish',
				remedy: 'split the commit',
				detail: { objects, limit: limits.maxObjects, source: limits.source }
			}
		);
}

function guarded(ctx: ProviderContext): typeof fetch {
	const wrapped = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> =>
		send(ctx, String(input instanceof Request ? input.url : input), init ?? {});
	return wrapped as typeof fetch;
}

function edit(path: string, op: 'put' | 'remove', id?: string, mode?: string): Edit {
	return { parts: path.split('/'), op, id, mode };
}

async function requireBlob(lookup: Lookup, path: string): Promise<Entry> {
	const entry = await lookup(path);
	if (!entry || entry.type !== 'blob')
		throw new BuildsmithError(
			'Unsatisfiable',
			'A file named in the commit is missing at the head',
			{
				stage: 'publish',
				remedy: 'read head() and rebuild the commit'
			}
		);
	return entry;
}

function modeOf(mode: string): string {
	return parseInt(mode, 8).toString(8);
}

function positive(value: unknown): number | undefined {
	return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined;
}

function restUrl(accountId: string, namespace: string, repo: string): string {
	return `https://api.cloudflare.com/client/v4/accounts/${accountId}/artifacts/namespaces/${encodeURIComponent(namespace)}/repos/${encodeURIComponent(repo)}`;
}

/** A failed read of the remote. Nothing was written, so the outcome is not unknown. */
function readFailure(cause: unknown): BuildsmithError {
	if (cause instanceof BuildsmithError) return cause;
	return new BuildsmithError('NetworkFailure', 'Artifacts could not return the Git remote', {
		stage: 'publish',
		cause
	});
}

/** A failed push. The ref may have moved, so the outcome is unknown unless the error is a typed refusal. */
function pushFailure(cause: unknown): BuildsmithError {
	if (cause instanceof BuildsmithError) return cause;
	return new BuildsmithError('NetworkFailure', 'Artifacts did not confirm the push', {
		stage: 'publish',
		remedy: 'call head() and compare before retrying',
		cause,
		detail: { outcome: 'unknown' }
	});
}
