import { listGitTree, readGitFile } from '@drupflare/buildsmith/git';
import { describe, expect, it, vi } from 'vitest';

const sha = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const blob = 'c'.repeat(40);

describe('Git repository reads', () => {
	it('reads pinned files with provider credentials', async () => {
		const fetcher = vi.fn().mockResolvedValue(new Response(new Uint8Array([0, 255])));
		const file = await readGitFile(
			{ provider: 'github', repo: 'a/b', token: 'token' },
			sha,
			'src/a b',
			fetcher
		);
		expect([...new Uint8Array(await file!.arrayBuffer())]).toEqual([0, 255]);
		expect(fetcher.mock.calls[0]![0]).toBe(
			`https://api.github.com/repos/a/b/contents/src/a%20b?ref=${sha}`
		);
		expect(fetcher.mock.calls[0]![1]).toMatchObject({
			redirect: 'error',
			headers: { authorization: 'Bearer token' }
		});
		await expect(
			readGitFile({ provider: 'gitlab', repo: 'a/b' }, 'main', 'a', fetcher)
		).rejects.toThrow(TypeError);
		await expect(
			readGitFile({ provider: 'gitlab', repo: 'a/b' }, sha, '../a', fetcher)
		).rejects.toThrow(TypeError);
	});

	it('lists a pinned GitHub tree with real modes', async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ tree: { sha: tree } }))
			.mockResolvedValueOnce(
				Response.json({
					truncated: false,
					tree: [{ path: 'x', sha: blob, type: 'blob', mode: '100755' }]
				})
			);
		expect(await listGitTree({ provider: 'github', repo: 'a/b' }, sha, '', 1, fetcher)).toEqual(
			{ entries: [{ path: 'x', id: blob, type: 'blob', mode: '100755' }] }
		);
	});

	it('lists GitLab pages and rejects truncated GitHub trees', async () => {
		const fetcher = vi.fn().mockResolvedValue(
			Response.json([{ path: 'lib/a', id: blob, type: 'blob', mode: '100644' }], {
				headers: { 'x-next-page': '2' }
			})
		);
		expect(
			await listGitTree(
				{ provider: 'gitlab', repo: 'a/b/c', token: 't' },
				sha,
				'lib',
				1,
				fetcher
			)
		).toEqual({
			entries: [{ path: 'lib/a', id: blob, type: 'blob', mode: '100644' }],
			nextPage: 2
		});
		const truncated = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ tree: { sha: tree } }))
			.mockResolvedValueOnce(Response.json({ truncated: true, tree: [] }));
		await expect(
			listGitTree({ provider: 'github', repo: 'a/b' }, sha, '', 1, truncated)
		).rejects.toThrow('complete tree');
	});

	it('reads and disposes an Artifacts tree capability', async () => {
		const dispose = vi.fn();
		const handle = {
			log: vi.fn(),
			info: vi.fn(),
			readFile: vi.fn(),
			readCommit: vi.fn().mockResolvedValue({ treeHash: tree }),
			readTree: vi
				.fn()
				.mockResolvedValue([{ name: 'a', hash: blob, type: 'exec', mode: '100755' }]),
			[Symbol.dispose]: dispose
		};
		const repository = {
			provider: 'artifacts' as const,
			repo: 'repo',
			binding: { get: vi.fn().mockResolvedValue(handle) }
		};
		expect(await listGitTree(repository, sha)).toEqual({
			entries: [{ path: 'a', id: blob, type: 'blob', mode: '100755' }]
		});
		expect(dispose).toHaveBeenCalledOnce();
	});
});
