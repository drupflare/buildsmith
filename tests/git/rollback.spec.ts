/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError, type ErrorCode } from '../../src/core/errors';
import type { CommitRequest, CommitResult } from '../../src/git/changes';
import { commitChanges } from '../../src/git/commit';
import { createGenericProvider } from '../../src/git/providers/generic';
import { createGitHubProvider } from '../../src/git/providers/github';
import { createGitLabProvider } from '../../src/git/providers/gitlab';
import type { CommitProvider, ProviderContext } from '../../src/git/providers/types';
import { rollbackCommit } from '../../src/git/rollback';
import { createMemoryBlobStore } from '../../src/storage/cas';
import { startReceiveServer, type ReceiveServer } from '../utils/receive-server';
import { makeTreeRepo, type TreeRepo } from '../utils/tree-repo';
import { harness, json } from './providers/harness';

const remote = 'https://git.example.test/owner/repo.git';
const author = { name: 'test', email: 'test@example.test' };
const CLOCK_MS = 1_700_000_000_000;
const enc = (text: string) => new TextEncoder().encode(text);

function git(cwd: string, ...args: string[]): string {
	const result = spawnSync('git', args, {
		cwd,
		encoding: 'utf8',
		env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
	});
	if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
	return result.stdout.trim();
}

async function refusal(promise: Promise<unknown>, code: ErrorCode): Promise<void> {
	const error = await promise.then(
		() => undefined,
		(e: unknown) => e
	);
	expect(isBuildsmithError(error, code)).toBe(true);
}

describe('rollbackCommit over receive-pack', () => {
	let repo: TreeRepo;
	let scratch: string;
	let bare: string;
	let server: ReceiveServer;
	let provider: CommitProvider;
	const requests: CommitRequest[] = [];
	const blobs = createMemoryBlobStore();
	const meter = () => new BudgetMeter(defaultBudget('latency'));
	const ctx = (): ProviderContext => ({
		host: {
			fetch: ((input: string | URL | Request, init?: RequestInit) =>
				globalThis.fetch(
					String(input).replace('https://git.example.test', server.url),
					init
				)) as typeof fetch,
			credentials: {
				lease: async () => ({ scheme: 'bearer' as const, value: 'test-token' })
			},
			clock: () => CLOCK_MS
		},
		meter: meter(),
		allowRemote: () => true
	});
	let parent = '';
	let pushed = '';

	beforeAll(async () => {
		repo = makeTreeRepo({ links: { lnk: 'README.md' } });
		scratch = mkdtempSync(join(tmpdir(), 'buildsmith-rollback-'));
		bare = join(scratch, 'repo.git');
		git(scratch, 'clone', '-q', '--bare', repo.dir, bare);
		server = await startReceiveServer(bare);
		const generic = createGenericProvider({
			remote,
			commitChanges: (url, request, c) =>
				commitChanges({
					remote: url,
					request,
					host: { ...c.host, blobs },
					meter: c.meter,
					allowRemote: c.allowRemote,
					signal: c.signal
				})
		});
		provider = {
			...generic,
			commit: (request, c) => {
				requests.push(request);
				return generic.commit(request, c);
			}
		};
		parent = repo.commit;
	});

	afterAll(async () => {
		await server.close();
		repo.cleanup();
		rmSync(scratch, { recursive: true, force: true });
	});

	const rollback = (pushedCommit: string, parentCommit: string) =>
		rollbackCommit({
			remote,
			provider,
			ctx: ctx(),
			blobs,
			branch: 'main',
			author,
			pushed: pushedCommit,
			parent: parentCommit
		});

	const edit = (expectedHead: string, changes: CommitRequest['changes']) =>
		commitChanges({
			remote,
			request: { branch: 'main', expectedHead, message: 'edit', author, changes },
			host: { ...ctx().host, blobs },
			meter: meter()
		});

	it('restores the parent tree with a new commit on top of the pushed one', async () => {
		const result: CommitResult = await edit(parent, [
			{ kind: 'write', path: 'README.md', content: enc('changed\n'), mode: '100644' },
			{ kind: 'delete', path: 'src/a.php' },
			{ kind: 'write', path: 'docs/new.md', content: enc('new\n'), mode: '100644' }
		]);
		pushed = result.commit;
		expect(git(bare, 'rev-parse', 'main')).toBe(pushed);

		requests.length = 0;
		const rolled = await rollback(pushed, parent);
		const parentTree = git(repo.dir, 'rev-parse', `${parent}^{tree}`);

		expect(requests).toHaveLength(1);
		expect(requests[0]!.expectedHead).toBe(pushed);
		expect(
			requests[0]!.changes.map(
				(change) => `${change.kind} ${'path' in change ? change.path : ''}`
			)
		).toEqual(['delete docs/new.md', 'write README.md', 'write src/a.php']);
		expect(rolled.commit).not.toBe(pushed);
		expect(rolled.commits).toEqual([rolled.commit]);
		expect(rolled.tree).toBe(parentTree);
		expect(git(bare, 'rev-parse', 'main')).toBe(rolled.commit);
		expect(git(bare, 'rev-parse', 'main^{tree}')).toBe(parentTree);
		expect(git(bare, 'rev-parse', 'main^')).toBe(pushed);
		expect(spawnSync('git', ['fsck', '--full'], { cwd: bare }).status).toBe(0);
		expect(git(bare, 'show', 'main:src/a.php')).toBe(
			git(repo.dir, 'show', `${parent}:src/a.php`)
		);
		expect(git(bare, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('docs/new.md');
	});

	it('changes nothing when the branch moved after the edit', async () => {
		const current = git(bare, 'rev-parse', 'main');
		const moved = await edit(current, [
			{ kind: 'write', path: 'README.md', content: enc('moved on\n'), mode: '100644' }
		]);
		expect(git(bare, 'rev-parse', 'main')).toBe(moved.commit);
		const posts = server.posts;

		await refusal(rollback(pushed, parent), 'Conflict');
		expect(server.posts).toBe(posts);
		expect(git(bare, 'rev-parse', 'main')).toBe(moved.commit);
	});

	it('does nothing when the pushed commit never reached the branch', async () => {
		const head = git(bare, 'rev-parse', 'main');
		const posts = server.posts;
		expect(await rollback(pushed, head)).toEqual({ commit: head, commits: [] });
		expect(server.posts).toBe(posts);
	});

	it('refuses to restore a link and changes nothing', async () => {
		const linkParent = git(bare, 'rev-parse', 'main');
		const removed = await edit(linkParent, [{ kind: 'delete', path: 'lnk' }]);
		const posts = server.posts;

		await refusal(rollback(removed.commit, linkParent), 'UnsupportedFeature');
		expect(server.posts).toBe(posts);
		expect(git(bare, 'rev-parse', 'main')).toBe(removed.commit);
	});
});

describe('rollbackCommit refuses a moved head on each hosted provider', () => {
	const pushed = 'a'.repeat(40);
	const moved = 'b'.repeat(40);
	const parent = 'c'.repeat(40);
	const attempt = (provider: CommitProvider, ctx: ProviderContext) =>
		rollbackCommit({
			remote: 'https://git.example.test/owner/repo.git',
			provider,
			ctx,
			blobs: createMemoryBlobStore(),
			branch: 'main',
			pushed,
			parent
		});

	it('GitHub reads the ref and writes nothing', async () => {
		const { ctx, calls } = harness(() => json({ object: { sha: moved, type: 'commit' } }));
		await refusal(attempt(createGitHubProvider({ repo: 'acme/site' }), ctx), 'Conflict');
		expect(calls.filter((call) => call.method !== 'GET')).toHaveLength(0);
	});

	it('GitLab reads the branch and writes nothing', async () => {
		const { ctx, calls } = harness(() => json({ id: moved }));
		await refusal(attempt(createGitLabProvider({ repo: 'acme/site' }), ctx), 'Conflict');
		expect(calls.filter((call) => call.method !== 'GET')).toHaveLength(0);
	});
});
