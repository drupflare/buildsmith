import { commitGitLab } from '@drupflare/buildsmith/git';
import { describe, expect, it, vi } from 'vitest';

const old = 'a'.repeat(40);
const next = 'b'.repeat(40);
const file = 'c'.repeat(40);
const repo = { provider: 'gitlab' as const, repo: 'group/sub/repo', token: 'token' };

describe('GitLab commits', () => {
	it('writes a batch using file-level conflict checks', async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ id: old }))
			.mockResolvedValueOnce(Response.json({ id: next, parent_ids: [old] }));
		const result = await commitGitLab(
			repo,
			'main',
			old,
			'update',
			[
				{
					action: 'update',
					path: 'a',
					content: new Uint8Array([0, 255]),
					lastCommitId: file
				},
				{ action: 'create', path: 'b', content: 'hi' },
				{ action: 'delete', path: 'c', lastCommitId: file }
			],
			fetcher
		);
		expect(result).toEqual({ commit: next, parent: old, expectedParent: true });
		const request = JSON.parse(fetcher.mock.calls[1]![1]!.body as string);
		expect(request.actions).toEqual([
			{
				action: 'update',
				file_path: 'a',
				last_commit_id: file,
				content: 'AP8=',
				encoding: 'base64'
			},
			{ action: 'create', file_path: 'b', content: 'aGk=', encoding: 'base64' },
			{ action: 'delete', file_path: 'c', last_commit_id: file }
		]);
		expect(fetcher.mock.calls[1]![0]).toContain('group%2Fsub%2Frepo');
	});

	it('detects a stale head before a write and reports a race after it', async () => {
		const stale = vi.fn().mockResolvedValue(Response.json({ id: next }));
		await expect(
			commitGitLab(
				repo,
				'main',
				old,
				'update',
				[{ action: 'create', path: 'a', content: '' }],
				stale
			)
		).rejects.toMatchObject({ status: 409 });
		expect(stale).toHaveBeenCalledTimes(1);
		const raced = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ id: old }))
			.mockResolvedValueOnce(Response.json({ id: next, parent_ids: [file] }));
		expect(
			await commitGitLab(
				repo,
				'main',
				old,
				'update',
				[{ action: 'create', path: 'a', content: '' }],
				raced
			)
		).toEqual({ commit: next, parent: file, expectedParent: false });
	});
});
