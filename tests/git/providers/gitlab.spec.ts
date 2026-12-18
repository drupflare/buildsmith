import { describe, expect, it } from 'vitest';
import { BuildsmithError } from '../../../src/core/errors';
import { createGitLabProvider } from '../../../src/git/providers/gitlab';
import { decode, harness, json, SECRET, sha } from './harness';

const repo = 'group/project';
const head = sha('a');
const next = sha('b');
const base = 'https://gitlab.com/api/v4/projects/group%2Fproject/repository';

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

/** Answers HEAD for files (200 for `exists.txt`, 404 otherwise), the branch read and the commit POST. */
function answer(parents: string[] = [head], id = next) {
	return (call: { url: string; method: string }) => {
		if (call.method === 'HEAD')
			return new Response(null, { status: call.url.includes('exists.txt') ? 200 : 404 });
		if (call.method === 'GET') return json({ id: head });
		return json({ id, parent_ids: parents }, 201);
	};
}

describe('GitLab commit provider', () => {
	it('sends create, update, delete, move, and chmod actions with start_sha and force false', async () => {
		const { ctx, calls } = harness(answer());
		const result = await createGitLabProvider({ repo }).commit(
			{
				branch: 'main',
				expectedHead: head,
				message: 'mixed',
				changes: [
					{
						kind: 'write',
						path: 'a.txt',
						content: new Uint8Array([0, 255]),
						mode: '100755'
					},
					{ kind: 'write', path: 'exists.txt', content: new TextEncoder().encode('new') },
					{ kind: 'delete', path: 'gone.txt' },
					{ kind: 'rename', from: 'old.txt', to: 'new.txt' },
					{ kind: 'chmod', path: 'run.sh', mode: '100644' }
				]
			},
			ctx
		);
		expect(result).toEqual({ commit: next, commits: [next] });
		const post = calls.find((call) => call.method === 'POST')!;
		expect(post.url).toBe(`${base}/commits`);
		const body = JSON.parse(post.body as string);
		expect(body).toMatchObject({
			branch: 'main',
			start_sha: head,
			force: false,
			commit_message: 'mixed'
		});
		expect(body.actions).toEqual([
			{
				action: 'create',
				file_path: 'a.txt',
				content: btoa('\u0000\u00ff'),
				encoding: 'base64',
				execute_filemode: true
			},
			{
				action: 'update',
				file_path: 'exists.txt',
				content: btoa('new'),
				encoding: 'base64'
			},
			{ action: 'delete', file_path: 'gone.txt' },
			{ action: 'move', file_path: 'new.txt', previous_path: 'old.txt' },
			{ action: 'chmod', file_path: 'run.sh', execute_filemode: false }
		]);
		expect(decode(body.actions[0].content)).toEqual(new Uint8Array([0, 255]));
		const probe = calls.find((call) => call.method === 'HEAD' && call.url.includes('a.txt'))!;
		expect(probe.url).toBe(`${base}/files/a.txt?ref=${head}`);
	});

	it('refuses before any write when the branch has moved', async () => {
		const { ctx, calls } = harness(() => json({ id: next }));
		const error = await rejection(
			createGitLabProvider({ repo }).commit(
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
		expect(calls.map((call) => call.method)).toEqual(['GET']);
	});

	it('splits into chained commits and reports each id', async () => {
		const ids = [sha('1'), sha('2')];
		let posted = 0;
		const { ctx, calls } = harness((call) => {
			if (call.method === 'HEAD') return new Response(null, { status: 404 });
			if (call.method === 'GET') return json({ id: head });
			return json({ id: ids[posted]!, parent_ids: [posted++ === 0 ? head : ids[0]!] }, 201);
		});
		const changes = [1, 2, 3].map((n) => ({
			kind: 'write' as const,
			path: `f${n}.txt`,
			content: new Uint8Array([n])
		}));
		const result = await createGitLabProvider({ repo, maxChanges: 2 }).commit(
			{ branch: 'main', expectedHead: head, message: 'bulk', changes },
			ctx
		);
		expect(result.commits).toEqual(ids);
		const posts = calls.filter((call) => call.method === 'POST');
		expect(JSON.parse(posts[1]!.body as string).start_sha).toBe(ids[0]);
	});

	it('flags a commit that landed on a different parent as applied and not retry-safe', async () => {
		const { ctx } = harness(answer([sha('9')]));
		const error = await rejection(
			createGitLabProvider({ repo }).commit(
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
		expect(error.retrySafe).toBe(false);
		expect(error.detail).toEqual({ commit: next });
	});

	it('marks a dropped commit POST as unknown', async () => {
		const { ctx } = harness((call) => {
			if (call.method === 'GET') return json({ id: head });
			if (call.method === 'POST') throw new TypeError('reset');
			return new Response(null, { status: 404 });
		});
		const error = await rejection(
			createGitLabProvider({ repo }).commit(
				{
					branch: 'main',
					expectedHead: head,
					message: 'm',
					changes: [{ kind: 'delete', path: 'x' }]
				},
				ctx
			)
		);
		expect(error.code).toBe('NetworkFailure');
		expect(error.detail).toEqual({ outcome: 'unknown' });
	});

	it('maps a rate limit with Retry-After and an auth refusal to typed errors', async () => {
		const limited = harness(() => json({}, 429, { 'retry-after': '3' }));
		const error = await rejection(createGitLabProvider({ repo }).head('main', limited.ctx));
		expect(error.detail).toMatchObject({ retryAfterMs: 3000 });

		const denied = harness(() => json({}, 401));
		expect(
			(await rejection(createGitLabProvider({ repo }).head('main', denied.ctx))).code
		).toBe('AuthRequired');
	});

	it('refuses unsafe paths before any request', async () => {
		const { ctx, calls } = harness(() => json({ id: head }));
		const error = await rejection(
			createGitLabProvider({ repo }).commit(
				{
					branch: 'main',
					expectedHead: head,
					message: 'm',
					changes: [{ kind: 'delete', path: '../up' }]
				},
				ctx
			)
		);
		expect(error.code).toBe('PolicyDenied');
		expect(calls).toHaveLength(0);
	});

	it('keeps the credential out of errors', async () => {
		const { ctx } = harness(() => json({}, 401));
		const error = await rejection(createGitLabProvider({ repo }).head('main', ctx));
		expect(JSON.stringify(error.toJSON())).not.toContain(SECRET);
	});

	it('requires an https origin and a nested project path', () => {
		expect(() => createGitLabProvider({ repo, origin: 'http://git.example.test' })).toThrow(
			TypeError
		);
		expect(() => createGitLabProvider({ repo: 'single' })).toThrow(TypeError);
	});
});
