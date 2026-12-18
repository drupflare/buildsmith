/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError, type ErrorCode } from '../../src/core/errors';
import {
	createGitBlob,
	createGitCommit,
	createGitTree,
	type GitObject
} from '../../src/git/objects';
import { encodePacket, flush, joinPackets } from '../../src/git/pktline';
import { pushCommit, queryRemoteHead, type RemoteOptions } from '../../src/git/receive';
import { makeRepo, type TestRepo } from '../utils/git';
import {
	startReceiveServer,
	type ReceiveServer,
	type ReceiveServerOptions
} from '../utils/receive-server';

const remote = 'https://git.example.test/owner/repo.git';
const identity = {
	name: 'test',
	email: 'test@example.test',
	timestamp: 1_700_000_000,
	timezone: '+0000'
};

function bareGit(bare: string, ...args: string[]) {
	return spawnSync('git', args, {
		cwd: bare,
		encoding: 'utf8',
		env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
	});
}

async function refusal(promise: Promise<unknown>, code: ErrorCode): Promise<unknown> {
	const error = await promise.then(
		() => undefined,
		(e: unknown) => e
	);
	expect(isBuildsmithError(error, code)).toBe(true);
	return error;
}

describe('pushCommit and queryRemoteHead', () => {
	let repo: TestRepo;
	let scratch: string;
	let count = 0;

	beforeAll(() => {
		repo = makeRepo();
		scratch = mkdtempSync(join(tmpdir(), 'buildsmith-receive-'));
	});

	afterAll(() => {
		repo.cleanup();
		rmSync(scratch, { recursive: true, force: true });
	});

	/** A fresh bare clone with the server in front of it, and the host that routes to it. */
	async function setup(options: ReceiveServerOptions = {}, hook?: string) {
		const bare = join(scratch, `repo-${count++}.git`);
		bareGit(scratch, 'clone', '-q', '--bare', repo.dir, bare);
		if (hook !== undefined) {
			const path = join(bare, 'hooks', 'pre-receive');
			writeFileSync(path, `#!/bin/sh\n${hook}\n`);
			chmodSync(path, 0o755);
		}
		const server: ReceiveServer = await startReceiveServer(bare, options);
		const requests: string[] = [];
		const host = {
			fetch: ((input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				requests.push(url);
				return globalThis.fetch(url.replace('https://git.example.test', server.url), init);
			}) as typeof fetch,
			credentials: { lease: async () => null }
		};
		const remoteOptions = (): RemoteOptions => ({
			host,
			meter: new BudgetMeter(defaultBudget('latency'))
		});
		return { bare, server, requests, options: remoteOptions };
	}

	/** One blob, a tree holding it, and a commit on `parent`. */
	async function change(parent: string, text = 'pushed\n') {
		const blob = await createGitBlob(text);
		const tree = await createGitTree([{ name: 'new.txt', mode: '100644', id: blob.id }]);
		const commit = await createGitCommit(tree.id, parent, identity, identity, 'add new.txt\n');
		return { commit, objects: [blob, tree] as GitObject[] };
	}

	it('pushes one commit and the bare repository holds it', async () => {
		const env = await setup();
		const { commit, objects } = await change(repo.head);
		const result = await pushCommit({
			...env.options(),
			remote,
			branch: 'main',
			expectedHead: repo.head,
			commit,
			objects
		});
		await env.server.close();

		expect(result.commit).toBe(commit.id);
		expect(bareGit(env.bare, 'log', '-1', '--format=%s', 'main').stdout.trim()).toBe(
			'add new.txt'
		);
		expect(bareGit(env.bare, 'fsck', '--full').status).toBe(0);
	});

	it('throws Conflict before sending a pack when the branch is not at expectedHead', async () => {
		const env = await setup();
		const { commit, objects } = await change(repo.first);
		const error = await refusal(
			pushCommit({
				...env.options(),
				remote,
				branch: 'main',
				expectedHead: repo.first,
				commit,
				objects
			}),
			'Conflict'
		);
		await env.server.close();
		expect((error as { retrySafe: boolean }).retrySafe).toBe(true);
		expect(env.server.posts).toBe(0);
	});

	it('throws Conflict when the branch moves between discovery and the update', async () => {
		let bare = '';
		const env = await setup({
			beforePost: () => bareGit(bare, 'update-ref', 'refs/heads/main', repo.first)
		});
		bare = env.bare;
		const { commit, objects } = await change(repo.head);
		await refusal(
			pushCommit({
				...env.options(),
				remote,
				branch: 'main',
				expectedHead: repo.head,
				commit,
				objects
			}),
			'Conflict'
		);
		await env.server.close();
		expect(env.server.posts).toBe(1);
	});

	it('throws PolicyDenied with the server text when a hook declines the push', async () => {
		const env = await setup({}, 'echo "policy says no" >&2\nexit 1');
		const { commit, objects } = await change(repo.head);
		const error = await refusal(
			pushCommit({
				...env.options(),
				remote,
				branch: 'main',
				expectedHead: repo.head,
				commit,
				objects
			}),
			'PolicyDenied'
		);
		await env.server.close();
		expect(String((error as { detail?: { server?: unknown } }).detail?.server)).toContain(
			'hook declined'
		);
		expect(bareGit(env.bare, 'rev-parse', 'main').stdout.trim()).toBe(repo.head);
	});

	it('surfaces hook progress from sideband channel 2 without breaking the parse', async () => {
		const env = await setup({}, 'echo "checking policy" >&2\nexit 0');
		const { commit, objects } = await change(repo.head);
		const result = await pushCommit({
			...env.options(),
			remote,
			branch: 'main',
			expectedHead: repo.head,
			commit,
			objects
		});
		await env.server.close();
		expect(result.progress.some((line) => line.includes('checking policy'))).toBe(true);
		expect(result.commit).toBe(commit.id);
	});

	it('reports an unknown outcome when the connection drops after the server applied the push', async () => {
		const env = await setup({ dropAfterProcessing: true });
		const { commit, objects } = await change(repo.head);
		const error = await refusal(
			pushCommit({
				...env.options(),
				remote,
				branch: 'main',
				expectedHead: repo.head,
				commit,
				objects
			}),
			'NetworkFailure'
		);
		expect((error as { detail?: { outcome?: unknown } }).detail?.outcome).toBe('unknown');
		expect((error as { retrySafe: boolean }).retrySafe).toBe(false);
		expect(await queryRemoteHead(remote, 'main', env.options())).toBe(commit.id);
		await env.server.close();
	});

	it('refuses http, credentials in the URL and private hosts before any request', async () => {
		const env = await setup();
		for (const url of [
			'http://git.example.test/owner/repo.git',
			'https://user:pw@git.example.test/owner/repo.git',
			'https://10.0.0.5/owner/repo.git',
			'https://localhost/owner/repo.git'
		]) {
			const { commit, objects } = await change(repo.head);
			await refusal(
				pushCommit({
					...env.options(),
					remote: url,
					branch: 'main',
					expectedHead: repo.head,
					commit,
					objects
				}),
				'PolicyDenied'
			);
		}
		await env.server.close();
		expect(env.requests).toEqual([]);
	});

	it('maps a 401 from discovery to AuthRequired', async () => {
		const host = {
			fetch: (async () => new Response('', { status: 401 })) as unknown as typeof fetch,
			credentials: { lease: async () => null }
		};
		const { commit, objects } = await change(repo.head);
		await refusal(
			pushCommit({
				host,
				meter: new BudgetMeter(defaultBudget('latency')),
				remote,
				branch: 'main',
				expectedHead: repo.head,
				commit,
				objects
			}),
			'AuthRequired'
		);
	});

	it('refuses a commit whose parent is not expectedHead, and one whose ID does not match its bytes', async () => {
		const env = await setup();
		const { commit, objects } = await change(repo.first);
		await expect(
			pushCommit({
				...env.options(),
				remote,
				branch: 'main',
				expectedHead: repo.head,
				commit,
				objects
			})
		).rejects.toThrow(TypeError);
		const good = await change(repo.head);
		await expect(
			pushCommit({
				...env.options(),
				remote,
				branch: 'main',
				expectedHead: repo.head,
				commit: { ...good.commit, id: repo.first },
				objects: good.objects
			})
		).rejects.toThrow(TypeError);
		await env.server.close();
		expect(env.server.posts).toBe(0);
	});

	it('returns undefined from queryRemoteHead for a branch that does not exist', async () => {
		const env = await setup();
		expect(await queryRemoteHead(remote, 'no-such-branch', env.options())).toBeUndefined();
		await env.server.close();
	});

	it('refuses a branch name with a double dot or a trailing slash', async () => {
		const env = await setup();
		const { commit, objects } = await change(repo.head);
		for (const branch of ['a..b', 'main/', 'x.lock']) {
			await expect(
				pushCommit({
					...env.options(),
					remote,
					branch,
					expectedHead: repo.head,
					commit,
					objects
				})
			).rejects.toThrow(TypeError);
		}
		await env.server.close();
		expect(bareGit(env.bare, 'rev-parse', 'main').stdout.trim()).toBe(repo.head);
	});

	/** A remote that serves discovery from the real server and answers each POST with `lines`. */
	function reportingFetch(server: ReceiveServer, lines: string[]): typeof fetch {
		return ((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input).replace('https://git.example.test', server.url);
			if (init?.method !== 'POST') return globalThis.fetch(url, init);
			const inner = joinPackets([...lines.map((line) => encodePacket(`${line}\n`)), flush]);
			const outer = joinPackets([encodePacket(Uint8Array.from([1, ...inner])), flush]);
			return Promise.resolve(new Response(outer));
		}) as typeof fetch;
	}

	it.each([
		['stale info', 'Conflict', true],
		['failed to update ref', 'Conflict', true],
		['cannot lock ref', 'Conflict', true],
		['fetch first', 'Conflict', true],
		['non-fast-forward', 'Conflict', true],
		['reference already exists', 'Conflict', true],
		['denying non-fast-forward', 'Conflict', true],
		['pre-receive hook declined', 'PolicyDenied', false],
		['deny updating a protected branch', 'PolicyDenied', false],
		['permission denied', 'PolicyDenied', false],
		['something the server did not explain', 'Conflict', true]
	] as const)('classifies the ng reason "%s" as %s', async (reason, code, retrySafe) => {
		const env = await setup();
		const { commit, objects } = await change(repo.head);
		const host = {
			fetch: reportingFetch(env.server, ['unpack ok', `ng refs/heads/main ${reason}`]),
			credentials: { lease: async () => null }
		};
		const error = await refusal(
			pushCommit({
				host,
				meter: new BudgetMeter(defaultBudget('latency')),
				remote,
				branch: 'main',
				expectedHead: repo.head,
				commit,
				objects
			}),
			code
		);
		await env.server.close();
		expect((error as { retrySafe: boolean }).retrySafe).toBe(retrySafe);
	});

	it('maps an unpack failure to IntegrityMismatch and never retries it', async () => {
		const env = await setup();
		const { commit, objects } = await change(repo.head);
		const host = {
			fetch: reportingFetch(env.server, [
				'unpack index-pack abnormal exit',
				'ng refs/heads/main unpacker error'
			]),
			credentials: { lease: async () => null }
		};
		const error = await refusal(
			pushCommit({
				host,
				meter: new BudgetMeter(defaultBudget('latency')),
				remote,
				branch: 'main',
				expectedHead: repo.head,
				commit,
				objects
			}),
			'IntegrityMismatch'
		);
		await env.server.close();
		expect((error as { retrySafe: boolean }).retrySafe).toBe(false);
	});
});
