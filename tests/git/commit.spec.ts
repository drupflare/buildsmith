/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError, type ErrorCode } from '../../src/core/errors';
import type { CommitRequest, CommitResult } from '../../src/git/changes';
import { commitChanges } from '../../src/git/commit';
import { createMemoryBlobStore } from '../../src/storage/cas';
import { startReceiveServer, type ReceiveServer } from '../utils/receive-server';
import { makeTreeRepo, type TreeRepo } from '../utils/tree-repo';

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

/** Mode of every tracked path, as `git ls-files -s` reports it. */
function trackedModes(wc: string): Map<string, string> {
	const modes = new Map<string, string>();
	for (const line of git(wc, 'ls-files', '-s').split('\n')) {
		const [meta = '', path = ''] = line.split('\t');
		modes.set(path, meta.split(' ')[0]!);
	}
	return modes;
}

async function refusal(promise: Promise<unknown>, code: ErrorCode): Promise<unknown> {
	const error = await promise.then(
		() => undefined,
		(e: unknown) => e
	);
	expect(isBuildsmithError(error, code)).toBe(true);
	return error;
}

describe('commitChanges', () => {
	let repo: TreeRepo;
	let scratch: string;
	let bare: string;
	let server: ReceiveServer;
	let host: Parameters<typeof commitChanges>[0]['host'];
	/** Expected bytes of every regular file, by path. */
	const contents = new Map<string, Buffer>();
	/** Expected git mode of every tracked path, by path. */
	const modes = new Map<string, string>();
	const meter = () => new BudgetMeter(defaultBudget('latency'));
	let head = '';
	let clones = 0;

	beforeAll(async () => {
		repo = makeTreeRepo({ links: { lnk: 'README.md' } });
		scratch = mkdtempSync(join(tmpdir(), 'buildsmith-commit-'));
		bare = join(scratch, 'repo.git');
		git(scratch, 'clone', '-q', '--bare', repo.dir, bare);
		server = await startReceiveServer(bare);
		host = {
			fetch: ((input: string | URL | Request, init?: RequestInit) =>
				globalThis.fetch(
					String(input).replace('https://git.example.test', server.url),
					init
				)) as typeof fetch,
			credentials: { lease: async () => null },
			blobs: createMemoryBlobStore(),
			clock: () => CLOCK_MS
		};
		for (const [path, text] of Object.entries(repo.files)) {
			contents.set(path, Buffer.from(text, 'latin1'));
		}
		for (const line of git(repo.dir, 'ls-tree', '-r', repo.commit).split('\n')) {
			const [meta = '', path = ''] = line.split('\t');
			modes.set(path, meta.split(' ')[0]!);
		}
		head = repo.commit;
	});

	afterAll(async () => {
		await server.close();
		repo.cleanup();
		rmSync(scratch, { recursive: true, force: true });
	});

	/** Builds the request for the current head. */
	const request = (changes: CommitRequest['changes'], message = 'change'): CommitRequest => ({
		branch: 'main',
		expectedHead: head,
		message,
		author,
		changes
	});

	/** Clones the bare repository with native git and compares it with the expected state. */
	function verifyNative(result: CommitResult, parent: string) {
		expect(git(bare, 'rev-parse', 'main')).toBe(result.commit);
		expect(git(bare, 'rev-parse', 'main^{tree}')).toBe(result.tree);
		expect(git(bare, 'rev-parse', 'main^')).toBe(parent);
		expect(spawnSync('git', ['fsck', '--full'], { cwd: bare }).status).toBe(0);

		const wc = join(scratch, `wc-${clones++}`);
		git(scratch, 'clone', '-q', bare, wc);
		expect(Object.fromEntries(trackedModes(wc))).toEqual(Object.fromEntries(modes));
		for (const [path, mode] of modes) {
			if (mode === '120000') expect(readlinkSync(join(wc, path))).toBe('README.md');
			else if (mode !== '160000')
				expect(readFileSync(join(wc, path)).equals(contents.get(path)!)).toBe(true);
		}
	}

	it('adds a file and writes the author date as the commit time', async () => {
		const parent = head;
		const result = await commitChanges({
			remote,
			request: request([
				{ kind: 'write', path: 'docs/new.md', content: enc('new file\n'), mode: '100644' }
			]),
			host,
			meter: meter()
		});
		expect(result.commits).toEqual([result.commit]);
		contents.set('docs/new.md', Buffer.from('new file\n'));
		modes.set('docs/new.md', '100644');
		head = result.commit;
		verifyNative(result, parent);
		expect(git(bare, 'cat-file', '-p', result.commit)).toContain(
			'author test <test@example.test> 1700000000 +0000'
		);
	});

	it('updates a file', async () => {
		const parent = head;
		const result = await commitChanges({
			remote,
			request: request([
				{ kind: 'write', path: 'README.md', content: enc('updated\n'), mode: '100644' }
			]),
			host,
			meter: meter()
		});
		contents.set('README.md', Buffer.from('updated\n'));
		head = result.commit;
		verifyNative(result, parent);
	});

	it('deletes a file', async () => {
		const parent = head;
		const result = await commitChanges({
			remote,
			request: request([{ kind: 'delete', path: 'src/a.php' }]),
			host,
			meter: meter()
		});
		contents.delete('src/a.php');
		modes.delete('src/a.php');
		head = result.commit;
		verifyNative(result, parent);
	});

	it('renames a file and keeps its bytes', async () => {
		const parent = head;
		const result = await commitChanges({
			remote,
			request: request([
				{ kind: 'rename', from: 'docs/img.bin', to: 'docs/img-renamed.bin' }
			]),
			host,
			meter: meter()
		});
		contents.set('docs/img-renamed.bin', contents.get('docs/img.bin')!);
		contents.delete('docs/img.bin');
		modes.set('docs/img-renamed.bin', modes.get('docs/img.bin')!);
		modes.delete('docs/img.bin');
		head = result.commit;
		verifyNative(result, parent);
	});

	it('changes a mode with chmod', async () => {
		const parent = head;
		const result = await commitChanges({
			remote,
			request: request([{ kind: 'chmod', path: 'bin/run.sh', mode: '100644' }]),
			host,
			meter: meter()
		});
		modes.set('bin/run.sh', '100644');
		head = result.commit;
		verifyNative(result, parent);
	});

	it('pushes nothing for a change set that leaves the tree as it is', async () => {
		const posts = server.posts;
		const result = await commitChanges({
			remote,
			request: request([
				{ kind: 'write', path: 'README.md', content: enc('updated\n'), mode: '100644' }
			]),
			host,
			meter: meter()
		});
		expect(result).toEqual({ commit: head, tree: result.tree, commits: [] });
		expect(server.posts).toBe(posts);
		expect(git(bare, 'rev-parse', 'main')).toBe(head);
	});

	it('throws Conflict without sending a pack when the branch is not at expectedHead', async () => {
		const posts = server.posts;
		const error = await refusal(
			commitChanges({
				remote,
				request: {
					...request([{ kind: 'delete', path: 'README.md' }]),
					expectedHead: repo.commit
				},
				host,
				meter: meter()
			}),
			'Conflict'
		);
		expect((error as { retrySafe: boolean }).retrySafe).toBe(true);
		expect(server.posts).toBe(posts);
	});

	it('refuses an unsafe path before any push', async () => {
		const posts = server.posts;
		await refusal(
			commitChanges({
				remote,
				request: request([{ kind: 'write', path: '.git/config', content: enc('x') }]),
				host,
				meter: meter()
			}),
			'PolicyDenied'
		);
		expect(server.posts).toBe(posts);
		expect(git(bare, 'rev-parse', 'main')).toBe(head);
	});

	it('needs an author and a time source', async () => {
		const noAuthor = { ...request([{ kind: 'delete', path: 'README.md' }]), author: undefined };
		await expect(
			commitChanges({ remote, request: noAuthor, host, meter: meter() })
		).rejects.toThrow(TypeError);
		const noClock = { ...host, clock: undefined };
		await expect(
			commitChanges({
				remote,
				request: request([{ kind: 'delete', path: 'README.md' }]),
				host: noClock,
				meter: meter()
			})
		).rejects.toThrow(TypeError);
	});
});
