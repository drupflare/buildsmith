/** An SSH session exposing the streaming method provided by `edgeport/ssh`. */
export interface GitSshSession<T> {
	execStream(command: string): Promise<T>;
}

/**
 * Opens the Git upload-pack or receive-pack endpoint on an existing SSH session.
 * Connect with a pinned host key before calling this function. The caller owns the session,
 * channel, stderr consumption, cancellation, and exit-status handling.
 *
 * @param session - Connected SSH session, such as one from `edgeport/ssh`.
 * @param service - Read or write Git protocol endpoint.
 * @param repository - Repository path on the remote server.
 * @returns The SSH channel returned by the session.
 * @throws {TypeError} If the service or repository path is unsafe.
 * @since 1.0.0
 */
export async function openGitSsh<T>(
	session: GitSshSession<T>,
	service: 'upload-pack' | 'receive-pack',
	repository: string
): Promise<T> {
	if (
		(service !== 'upload-pack' && service !== 'receive-pack') ||
		!/^[A-Za-z0-9_./-]+$/.test(repository) ||
		repository.startsWith('-') ||
		repository.split('/').some((p) => p === '..' || p === '.')
	) {
		throw new TypeError('Invalid Git SSH endpoint or repository path');
	}
	return session.execStream(`git-${service} '${repository}'`);
}
