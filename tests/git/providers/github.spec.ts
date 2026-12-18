import { describe, expect, it } from 'vitest';
import { BuildsmithError } from '../../../src/core/errors';
import {
	createGitHubProvider,
	githubAppJwt,
	githubInstallationToken
} from '../../../src/git/providers/github';
import { decode, harness, json, SECRET, sha } from './harness';

const repo = 'acme/site';
const head = sha('a');
const next = sha('b');
const tree = sha('c');
const blob = sha('d');
const base = `https://api.github.com/repos/${repo}`;

function refReply(id: string) {
	return json({ object: { sha: id, type: 'commit' } });
}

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

describe('GitHub commit provider', () => {
	it('commits adds and deletes through createCommitOnBranch with exact bytes', async () => {
		const bytes = new Uint8Array([0, 255, 128, 10, 13]);
		const { ctx, calls } = harness((call) => {
			if (call.method === 'GET') return refReply(head);
			return json({
				data: { createCommitOnBranch: { commit: { oid: next, tree: { oid: tree } } } }
			});
		});
		const provider = createGitHubProvider({ repo });
		const result = await provider.commit(
			{
				branch: 'main',
				expectedHead: head,
				message: 'update site\n\nsecond line',
				changes: [
					{ kind: 'write', path: 'web/a.bin', content: bytes },
					{ kind: 'delete', path: 'old.txt' }
				]
			},
			ctx
		);
		expect(result).toEqual({ commit: next, tree, commits: [next] });
		expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
			`GET ${base}/git/ref/heads/main`,
			'POST https://api.github.com/graphql'
		]);
		const variables = JSON.parse(calls[1]!.body as string).variables.input;
		expect(variables.expectedHeadOid).toBe(head);
		expect(variables.branch).toEqual({ repositoryNameWithOwner: repo, branchName: 'main' });
		expect(variables.message).toEqual({ headline: 'update site', body: 'second line' });
		expect(variables.fileChanges.deletions).toEqual([{ path: 'old.txt' }]);
		expect(decode(variables.fileChanges.additions[0].contents)).toEqual(bytes);
		expect(variables.fileChanges.additions[0].path).toBe('web/a.bin');
	});

	it('renames through the git-data path and keeps the source blob and mode', async () => {
		const { ctx, calls } = harness((call) => {
			if (call.url.endsWith(`/git/commits/${head}`)) return json({ tree: { sha: tree } });
			if (call.url.includes(`/git/trees/${tree}?recursive=1`))
				return json({
					truncated: false,
					tree: [
						{ path: 'run.sh', mode: '100755', type: 'blob', sha: blob },
						{ path: 'dir', mode: '040000', type: 'tree', sha: sha('f') }
					]
				});
			if (call.url.endsWith('/git/trees')) return json({ sha: sha('e') });
			if (call.url.endsWith('/git/commits')) return json({ sha: next });
			if (call.method === 'PATCH') return json({});
			return refReply(head);
		});
		const result = await createGitHubProvider({ repo }).commit(
			{
				branch: 'main',
				expectedHead: head,
				message: 'rename',
				changes: [{ kind: 'rename', from: 'run.sh', to: 'bin/run.sh' }]
			},
			ctx
		);
		expect(result.commit).toBe(next);
		expect(calls.some((call) => call.url.includes('/contents/'))).toBe(false);
		expect(calls.some((call) => call.url.endsWith('/git/blobs'))).toBe(false);
		const treeCall = calls.find(
			(call) => call.method === 'POST' && call.url.endsWith('/git/trees')
		)!;
		expect(JSON.parse(treeCall.body as string)).toEqual({
			base_tree: tree,
			tree: [
				{ path: 'bin/run.sh', mode: '100755', type: 'blob', sha: blob },
				{ path: 'run.sh', mode: '100644', type: 'blob', sha: null }
			]
		});
	});

	it('refuses a rename when the base tree listing is truncated', async () => {
		const { ctx } = harness((call) => {
			if (call.url.endsWith(`/git/commits/${head}`)) return json({ tree: { sha: tree } });
			if (call.url.includes('recursive=1')) return json({ truncated: true, tree: [] });
			return refReply(head);
		});
		const error = await rejection(
			createGitHubProvider({ repo }).commit(
				{
					branch: 'main',
					expectedHead: head,
					message: 'rename',
					changes: [{ kind: 'rename', from: 'a.txt', to: 'b.txt' }]
				},
				ctx
			)
		);
		expect(error.code).toBe('Unsatisfiable');
	});

	it('refuses before any write when the branch has moved', async () => {
		const { ctx, calls } = harness(() => refReply(next));
		const error = await rejection(
			createGitHubProvider({ repo }).commit(
				{
					branch: 'main',
					expectedHead: head,
					message: 'late',
					changes: [{ kind: 'delete', path: 'x' }]
				},
				ctx
			)
		);
		expect(error.code).toBe('Conflict');
		expect(error.retrySafe).toBe(true);
		expect(calls).toHaveLength(1);
	});

	it('maps the stale-head GraphQL error texts to Conflict', async () => {
		for (const message of [
			'Expected branch to point to another commit',
			'Head branch was modified. Review and try the mutation again.'
		]) {
			const { ctx } = harness((call) =>
				call.method === 'GET' ? refReply(head) : json({ errors: [{ message }] })
			);
			const error = await rejection(
				createGitHubProvider({ repo }).commit(
					{
						branch: 'main',
						expectedHead: head,
						message: 'm',
						changes: [{ kind: 'delete', path: 'x' }]
					},
					ctx
				)
			);
			expect(error.code).toBe('Conflict');
		}
	});

	it('maps auth, rate limit, and missing-branch replies to typed errors', async () => {
		const request = {
			branch: 'main',
			expectedHead: head,
			message: 'm',
			changes: [{ kind: 'delete' as const, path: 'x' }]
		};
		const unauthorized = harness(() => json({}, 401));
		expect(
			(await rejection(createGitHubProvider({ repo }).head('main', unauthorized.ctx))).code
		).toBe('AuthRequired');

		const limited = harness(() =>
			json({}, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000090' })
		);
		const reset = await rejection(createGitHubProvider({ repo }).head('main', limited.ctx));
		expect(reset.code).toBe('NetworkFailure');
		expect(reset.detail).toMatchObject({ status: 403, retryAfterMs: 90_000 });

		const retry = harness(() => json({}, 429, { 'retry-after': '7' }));
		const after = await rejection(createGitHubProvider({ repo }).head('main', retry.ctx));
		expect(after.detail).toMatchObject({ retryAfterMs: 7000 });

		const missing = harness(() => json({}, 404));
		expect(
			(await rejection(createGitHubProvider({ repo }).commit(request, missing.ctx))).code
		).toBe('Unsatisfiable');
	});

	it('reports an unknown outcome when the mutation may have applied', async () => {
		const dropped = harness((call) => {
			if (call.method === 'GET') return refReply(head);
			throw new TypeError('socket closed');
		});
		const network = await rejection(
			createGitHubProvider({ repo }).commit(
				{
					branch: 'main',
					expectedHead: head,
					message: 'm',
					changes: [{ kind: 'delete', path: 'x' }]
				},
				dropped.ctx
			)
		);
		expect(network.code).toBe('NetworkFailure');
		expect(network.detail).toEqual({ outcome: 'unknown' });

		const gateway = harness((call) => (call.method === 'GET' ? refReply(head) : json({}, 502)));
		const bad = await rejection(
			createGitHubProvider({ repo }).commit(
				{
					branch: 'main',
					expectedHead: head,
					message: 'm',
					changes: [{ kind: 'delete', path: 'x' }]
				},
				gateway.ctx
			)
		);
		expect(bad.detail).toEqual({ outcome: 'unknown' });
	});

	it('splits a request into chained commits and reports every id', async () => {
		const ids = [sha('1'), sha('2'), sha('3')];
		let posted = 0;
		const { ctx, calls } = harness((call) => {
			if (call.method === 'GET') return refReply(head);
			const id = ids[posted++]!;
			return json({
				data: { createCommitOnBranch: { commit: { oid: id, tree: { oid: tree } } } }
			});
		});
		const changes = [1, 2, 3, 4, 5].map((n) => ({
			kind: 'write' as const,
			path: `f${n}.txt`,
			content: new Uint8Array([n])
		}));
		const result = await createGitHubProvider({ repo, maxChanges: 2 }).commit(
			{ branch: 'main', expectedHead: head, message: 'bulk', changes },
			ctx
		);
		expect(result.commits).toEqual(ids);
		expect(result.commit).toBe(ids[2]);
		const heads = calls
			.filter((call) => call.method === 'POST')
			.map((call) => JSON.parse(call.body as string).variables.input.expectedHeadOid);
		expect(heads).toEqual([head, ids[0], ids[1]]);
	});

	it('routes a mode change through the REST git-data path with base_tree', async () => {
		const { ctx, calls } = harness((call) => {
			if (call.url.includes('recursive=1'))
				return json({
					truncated: false,
					tree: [{ path: 'run.sh', mode: '100644', type: 'blob', sha: blob }]
				});
			if (call.url.endsWith(`/git/commits/${head}`)) return json({ tree: { sha: tree } });
			if (call.url.endsWith('/git/trees')) return json({ sha: sha('e') });
			if (call.url.endsWith('/git/commits')) return json({ sha: next });
			if (call.method === 'PATCH') return json({});
			return refReply(head);
		});
		const result = await createGitHubProvider({ repo }).commit(
			{
				branch: 'main',
				expectedHead: head,
				message: 'chmod',
				changes: [{ kind: 'chmod', path: 'run.sh', mode: '100755' }]
			},
			ctx
		);
		expect(result).toEqual({ commit: next, tree: sha('e'), commits: [next] });
		const treeCall = calls.find((call) => call.url.endsWith('/git/trees'))!;
		expect(JSON.parse(treeCall.body as string)).toEqual({
			base_tree: tree,
			tree: [{ path: 'run.sh', mode: '100755', type: 'blob', sha: blob }]
		});
		const patch = calls.find((call) => call.method === 'PATCH')!;
		expect(patch.url).toBe(`${base}/git/refs/heads/main`);
		expect(JSON.parse(patch.body as string)).toEqual({ sha: next, force: false });
		expect(calls.some((call) => call.url.includes('/contents/'))).toBe(false);
		expect(calls.some((call) => call.url.endsWith('/git/blobs'))).toBe(false);
	});

	it('passes the author through the REST path and refuses a non-fast-forward ref', async () => {
		const { ctx, calls } = harness((call) => {
			if (call.method === 'GET' && call.url.endsWith(`/git/commits/${head}`))
				return json({ tree: { sha: tree } });
			if (call.url.endsWith('/git/trees')) return json({ sha: sha('e') });
			if (call.url.endsWith('/git/commits')) return json({ sha: next });
			if (call.url.endsWith('/git/blobs')) return json({ sha: blob });
			if (call.method === 'PATCH') return json({ message: 'not a fast forward' }, 422);
			return refReply(head);
		});
		const error = await rejection(
			createGitHubProvider({ repo }).commit(
				{
					branch: 'main',
					expectedHead: head,
					message: 'authored',
					author: { name: 'Dana', email: 'dana@example.test', date: new Date(0) },
					changes: [{ kind: 'write', path: 'a.txt', content: new Uint8Array([1]) }]
				},
				ctx
			)
		);
		expect(error.code).toBe('Conflict');
		const made = calls.find((call) => call.url.endsWith('/git/commits'))!;
		expect(JSON.parse(made.body as string)).toMatchObject({
			parents: [head],
			tree: sha('e'),
			author: { name: 'Dana', email: 'dana@example.test', date: '1970-01-01T00:00:00.000Z' }
		});
	});

	it('refuses unsafe paths and duplicates before any request', async () => {
		const { ctx, calls } = harness(() => refReply(head));
		const provider = createGitHubProvider({ repo });
		for (const path of ['../x', '.git/config', 'A/.GIT/HEAD', '/abs', 'a\\b']) {
			const error = await rejection(
				provider.commit(
					{
						branch: 'main',
						expectedHead: head,
						message: 'm',
						changes: [{ kind: 'delete', path }]
					},
					ctx
				)
			);
			expect(error.code).toBe('PolicyDenied');
		}
		await expect(
			provider.commit(
				{
					branch: 'main',
					expectedHead: head,
					message: 'm',
					changes: [
						{ kind: 'delete', path: 'x' },
						{ kind: 'delete', path: 'x' }
					]
				},
				ctx
			)
		).rejects.toThrow(TypeError);
		expect(calls).toHaveLength(0);
	});

	it('refuses a host the policy does not allow before sending', async () => {
		const { ctx, calls } = harness(() => refReply(head), { allowRemote: () => false });
		const error = await rejection(createGitHubProvider({ repo }).head('main', ctx));
		expect(error.code).toBe('PolicyDenied');
		expect(calls).toHaveLength(0);
	});

	it('keeps the credential out of every error', async () => {
		const { ctx } = harness(() => json({ message: 'Bad credentials' }, 401));
		const error = await rejection(createGitHubProvider({ repo }).head('main', ctx));
		expect(error.message).not.toContain(SECRET);
		expect(JSON.stringify(error.toJSON())).not.toContain(SECRET);
	});

	it('validates the repository path and the split ceilings', () => {
		expect(() => createGitHubProvider({ repo: 'just-one' })).toThrow(TypeError);
		expect(() => createGitHubProvider({ repo: 'a/..' })).toThrow(TypeError);
		expect(() => createGitHubProvider({ repo, maxChanges: 0 })).toThrow(TypeError);
	});
});

describe('GitHub App helpers', () => {
	async function pkcs8Pem(): Promise<{ pem: string; key: CryptoKeyPair }> {
		const key = (await crypto.subtle.generateKey(
			{
				name: 'RSASSA-PKCS1-v1_5',
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: 'SHA-256'
			},
			true,
			['sign', 'verify']
		)) as CryptoKeyPair;
		const der = new Uint8Array(
			(await crypto.subtle.exportKey('pkcs8', key.privateKey)) as ArrayBuffer
		);
		const body = btoa(String.fromCharCode(...der))
			.match(/.{1,64}/g)!
			.join('\n');
		return { pem: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`, key };
	}

	it('signs an RS256 app JWT that verifies and carries the App ID and window', async () => {
		const { pem, key } = await pkcs8Pem();
		const jwt = await githubAppJwt({ appId: '123', privateKey: pem, nowMs: 1_700_000_000_000 });
		const [header, payload, signature] = jwt.split('.');
		expect(JSON.parse(atob(header!.replace(/-/g, '+').replace(/_/g, '/')))).toEqual({
			alg: 'RS256',
			typ: 'JWT'
		});
		const claims = JSON.parse(atob(payload!.replace(/-/g, '+').replace(/_/g, '/')));
		expect(claims).toEqual({
			iat: 1_700_000_000 - 60,
			exp: 1_700_000_000 - 60 + 600,
			iss: '123'
		});
		const sig = Uint8Array.from(atob(signature!.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
			c.charCodeAt(0)
		);
		const valid = await crypto.subtle.verify(
			'RSASSA-PKCS1-v1_5',
			key.publicKey,
			sig,
			new TextEncoder().encode(`${header}.${payload}`)
		);
		expect(valid).toBe(true);
	});

	it('refuses a PKCS#1 key', async () => {
		await expect(
			githubAppJwt({
				appId: '1',
				privateKey: '-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----',
				nowMs: 0
			})
		).rejects.toThrow(TypeError);
	});

	it('exchanges an App JWT for an installation token without storing it', async () => {
		const { ctx, calls } = harness(() =>
			json({ token: 'ghs_installation', expires_at: '2026-12-17T01:00:00Z' }, 201)
		);
		const result = await githubInstallationToken(ctx, {
			jwt: 'jwt-value',
			installationId: '77'
		});
		expect(result).toEqual({ token: 'ghs_installation', expiresAt: '2026-12-17T01:00:00Z' });
		expect(calls[0]!.url).toBe('https://api.github.com/app/installations/77/access_tokens');
		expect(calls[0]!.headers.get('authorization')).toBe('Bearer jwt-value');
	});
});
