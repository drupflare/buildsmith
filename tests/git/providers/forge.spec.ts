import { describe, expect, it } from 'vitest';
import { BuildsmithError } from '../../../src/core/errors';
import { cloneUrl, createForge, type Forge } from '../../../src/git/providers/forge';
import { harness, json, SECRET, sha } from './harness';

const head = sha('a');

async function rejection(promise: Promise<unknown>): Promise<BuildsmithError> {
	const error = await promise.then(
		() => {
			throw new Error('expected a rejection');
		},
		(caught: unknown) => caught
	);
	expect(error).toBeInstanceOf(BuildsmithError);
	return error as BuildsmithError;
}

describe('cloneUrl', () => {
	it('builds the Git origin of each forge from its host and path', () => {
		expect(cloneUrl({ kind: 'github', repo: 'acme/site' })).toBe(
			'https://github.com/acme/site.git'
		);
		expect(cloneUrl({ kind: 'gitlab', repo: 'group/sub/project' })).toBe(
			'https://gitlab.com/group/sub/project.git'
		);
		expect(cloneUrl({ kind: 'bitbucket', repo: 'workspace/slug' })).toBe(
			'https://bitbucket.org/workspace/slug.git'
		);
		expect(
			cloneUrl({ kind: 'gitea', repo: 'owner/repo', host: 'https://forge.example.org' })
		).toBe('https://forge.example.org/owner/repo.git');
	});

	it('drops the /api/v3 path of a GitHub Enterprise API host', () => {
		expect(
			cloneUrl({ kind: 'github', repo: 'acme/site', host: 'https://ghe.example.org/api/v3' })
		).toBe('https://ghe.example.org/acme/site.git');
	});

	it('prefers an explicit clone URL', () => {
		expect(
			cloneUrl({ kind: 'gitlab', repo: 'g/p', clone: 'https://mirror.example.org/g/p.git' })
		).toBe('https://mirror.example.org/g/p.git');
	});

	it('refuses a Gitea forge with no host, since Gitea has no public default', () => {
		expect(() => cloneUrl({ kind: 'gitea', repo: 'owner/repo' })).toThrow(TypeError);
	});
});

describe('createForge validation', () => {
	it('refuses a path that does not fit the forge', () => {
		expect(() => createForge({ kind: 'github', repo: 'acme/site/extra' })).toThrow(TypeError);
		expect(() => createForge({ kind: 'bitbucket', repo: 'workspace' })).toThrow(TypeError);
		expect(() => createForge({ kind: 'gitlab', repo: 'group/../project' })).toThrow(TypeError);
	});

	it('refuses a host that is not an https origin', () => {
		expect(() =>
			createForge({ kind: 'gitea', repo: 'owner/repo', host: 'http://forge.example.org' })
		).toThrow(TypeError);
		expect(() =>
			createForge({ kind: 'gitlab', repo: 'g/p', host: 'https://user@git.example.org' })
		).toThrow(TypeError);
		expect(() =>
			createForge({ kind: 'gitlab', repo: 'g/p', host: 'https://git.example.org/sub' })
		).toThrow(TypeError);
	});

	it('refuses a webhook without a secret or over plain http', async () => {
		const { ctx } = harness(() => json({}));
		const client = createForge({ kind: 'github', repo: 'acme/site' });
		await expect(client.createHook('https://example.org/hook', '', ctx)).rejects.toThrow(
			TypeError
		);
		await expect(client.createHook('http://example.org/hook', SECRET, ctx)).rejects.toThrow(
			TypeError
		);
	});
});

describe('authorization shape', () => {
	it('sends a bearer token to GitHub and GitLab', async () => {
		for (const kind of ['github', 'gitlab'] as const) {
			const repo = kind === 'github' ? 'acme/site' : 'g/p';
			const { ctx, calls } = harness(() => json({ default_branch: 'main' }));
			await createForge({ kind, repo }).defaultBranch(ctx);
			expect(calls[0]?.headers.get('authorization')).toBe(`Bearer ${SECRET}`);
		}
	});

	it('sends Gitea its own token scheme', async () => {
		const { ctx, calls } = harness(() => json({ default_branch: 'main' }));
		await createForge({
			kind: 'gitea',
			repo: 'owner/repo',
			host: 'https://forge.example.org'
		}).defaultBranch(ctx);
		expect(calls[0]?.headers.get('authorization')).toBe(`token ${SECRET}`);
	});

	it('sends Bitbucket the lease as Basic email and token', async () => {
		const { ctx, calls } = harness(() => json({ mainbranch: { name: 'main' } }), {
			lease: { scheme: 'basic', value: 'me@example.org:tok' }
		});
		await createForge({ kind: 'bitbucket', repo: 'workspace/slug' }).defaultBranch(ctx);
		expect(calls[0]?.headers.get('authorization')).toBe(`Basic ${btoa('me@example.org:tok')}`);
	});

	it('refuses before any request when no credential is leased', async () => {
		const { ctx, calls } = harness(() => json({}), { lease: null });
		const error = await rejection(
			createForge({ kind: 'github', repo: 'acme/site' }).defaultBranch(ctx)
		);
		expect(error.code).toBe('AuthRequired');
		expect(calls).toHaveLength(0);
	});
});

describe('defaultBranch', () => {
	it('reads default_branch from GitHub, Gitea and GitLab', async () => {
		const cases: [Forge, string][] = [
			[{ kind: 'github', repo: 'acme/site' }, 'https://api.github.com/repos/acme/site'],
			[
				{ kind: 'gitea', repo: 'owner/repo', host: 'https://forge.example.org' },
				'https://forge.example.org/api/v1/repos/owner/repo'
			],
			[
				{ kind: 'gitlab', repo: 'group/sub/project' },
				'https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject'
			]
		];
		for (const [forge, url] of cases) {
			const { ctx, calls } = harness(() => json({ default_branch: 'trunk' }));
			expect(await createForge(forge).defaultBranch(ctx)).toBe('trunk');
			expect(calls[0]?.url).toBe(url);
		}
	});

	it('reads mainbranch.name from Bitbucket and returns undefined when it is absent', async () => {
		const { ctx } = harness(() => json({ mainbranch: { name: 'develop' } }), {
			lease: { scheme: 'basic', value: 'me@example.org:tok' }
		});
		expect(
			await createForge({ kind: 'bitbucket', repo: 'workspace/slug' }).defaultBranch(ctx)
		).toBe('develop');
		const empty = harness(() => json({}), { lease: { scheme: 'basic', value: 'me:tok' } });
		expect(
			await createForge({ kind: 'bitbucket', repo: 'workspace/slug' }).defaultBranch(
				empty.ctx
			)
		).toBeUndefined();
	});

	it('refuses a reply that is not an object', async () => {
		const { ctx } = harness(() => json(['not', 'an', 'object']));
		const error = await rejection(
			createForge({ kind: 'github', repo: 'acme/site' }).defaultBranch(ctx)
		);
		expect(error.code).toBe('NetworkFailure');
	});

	it('maps a rate limit to NetworkFailure with the wait the provider names', async () => {
		const { ctx } = harness(() => json({ message: 'slow down' }, 429, { 'retry-after': '30' }));
		const error = await rejection(
			createForge({ kind: 'github', repo: 'acme/site' }).defaultBranch(ctx)
		);
		expect(error.code).toBe('NetworkFailure');
		expect(error.detail).toMatchObject({ status: 429, retryAfterMs: 30_000 });
	});
});

describe('pullRequests', () => {
	it('normalises a GitHub pull request list', async () => {
		const { ctx, calls } = harness(() =>
			json([
				{
					number: 7,
					title: 'Fix footer',
					head: { ref: 'feat/footer', sha: head },
					base: { ref: 'main' },
					user: { login: 'dev' },
					html_url: 'https://github.com/acme/site/pull/7',
					draft: true
				}
			])
		);
		const prs = await createForge({ kind: 'github', repo: 'acme/site' }).pullRequests(ctx);
		expect(calls[0]?.url).toBe(
			'https://api.github.com/repos/acme/site/pulls?state=open&per_page=50'
		);
		expect(prs).toEqual([
			{
				id: '7',
				title: 'Fix footer',
				branch: 'feat/footer',
				target: 'main',
				sha: head,
				author: 'dev',
				url: 'https://github.com/acme/site/pull/7',
				draft: true
			}
		]);
	});

	it('normalises a GitLab merge request, counting work_in_progress as a draft', async () => {
		const { ctx } = harness(() =>
			json([
				{
					iid: 3,
					title: 'WIP',
					source_branch: 'wip',
					target_branch: 'main',
					sha: head,
					author: { username: 'dev' },
					web_url: 'https://gitlab.com/g/p/-/merge_requests/3',
					work_in_progress: true
				}
			])
		);
		const [mr] = await createForge({ kind: 'gitlab', repo: 'g/p' }).pullRequests(ctx);
		expect(mr).toMatchObject({
			id: '3',
			branch: 'wip',
			target: 'main',
			author: 'dev',
			draft: true
		});
	});

	it('normalises a Bitbucket pull request from its values page', async () => {
		const { ctx } = harness(
			() =>
				json({
					values: [
						{
							id: 11,
							title: 'Bump',
							source: { branch: { name: 'bump' }, commit: { hash: head } },
							destination: { branch: { name: 'main' } },
							author: { display_name: 'Dev' },
							links: { html: { href: 'https://bitbucket.org/w/s/pull-requests/11' } },
							draft: false
						}
					]
				}),
			{ lease: { scheme: 'basic', value: 'me:tok' } }
		);
		const [pr] = await createForge({ kind: 'bitbucket', repo: 'w/s' }).pullRequests(ctx);
		expect(pr).toEqual({
			id: '11',
			title: 'Bump',
			branch: 'bump',
			target: 'main',
			sha: head,
			author: 'Dev',
			url: 'https://bitbucket.org/w/s/pull-requests/11',
			draft: false
		});
	});

	it('refuses a list that is not an array', async () => {
		const { ctx } = harness(() => json({ message: 'not a list' }));
		const error = await rejection(
			createForge({ kind: 'gitea', repo: 'o/r', host: 'https://f.example.org' }).pullRequests(
				ctx
			)
		);
		expect(error.code).toBe('NetworkFailure');
	});
});

describe('reportStatus', () => {
	it('writes a GitHub status with the context and target URL', async () => {
		const { ctx, calls } = harness(() => json({}, 201));
		await createForge({ kind: 'github', repo: 'acme/site' }).reportStatus(
			head,
			{
				state: 'running',
				description: 'building',
				targetUrl: 'https://ex.org/run/1',
				context: 'buildsmith'
			},
			ctx
		);
		expect(calls[0]).toMatchObject({
			url: `https://api.github.com/repos/acme/site/statuses/${head}`,
			method: 'POST'
		});
		expect(JSON.parse(String(calls[0]?.body))).toEqual({
			state: 'pending',
			description: 'building',
			target_url: 'https://ex.org/run/1',
			context: 'buildsmith'
		});
	});

	it('uses each forge vocabulary for the same state', async () => {
		const status = { state: 'failed' as const, description: 'x', targetUrl: 'u', context: 'c' };

		const gitea = harness(() => json({}, 201));
		await createForge({
			kind: 'gitea',
			repo: 'o/r',
			host: 'https://f.example.org'
		}).reportStatus(head, status, gitea.ctx);
		expect(JSON.parse(String(gitea.calls[0]?.body)).state).toBe('failure');

		const gitlab = harness(() => json({}, 201));
		await createForge({ kind: 'gitlab', repo: 'g/p' }).reportStatus(
			head,
			{ ...status, branch: 'main' },
			gitlab.ctx
		);
		expect(gitlab.calls[0]?.url).toBe(
			`https://gitlab.com/api/v4/projects/g%2Fp/statuses/${head}`
		);
		expect(JSON.parse(String(gitlab.calls[0]?.body))).toMatchObject({
			state: 'failed',
			name: 'c',
			ref: 'main'
		});

		const bitbucket = harness(() => json({}, 201), {
			lease: { scheme: 'basic', value: 'me:tok' }
		});
		await createForge({ kind: 'bitbucket', repo: 'w/s' }).reportStatus(
			head,
			status,
			bitbucket.ctx
		);
		expect(bitbucket.calls[0]?.url).toBe(
			`https://api.bitbucket.org/2.0/repositories/w/s/commit/${head}/statuses/build`
		);
		expect(JSON.parse(String(bitbucket.calls[0]?.body))).toMatchObject({
			key: 'c',
			state: 'FAILED',
			url: 'u'
		});
	});

	it('clips a description and a target URL at 255 characters', async () => {
		const { ctx, calls } = harness(() => json({}, 201));
		await createForge({ kind: 'github', repo: 'acme/site' }).reportStatus(
			head,
			{
				state: 'success',
				description: 'd'.repeat(300),
				targetUrl: 'u'.repeat(300),
				context: 'c'
			},
			ctx
		);
		const body = JSON.parse(String(calls[0]?.body));
		expect(body.description).toHaveLength(255);
		expect(body.target_url).toHaveLength(255);
	});

	it('reports an unknown outcome when a write fails at the provider', async () => {
		const { ctx } = harness(() => json({ message: 'boom' }, 503));
		const error = await rejection(
			createForge({ kind: 'github', repo: 'acme/site' }).reportStatus(
				head,
				{ state: 'success', description: 'ok', targetUrl: 'u', context: 'c' },
				ctx
			)
		);
		expect(error.code).toBe('NetworkFailure');
		expect(error.detail).toEqual({ outcome: 'unknown' });
	});

	it('refuses a commit ID that is not 40 hex digits', async () => {
		const { ctx, calls } = harness(() => json({}, 201));
		await expect(
			createForge({ kind: 'github', repo: 'acme/site' }).reportStatus(
				'main',
				{ state: 'success', description: 'ok', targetUrl: 'u', context: 'c' },
				ctx
			)
		).rejects.toThrow(TypeError);
		expect(calls).toHaveLength(0);
	});
});

describe('createHook', () => {
	const deliverTo = 'https://example.org/webhook';

	it('registers a GitHub web hook for push and pull_request', async () => {
		const { ctx, calls } = harness(() => json({ id: 1 }, 201));
		await createForge({ kind: 'github', repo: 'acme/site' }).createHook(deliverTo, SECRET, ctx);
		expect(calls[0]?.url).toBe('https://api.github.com/repos/acme/site/hooks');
		expect(JSON.parse(String(calls[0]?.body))).toEqual({
			name: 'web',
			active: true,
			events: ['push', 'pull_request'],
			config: { url: deliverTo, content_type: 'json', secret: SECRET }
		});
	});

	it('registers a Gitea hook with the gitea type, which still signs as GitHub does', async () => {
		const { ctx, calls } = harness(() => json({}, 201));
		await createForge({ kind: 'gitea', repo: 'o/r', host: 'https://f.example.org' }).createHook(
			deliverTo,
			SECRET,
			ctx
		);
		expect(JSON.parse(String(calls[0]?.body))).toMatchObject({
			type: 'gitea',
			config: { secret: SECRET }
		});
	});

	it('registers a GitLab hook with token and without signing_token', async () => {
		const { ctx, calls } = harness(() => json({}, 201));
		await createForge({ kind: 'gitlab', repo: 'g/p' }).createHook(deliverTo, SECRET, ctx);
		const body = JSON.parse(String(calls[0]?.body));
		expect(calls[0]?.url).toBe('https://gitlab.com/api/v4/projects/g%2Fp/hooks');
		expect(body).toMatchObject({
			url: deliverTo,
			token: SECRET,
			push_events: true,
			merge_requests_events: true
		});
		expect(body).not.toHaveProperty('signing_token');
	});

	it('registers a Bitbucket hook for push and pull request events', async () => {
		const { ctx, calls } = harness(() => json({}, 201), {
			lease: { scheme: 'basic', value: 'me:tok' }
		});
		await createForge({ kind: 'bitbucket', repo: 'w/s' }).createHook(deliverTo, SECRET, ctx);
		expect(JSON.parse(String(calls[0]?.body))).toMatchObject({
			url: deliverTo,
			secret: SECRET,
			events: ['repo:push', 'pullrequest:created', 'pullrequest:updated']
		});
	});

	it('surfaces a rejected hook as Unsatisfiable', async () => {
		const { ctx } = harness(() => json({ message: 'bad' }, 422));
		const error = await rejection(
			createForge({ kind: 'github', repo: 'acme/site' }).createHook(deliverTo, SECRET, ctx)
		);
		expect(error.code).toBe('Unsatisfiable');
	});

	it('leaves the secret out of every error message', async () => {
		const { ctx } = harness(() => json({ message: SECRET }, 401));
		const error = await rejection(
			createForge({ kind: 'github', repo: 'acme/site' }).createHook(deliverTo, SECRET, ctx)
		);
		expect(error.message).not.toContain(SECRET);
	});
});
