import {
	commitGitHub,
	GitProviderError,
	resolveRef,
	snapshotArchiveUrl
} from '@drupflare/buildsmith/git';
import { describe, expect, it, vi } from 'vitest';

const sha = 'a'.repeat(40);
const next = 'b'.repeat(40);

describe('provider operations', () => {
	it('builds archive URLs only for pinned commits', () => {
		expect(snapshotArchiveUrl({ provider: 'github', repo: 'a/b' }, sha)).toBe(
			`https://codeload.github.com/a/b/tar.gz/${sha}`
		);
		expect(snapshotArchiveUrl({ provider: 'gitlab', repo: 'a/b/c' }, sha)).toBe(
			`https://gitlab.com/a/b/c/-/archive/${sha}/c-${sha}.tar.gz`
		);
		expect(() => snapshotArchiveUrl({ provider: 'github', repo: 'a/b' }, 'main')).toThrow(
			TypeError
		);
	});
	it('resolves GitHub and nested GitLab refs without forwarding redirects', async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ sha }))
			.mockResolvedValueOnce(Response.json({ id: next }));
		expect(
			await resolveRef(
				{ provider: 'github', repo: 'owner/repo', token: 'secret' },
				'feature/x',
				fetcher
			)
		).toBe(sha);
		expect(
			await resolveRef({ provider: 'gitlab', repo: 'group/sub/repo' }, 'main', fetcher)
		).toBe(next);
		expect(fetcher.mock.calls[0]?.[0]).toBe(
			'https://api.github.com/repos/owner/repo/commits/feature%2Fx'
		);
		expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
			redirect: 'error',
			headers: { authorization: 'Bearer secret' }
		});
		expect(fetcher.mock.calls[1]?.[0]).toContain('group%2Fsub%2Frepo');
	});

	it('reports provider errors and rejects invalid identities', async () => {
		const failed = vi.fn().mockResolvedValue(new Response('', { status: 403 }));
		await expect(
			resolveRef({ provider: 'gitlab', repo: 'a/b' }, 'main', failed)
		).rejects.toMatchObject({ status: 403 });
		await expect(
			resolveRef({ provider: 'github', repo: '../b' }, 'main', failed)
		).rejects.toThrow(TypeError);
		await expect(
			resolveRef(
				{ provider: 'github', repo: 'a/b' },
				'main',
				vi.fn().mockResolvedValue(Response.json({ sha: 'bad' }))
			)
		).rejects.toBeInstanceOf(GitProviderError);
	});

	it('submits additions, binary data, and deletions with the expected head', async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValue(
				Response.json({ data: { createCommitOnBranch: { commit: { oid: next } } } })
			);
		const id = await commitGitHub(
			{ provider: 'github', repo: 'a/b', token: 'token' },
			'main',
			sha,
			'update',
			[
				{ path: 'test.txt', content: 'hello' },
				{ path: 'image.bin', content: new Uint8Array([0, 255]) },
				{ path: 'old', delete: true }
			],
			fetcher
		);
		expect(id).toBe(next);
		const request = JSON.parse(fetcher.mock.calls[0]![1]!.body as string);
		expect(request.variables.input).toMatchObject({
			expectedHeadOid: sha,
			branch: { repositoryNameWithOwner: 'a/b', branchName: 'main' },
			fileChanges: {
				additions: [
					{ path: 'test.txt', contents: 'aGVsbG8=' },
					{ path: 'image.bin', contents: 'AP8=' }
				],
				deletions: [{ path: 'old' }]
			}
		});
	});

	it('rejects stale-head errors and unsafe or duplicate paths', async () => {
		const repo = { provider: 'github' as const, repo: 'a/b', token: 'token' };
		const failed = vi
			.fn()
			.mockResolvedValue(Response.json({ errors: [{ message: 'head changed' }] }));
		await expect(
			commitGitHub(repo, 'main', sha, 'update', [{ path: 'a', content: 'x' }], failed)
		).rejects.toBeInstanceOf(GitProviderError);
		await expect(
			commitGitHub(repo, 'main', sha, 'update', [{ path: '../x', content: '' }], failed)
		).rejects.toThrow(TypeError);
		await expect(
			commitGitHub(
				repo,
				'main',
				sha,
				'update',
				[
					{ path: 'a', content: '' },
					{ path: 'a', delete: true }
				],
				failed
			)
		).rejects.toThrow(TypeError);
	});
});
