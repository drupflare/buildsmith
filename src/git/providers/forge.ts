import { authorize, ensureOk, invalidReply, readJson, send } from './common';
import type { ProviderContext } from './types';

/** A forge with an API beyond the Git protocol. */
export type ForgeKind = 'github' | 'gitlab' | 'bitbucket' | 'gitea';

/** One repository on a forge, with where its API and Git origin live. */
export interface Forge {
	kind: ForgeKind;
	/** `owner/repo`, `group/sub/project` or `workspace/slug`. */
	repo: string;
	/**
	 * Origin of the API host. GitHub Enterprise takes its `/api/v3` path. Defaults to the public host of
	 * GitHub, GitLab and Bitbucket; Gitea has no default.
	 */
	host?: string;
	/** Clone URL, for a host whose Git origin does not follow from `host`. */
	clone?: string;
}

/** A pull or merge request in one shape across forges. */
export interface PullRequest {
	id: string;
	title: string;
	/** The source branch. */
	branch: string;
	target: string;
	sha: string | null;
	author: string;
	url: string;
	draft: boolean;
}

/** A commit status state, in the vocabulary every forge shares. */
export type StatusState = 'pending' | 'running' | 'success' | 'failed';

/** One commit status. `context` names the check; `branch` is sent to GitLab only. */
export interface CommitStatus {
	state: StatusState;
	description: string;
	targetUrl: string;
	context: string;
	branch?: string;
}

/** The forge calls a site makes. Each takes the context of one provider call. */
export interface ForgeClient {
	/** The default branch, or undefined when the forge reports none. */
	defaultBranch(ctx: ProviderContext): Promise<string | undefined>;
	/** The first page of open pull or merge requests, up to 50. */
	pullRequests(ctx: ProviderContext): Promise<PullRequest[]>;
	/** Writes a commit status on one commit. */
	reportStatus(sha: string, status: CommitStatus, ctx: ProviderContext): Promise<void>;
	/** Registers a webhook for push and pull request events that signs deliveries with `secret`. */
	createHook(deliverTo: string, secret: string, ctx: ProviderContext): Promise<void>;
}

const SEGMENT = /^[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/i;
const DEFAULT_HOST: Record<ForgeKind, string | undefined> = {
	github: 'https://api.github.com',
	gitlab: 'https://gitlab.com',
	bitbucket: 'https://api.bitbucket.org',
	gitea: undefined
};
const STATE: Record<ForgeKind, Record<StatusState, string>> = {
	github: { pending: 'pending', running: 'pending', success: 'success', failed: 'failure' },
	gitea: { pending: 'pending', running: 'pending', success: 'success', failed: 'failure' },
	gitlab: { pending: 'pending', running: 'running', success: 'success', failed: 'failed' },
	bitbucket: {
		pending: 'INPROGRESS',
		running: 'INPROGRESS',
		success: 'SUCCESSFUL',
		failed: 'FAILED'
	}
};

interface Endpoints {
	api: string;
	repo: string;
	pulls: string;
	hooks: string;
	status(sha: string): string;
}

/** The URLs for one forge repository. Throws `TypeError` for a path or host that does not fit. */
function endpoints(forge: Forge): Endpoints {
	const parts = forge.repo.split('/');
	if (
		parts.length < 2 ||
		(forge.kind !== 'gitlab' && parts.length !== 2) ||
		parts.some((part) => !SEGMENT.test(part) || part === '..' || part === '.')
	)
		throw new TypeError('Invalid forge repository path');
	const host = forge.host ?? DEFAULT_HOST[forge.kind];
	if (host === undefined) throw new TypeError(`A ${forge.kind} forge needs a host`);
	const origin = new URL(host);
	if (
		origin.protocol !== 'https:' ||
		origin.username ||
		origin.password ||
		origin.search ||
		origin.hash ||
		!(origin.pathname === '/' || (forge.kind === 'github' && origin.pathname === '/api/v3'))
	)
		throw new TypeError('Forge host must be an https origin');
	const api = `${origin.origin}${origin.pathname.replace(/\/$/, '')}`;

	if (forge.kind === 'gitlab') {
		const project = `${api}/api/v4/projects/${encodeURIComponent(forge.repo)}`;
		return {
			api,
			repo: project,
			pulls: `${project}/merge_requests?state=opened&per_page=50`,
			hooks: `${project}/hooks`,
			status: (sha) => `${project}/statuses/${sha}`
		};
	}
	const path = parts.map(encodeURIComponent).join('/');
	if (forge.kind === 'bitbucket') {
		const repo = `${api}/2.0/repositories/${path}`;
		return {
			api,
			repo,
			pulls: `${repo}/pullrequests?state=OPEN&pagelen=50`,
			hooks: `${repo}/hooks`,
			status: (sha) => `${repo}/commit/${sha}/statuses/build`
		};
	}
	const repo = forge.kind === 'github' ? `${api}/repos/${path}` : `${api}/api/v1/repos/${path}`;
	return {
		api,
		repo,
		pulls:
			forge.kind === 'github'
				? `${repo}/pulls?state=open&per_page=50`
				: `${repo}/pulls?state=open&limit=50`,
		hooks: `${repo}/hooks`,
		status: (sha) => `${repo}/statuses/${sha}`
	};
}

/**
 * The Git origin of a forge repository: the web host for GitHub, `bitbucket.org` for Bitbucket, and
 * the API origin for GitLab and Gitea. An explicit `clone` wins.
 *
 * @param forge - Repository and host settings.
 * @returns An https clone URL.
 * @throws {TypeError} If the path or host does not fit the forge, or the explicit clone is not https.
 * @since 1.0.0
 */
export function cloneUrl(forge: Forge): string {
	if (forge.clone !== undefined) {
		if (new URL(forge.clone).protocol !== 'https:')
			throw new TypeError('A clone URL must be https');
		return forge.clone;
	}
	const { api } = endpoints(forge);
	const web =
		forge.kind === 'bitbucket'
			? 'https://bitbucket.org'
			: forge.kind === 'github'
				? api === DEFAULT_HOST.github
					? 'https://github.com'
					: api.replace(/\/api\/v3$/, '')
				: api;
	return `${web}/${forge.repo}.git`;
}

/**
 * Creates the forge calls for one repository. Each call leases a credential for its host and repository
 * and sends it under the host policy. A write that fails at the network or with a 5xx status carries
 * `detail.outcome = 'unknown'`.
 *
 * @param forge - Repository and host settings.
 * @returns The forge calls.
 * @throws {TypeError} If the path or host does not fit the forge.
 * @since 1.0.0
 */
export function createForge(forge: Forge): ForgeClient {
	const ep = endpoints(forge);
	return {
		async defaultBranch(ctx) {
			const body = record(await read(ctx, forge, ep.repo));
			const branch =
				forge.kind === 'bitbucket' ? obj(body.mainbranch).name : body.default_branch;
			return typeof branch === 'string' && branch !== '' ? branch : undefined;
		},
		async pullRequests(ctx) {
			const body = await read(ctx, forge, ep.pulls);
			const items = forge.kind === 'bitbucket' ? record(body).values : body;
			if (!Array.isArray(items)) throw invalidReply();
			return items.map((item) => toPullRequest(forge.kind, record(item)));
		},
		async reportStatus(sha, status, ctx) {
			if (!SHA.test(sha)) throw new TypeError('Invalid commit ID');
			await write(ctx, forge, ep.status(sha.toLowerCase()), statusBody(forge.kind, status));
		},
		async createHook(deliverTo, secret, ctx) {
			if (secret === '') throw new TypeError('A webhook secret is required');
			if (new URL(deliverTo).protocol !== 'https:')
				throw new TypeError('A webhook must deliver over https');
			await write(ctx, forge, ep.hooks, hookBody(forge.kind, deliverTo, secret));
		}
	};
}

async function authorization(
	ctx: ProviderContext,
	forge: Forge,
	url: string,
	purpose: 'read' | 'write'
): Promise<string> {
	const value = await authorize(ctx, new URL(url).host, forge.repo, purpose);
	// gitea spells its token scheme `token`, not `Bearer`
	return forge.kind === 'gitea' ? value.replace(/^Bearer /, 'token ') : value;
}

async function read(ctx: ProviderContext, forge: Forge, url: string): Promise<unknown> {
	const response = await send(ctx, url, {
		headers: {
			accept: 'application/json',
			authorization: await authorization(ctx, forge, url, 'read')
		}
	});
	await ensureOk(ctx, response);
	return readJson(response);
}

async function write(
	ctx: ProviderContext,
	forge: Forge,
	url: string,
	body: Record<string, unknown>
): Promise<void> {
	const response = await send(
		ctx,
		url,
		{
			method: 'POST',
			headers: {
				accept: 'application/json',
				'content-type': 'application/json',
				authorization: await authorization(ctx, forge, url, 'write')
			},
			body: JSON.stringify(body)
		},
		true
	);
	await ensureOk(ctx, response);
	await response.body?.cancel();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw invalidReply();
	return value;
}

const obj = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const orNull = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' ? value : null;

function toPullRequest(kind: ForgeKind, item: Record<string, unknown>): PullRequest {
	if (kind === 'gitlab')
		return {
			id: String(item.iid ?? item.id ?? ''),
			title: text(item.title),
			branch: text(item.source_branch),
			target: text(item.target_branch),
			sha: orNull(item.sha),
			author: text(obj(item.author).username),
			url: text(item.web_url),
			draft: item.draft === true || item.work_in_progress === true
		};
	if (kind === 'bitbucket')
		return {
			id: String(item.id ?? ''),
			title: text(item.title),
			branch: text(obj(obj(item.source).branch).name),
			target: text(obj(obj(item.destination).branch).name),
			sha: orNull(obj(obj(item.source).commit).hash),
			author: text(obj(item.author).display_name),
			url: text(obj(obj(item.links).html).href),
			// a constant false would mark every bitbucket draft as ready to merge
			draft: item.draft === true
		};
	return {
		id: String(item.number ?? item.id ?? ''),
		title: text(item.title),
		branch: text(obj(item.head).ref),
		target: text(obj(item.base).ref),
		sha: orNull(obj(item.head).sha),
		author: text(obj(item.user).login),
		url: text(item.html_url),
		draft: item.draft === true
	};
}

function statusBody(kind: ForgeKind, status: CommitStatus): Record<string, unknown> {
	const state = STATE[kind][status.state];
	const description = status.description.slice(0, 255);
	const targetUrl = status.targetUrl.slice(0, 255);
	if (kind === 'gitlab')
		return {
			state,
			name: status.context,
			description,
			target_url: targetUrl,
			...(status.branch === undefined ? {} : { ref: status.branch })
		};
	if (kind === 'bitbucket')
		return { key: status.context, state, name: status.context, description, url: targetUrl };
	return { state, description, target_url: targetUrl, context: status.context };
}

function hookBody(kind: ForgeKind, deliverTo: string, secret: string): Record<string, unknown> {
	// gitlab rejects the whole request if `signing_token` is sent
	if (kind === 'gitlab')
		return {
			url: deliverTo,
			token: secret,
			push_events: true,
			merge_requests_events: true,
			enable_ssl_verification: true
		};
	if (kind === 'bitbucket')
		return {
			url: deliverTo,
			description: 'buildsmith',
			active: true,
			events: ['repo:push', 'pullrequest:created', 'pullrequest:updated'],
			secret
		};
	const config = { url: deliverTo, content_type: 'json', secret };
	// gitea's `gitea` type still signs with X-Hub-Signature-256
	if (kind === 'gitea')
		return { type: 'gitea', active: true, events: ['push', 'pull_request'], config };
	return { name: 'web', active: true, events: ['push', 'pull_request'], config };
}
