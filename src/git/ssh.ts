import type { SshChannelHandle, SshSession } from 'edgeport/ssh';

/** An SSH session exposing the streaming method provided by `edgeport/ssh`. */
export interface GitSshSession<T> {
	execStream(command: string): Promise<T>;
}

/** Authentication and host verification for an Edgeport SSH connection. */
export interface GitSshOptions {
	/** SSH password, if password authentication is used. */
	password?: string;
	/** Private key in PKCS8/OpenSSH PEM form or an extractable CryptoKey. */
	privateKey?: { pem: string; passphrase?: string } | CryptoKey;
	/** Handler for keyboard-interactive authentication. */
	onKeyboardInteractive?: (prompts: { prompt: string; echo: boolean }[]) => Promise<string[]>;
	/** Verify the remote host key against a caller-supplied pin. */
	hostKey: { verify(keyType: string, key: Uint8Array): boolean | Promise<boolean> };
	/** Authorize the destination; network egress controls must enforce the same policy. */
	allowHost(hostname: string, port: number): boolean;
	/** Connection timeout in milliseconds. */
	timeoutMs?: number;
}

/**
 * Opens a Git SSH channel from an `ssh://` or scp-style Git URL. Pass `connect` from
 * `edgeport/ssh` is used by default; a connector may be supplied for another runtime or tests.
 * The caller owns both the returned session and channel and
 * must drain stderr, handle the exit status, and close both when finished.
 *
 * @param url - SSH repository URL, without embedded credentials.
 * @param service - Git protocol endpoint.
 * @param options - Authentication and required host-key verification.
 * @returns The connected session and channel.
 * @since 1.0.0
 */
export function connectGitSsh(
	url: string,
	service: 'upload-pack' | 'receive-pack',
	options: GitSshOptions
): Promise<{ session: SshSession; channel: SshChannelHandle }>;
export function connectGitSsh<T, S extends GitSshSession<T> & { close(): Promise<void> }>(
	url: string,
	service: 'upload-pack' | 'receive-pack',
	options: GitSshOptions,
	connect: (
		options: Omit<GitSshOptions, 'allowHost'> & {
			hostname: string;
			username: string;
			port?: number;
		}
	) => Promise<S>
): Promise<{ session: S; channel: T }>;
export async function connectGitSsh(
	url: string,
	service: 'upload-pack' | 'receive-pack',
	options: GitSshOptions,
	connect?: (
		options: Omit<GitSshOptions, 'allowHost'> & {
			hostname: string;
			username: string;
			port?: number;
		}
	) => Promise<GitSshSession<unknown> & { close(): Promise<void> }>
): Promise<{ session: GitSshSession<unknown> & { close(): Promise<void> }; channel: unknown }> {
	const scp = /^([^@/:\s]+)@([^/:\s]+):(.+)$/.exec(url);
	const originalPath = scp?.[3] ?? /^ssh:\/\/[^/?#]+([^?#]*)/i.exec(url)?.[1];
	try {
		if (
			!originalPath ||
			decodeURIComponent(originalPath)
				.split('/')
				.some((part) => part === '.' || part === '..')
		)
			throw new TypeError('Invalid Git SSH repository path');
	} catch {
		throw new TypeError('Invalid Git SSH repository path');
	}
	let parsed: URL;
	try {
		parsed = new URL(scp ? `ssh://${scp[1]}@${scp[2]}/${scp[3]}` : url);
	} catch {
		throw new TypeError('Invalid Git SSH URL');
	}
	if (
		parsed.protocol !== 'ssh:' ||
		!parsed.hostname ||
		!parsed.username ||
		parsed.password ||
		parsed.search ||
		parsed.hash ||
		!options.hostKey ||
		typeof options.hostKey.verify !== 'function'
	)
		throw new TypeError('Invalid Git SSH URL or host-key verifier');
	let username: string;
	let path: string;
	try {
		username = decodeURIComponent(parsed.username);
		path = decodeURIComponent(parsed.pathname);
	} catch {
		throw new TypeError('Invalid Git SSH URL encoding');
	}
	if (!username || /[\u0000-\u001f\u007f]/.test(username))
		throw new TypeError('Invalid SSH username');
	if (scp) path = path.slice(1);
	if (
		!/^[A-Za-z0-9_./-]+$/.test(path) ||
		path.startsWith('-') ||
		path.split('/').some((part) => part === '.' || part === '..')
	)
		throw new TypeError('Invalid Git SSH repository path');
	if (service !== 'upload-pack' && service !== 'receive-pack')
		throw new TypeError('Invalid Git SSH endpoint');
	const { allowHost, ...sshOptions } = options;
	if (
		typeof allowHost !== 'function' ||
		!allowHost(parsed.hostname, parsed.port ? Number(parsed.port) : 22)
	)
		throw new Error('SSH host denied by policy');
	const connector = connect ?? (await import('edgeport/ssh')).connect;
	const session = await connector({
		...sshOptions,
		hostname: parsed.hostname,
		username,
		...(parsed.port ? { port: Number(parsed.port) } : {})
	});
	try {
		return { session, channel: await openGitSsh(session, service, path) };
	} catch (error) {
		await session.close().catch(() => {});
		throw error;
	}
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
