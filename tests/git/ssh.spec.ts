import { connectGitSsh, openGitSsh } from '@drupflare/buildsmith/git';
import { connect } from 'edgeport/ssh';
import { expect, it, vi } from 'vitest';

vi.mock('edgeport/ssh', () => ({ connect: vi.fn() }));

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

it('uses Edgeport by default for URL connections', async () => {
	const session = { execStream: vi.fn().mockResolvedValue({}), close: vi.fn() };
	vi.mocked(connect).mockResolvedValue(session as never);
	const hostKey = { verify: () => true };
	await connectGitSsh('git@example.com:repo.git', 'upload-pack', {
		hostKey,
		allowHost: () => true,
		password: 'secret'
	});
	expect(connect).toHaveBeenCalledWith({
		hostname: 'example.com',
		username: 'git',
		hostKey,
		password: 'secret'
	});
});

it('connects using SSH URLs and the supplied Edgeport credentials', async () => {
	const channel = { ok: true };
	const session = {
		execStream: vi.fn().mockResolvedValue(channel),
		close: vi.fn().mockResolvedValue(undefined)
	};
	const connect = vi.fn().mockResolvedValue(session);
	const hostKey = { verify: vi.fn().mockReturnValue(true) };
	const allowHost = () => true;
	expect(
		await connectGitSsh(
			'git@example.com:group/project.git',
			'upload-pack',
			{ hostKey, allowHost, privateKey: { pem: 'key', passphrase: 'pass' } },
			connect
		)
	).toEqual({ session, channel });
	expect(connect).toHaveBeenCalledWith({
		hostname: 'example.com',
		username: 'git',
		hostKey,
		privateKey: { pem: 'key', passphrase: 'pass' }
	});
	expect(session.execStream).toHaveBeenCalledWith("git-upload-pack 'group/project.git'");
	await connectGitSsh(
		'ssh://deploy@example.com:2222/srv/repo.git',
		'receive-pack',
		{ hostKey, allowHost, password: 'secret' },
		connect
	);
	expect(connect).toHaveBeenLastCalledWith({
		hostname: 'example.com',
		username: 'deploy',
		port: 2222,
		hostKey,
		password: 'secret'
	});
	expect(session.execStream).toHaveBeenLastCalledWith("git-receive-pack '/srv/repo.git'");
	await expect(
		connectGitSsh(
			'ssh://user:password@example.com/repo',
			'upload-pack',
			{ hostKey, allowHost },
			connect
		)
	).rejects.toThrow(TypeError);
	await expect(
		connectGitSsh('git@example.com:../repo', 'upload-pack', { hostKey, allowHost }, connect)
	).rejects.toThrow(TypeError);
	session.execStream.mockRejectedValueOnce(new Error('refused'));
	await expect(
		connectGitSsh('git@example.com:repo', 'upload-pack', { hostKey, allowHost }, connect)
	).rejects.toThrow('refused');
	expect(session.close).toHaveBeenCalledOnce();
});
