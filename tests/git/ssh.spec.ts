import { openGitSsh } from '@drupflare/buildsmith/git';
import { expect, it, vi } from 'vitest';

it('opens only Git protocol endpoints on the supplied SSH session', async () => {
	const execStream = vi.fn().mockResolvedValue({ channel: true });
	expect(await openGitSsh({ execStream }, 'upload-pack', 'group/repo.git')).toEqual({
		channel: true
	});
	expect(execStream).toHaveBeenCalledWith("git-upload-pack 'group/repo.git'");
	await openGitSsh({ execStream }, 'receive-pack', '/srv/git/repo.git');
	await expect(openGitSsh({ execStream }, 'upload-pack', "repo';rm -rf /")).rejects.toThrow(
		TypeError
	);
	await expect(openGitSsh({ execStream }, 'upload-pack', '../repo')).rejects.toThrow(TypeError);
});
