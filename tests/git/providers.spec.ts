import {
	artifactsRemote,
	commitGitHub,
	GitProviderError,
	readArtifactsFile,
	resolveRef,
	snapshotArchiveUrl,
	type ArtifactsBinding
} from '@drupflare/buildsmith/git';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';

const sha = 'a'.repeat(40);
const next = 'b'.repeat(40);

expectTypeOf<Artifacts>().toMatchTypeOf<ArtifactsBinding>();

describe('provider operations', () => {
	it('resolves and reads Artifacts through a disposable binding', async () => {
		const dispose = vi.fn();
		const log = vi.fn().mockResolvedValue([{ hash: sha.toUpperCase() }]);
		const readFile = vi.fn().mockResolvedValue(new Blob(['hello']));
		const info = vi
			.fn()
			.mockResolvedValue({ remote: 'http://127.0.0.1:9999/git/default/repo.git' });
		const get = vi.fn().mockResolvedValue({ log, readFile, info, [Symbol.dispose]: dispose });
		const repo = { provider: 'artifacts' as const, repo: 'repo', binding: { get } };
		expect(await resolveRef(repo, 'feature/a')).toBe(sha);
		expect(log).toHaveBeenCalledWith({ ref: 'feature/a', limit: 1 });
		expect(await (await readArtifactsFile(repo, sha, 'a.txt'))?.text()).toBe('hello');
		expect(readFile).toHaveBeenCalledWith({ ref: sha, path: 'a.txt' });
		expect(await artifactsRemote(repo)).toBe('http://127.0.0.1:9999/git/default/repo.git');
		expect(dispose).toHaveBeenCalledTimes(3);
		readFile.mockResolvedValueOnce(null);
		expect(await readArtifactsFile(repo, 'main', 'missing.txt')).toBeNull();
		log.mockResolvedValueOnce([]);
		await expect(resolveRef(repo, 'missing')).rejects.toBeInstanceOf(GitProviderError);
		log.mockRejectedValueOnce(new Error('unavailable'));
		await expect(resolveRef(repo, 'main')).rejects.toThrow('unavailable');
		expect(dispose).toHaveBeenCalledTimes(6);
		await expect(readArtifactsFile(repo, 'main', '../bad')).rejects.toThrow(TypeError);
	});

	it('resolves, reads, and obtains remotes through Artifacts REST', async () => {
		const repo = {
			provider: 'artifacts' as const,
			repo: 'project',
			namespace: 'default',
			accountId: 'a'.repeat(32),
			token: 'api-token'
		};
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ success: true, result: [{ hash: sha }] }))
			.mockResolvedValueOnce(new Response('file'))
			.mockResolvedValueOnce(
				Response.json({
					success: true,
					result: { remote: 'https://example.invalid/repo.git' }
				})
			);
		expect(await resolveRef(repo, 'feature/a', fetcher)).toBe(sha);
		const called = new URL(fetcher.mock.calls[0]![0] as string);
		expect(called.pathname).toBe(
			`/client/v4/accounts/${'a'.repeat(32)}/artifacts/namespaces/default/repos/project/log`
		);
		expect(called.searchParams.get('ref')).toBe('feature/a');
		expect(fetcher.mock.calls[0]![1]).toMatchObject({
			redirect: 'error',
			headers: { authorization: 'Bearer api-token' }
		});
		expect(await (await readArtifactsFile(repo, sha, 'a b.txt', fetcher))?.text()).toBe('file');
		expect(new URL(fetcher.mock.calls[1]![0] as string).searchParams.get('path')).toBe(
			'a b.txt'
		);
		expect(await artifactsRemote(repo, fetcher)).toBe('https://example.invalid/repo.git');
	});

	it('does not treat missing repositories or malformed Artifacts responses as files', async () => {
		const repo = {
			provider: 'artifacts' as const,
			repo: 'project',
			namespace: 'default',
			accountId: 'a'.repeat(32),
			token: 'api-token'
		};
		const missingFile = vi
			.fn()
			.mockResolvedValue(Response.json({ errors: [{ code: 10200 }] }, { status: 404 }));
		await expect(readArtifactsFile(repo, 'main', 'x', missingFile)).rejects.toMatchObject({
			status: 404
		});
		const missingRepo = vi
			.fn()
			.mockResolvedValue(Response.json({ errors: [{ code: 10201 }] }, { status: 404 }));
		await expect(readArtifactsFile(repo, 'main', 'x', missingRepo)).rejects.toMatchObject({
			status: 404
		});
		await expect(
			resolveRef(
				repo,
				'main',
				vi.fn().mockResolvedValue(Response.json({ success: true, result: [] }))
			)
		).rejects.toBeInstanceOf(GitProviderError);
		await expect(resolveRef({ provider: 'artifacts', repo: '../x' }, 'main')).rejects.toThrow(
			TypeError
		);
		expect(() => snapshotArchiveUrl(repo, sha)).toThrow(TypeError);
	});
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
