import { BuildsmithError } from '../../core/errors';
import type { CredentialLease, CredentialProvider } from '../../core/types';

/** Options for {@link createHttpGitTransport}. */
export interface HttpGitTransportOptions {
	fetch: typeof fetch;
	credentials: CredentialProvider;
	/** Host policy. Called with each URL before any request; returning false refuses the request. */
	allowRemote: (url: URL) => boolean;
	/** Largest response body one call may return. */
	maxBytes: number;
	/** Called with the length of each response chunk as it is read, before the chunk is passed on. */
	onBytes?: (bytes: number) => void;
	signal?: AbortSignal;
}

/** Smart HTTP calls to a Git remote. Responses are returned as pkt-line framed streams. */
export interface HttpGitTransport {
	/** `GET info/refs?service=git-upload-pack`. */
	discover(remote: string, options: { version: 0 | 2 }): Promise<ReadableStream<Uint8Array>>;
	/** `POST git-upload-pack` with a body from `buildUploadPackRequest` or `buildLsRefsRequest`. */
	upload(
		remote: string,
		body: Uint8Array,
		options: { version: 0 | 2 }
	): Promise<ReadableStream<Uint8Array>>;
}

/** Redirects followed for one call. Each hop is checked against the host policy. */
const MAX_REDIRECTS = 3;

/**
 * Creates a smart HTTP transport. Only https URLs without credentials pass, and the host policy
 * must approve the remote and each redirect target. Redirects are followed up to
 * {@link MAX_REDIRECTS}, and a later call goes to the base a redirect moved the remote to. The
 * credential from `credentials.lease` is sent only to the host it was leased for. A 401 or 403
 * throws AuthRequired and an error message never includes the credential.
 */
export function createHttpGitTransport(options: HttpGitTransportOptions): HttpGitTransport {
	const { fetch: send, credentials, allowRemote, maxBytes, onBytes, signal } = options;
	const bases = new Map<string, string>();

	function checkUrl(url: URL): void {
		if (url.protocol !== 'https:' || url.username || url.password)
			throw new BuildsmithError(
				'PolicyDenied',
				'Git remotes must use https with no credentials in the URL',
				{
					stage: 'fetch',
					remedy: 'use the plain https clone URL and let the host supply credentials'
				}
			);
		if (!allowRemote(new URL(url.href)))
			throw new BuildsmithError(
				'PolicyDenied',
				`Git remote ${url.host} denied by host policy`,
				{
					stage: 'fetch',
					remedy: 'allow this host in the host policy',
					detail: { host: url.host }
				}
			);
	}

	function remoteUrl(remote: string): URL {
		let url: URL;
		try {
			url = new URL(remote);
		} catch {
			throw new TypeError('Invalid Git remote URL');
		}
		checkUrl(url);
		return url;
	}

	/** Keeps the base a redirect moved the remote to, when the new address keeps the endpoint. */
	function remember(remote: string, target: URL, endpoint: string): void {
		const suffix = `/${endpoint.split('?')[0]}`;
		if (!target.pathname.endsWith(suffix)) return;
		const base = new URL(target.href);
		base.pathname = target.pathname.slice(0, -suffix.length);
		base.search = '';
		bases.set(remote, base.href.replace(/\/+$/, ''));
	}

	async function call(
		remote: string,
		endpoint: string,
		version: 0 | 2,
		method: 'GET' | 'POST',
		headers: Record<string, string>,
		payload?: Uint8Array
	): Promise<ReadableStream<Uint8Array>> {
		signal?.throwIfAborted();
		const origin = remoteUrl(remote);
		const lease = await credentials.lease({
			host: origin.host,
			purpose: 'read',
			repo: origin.pathname
				.replace(/\/+$/, '')
				.replace(/^\//, '')
				.replace(/\.git$/, '')
		});

		const requestHeaders = new Headers(headers);
		if (version === 2) requestHeaders.set('git-protocol', 'version=2');

		let target = new URL(`${bases.get(remote) ?? origin.href.replace(/\/+$/, '')}/${endpoint}`);
		for (let hop = 0; ; hop++) {
			// the first target was approved as the remote, or as a redirect base
			if (hop > 0) checkUrl(target);
			const sent = new Headers(requestHeaders);
			if (lease && target.host === origin.host)
				sent.set('authorization', authorization(lease));

			let response: Response;
			try {
				response = await send(target.href, {
					method,
					headers: sent,
					body: payload as BodyInit | undefined,
					redirect: 'manual',
					signal
				});
			} catch (error) {
				if (signal?.aborted) throw signal.reason;
				throw new BuildsmithError(
					'NetworkFailure',
					`Git request to ${target.host} failed`,
					{
						stage: 'fetch',
						cause: error,
						detail: { host: target.host }
					}
				);
			}

			const location = response.headers.get('location');
			if (response.status >= 300 && response.status < 400 && location) {
				await response.body?.cancel();
				if (hop >= MAX_REDIRECTS)
					throw new BuildsmithError(
						'NetworkFailure',
						`${target.host} redirected more than ${MAX_REDIRECTS} times`,
						{
							stage: 'fetch',
							remedy: 'point the repository URL at the final address',
							detail: { host: target.host }
						}
					);
				target = new URL(location, target);
				continue;
			}

			if (!response.ok) {
				await response.body?.cancel();
				const detail = { host: target.host, status: response.status };
				if (response.status === 401 || response.status === 403)
					throw new BuildsmithError(
						'AuthRequired',
						`${target.host} answered ${response.status}`,
						{
							stage: 'fetch',
							remedy: 'lease a credential with read access to this repository',
							detail
						}
					);
				throw new BuildsmithError(
					'NetworkFailure',
					`${target.host} answered ${response.status}`,
					{ stage: 'fetch', detail }
				);
			}

			if (hop > 0) remember(remote, target, endpoint);
			const body =
				response.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
			return body.pipeThrough(limitBytes(maxBytes, onBytes));
		}
	}

	return {
		discover(remote, { version }) {
			return call(remote, 'info/refs?service=git-upload-pack', version, 'GET', {});
		},
		upload(remote, payload, { version }) {
			return call(
				remote,
				'git-upload-pack',
				version,
				'POST',
				{
					'content-type': 'application/x-git-upload-pack-request',
					accept: 'application/x-git-upload-pack-result'
				},
				payload
			);
		}
	};
}

function authorization(lease: CredentialLease): string {
	if (lease.scheme === 'bearer') return `Bearer ${lease.value}`;
	let binary = '';
	for (const byte of new TextEncoder().encode(lease.value)) binary += String.fromCharCode(byte);
	return `Basic ${btoa(binary)}`;
}

const PRIVATE_V4 = [
	/^0\./,
	/^10\./,
	/^127\./,
	/^169\.254\./,
	/^172\.(1[6-9]|2\d|3[01])\./,
	/^192\.168\./,
	/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
	/^(22[4-9]|2[3-5]\d)\./
];

/**
 * The default host policy: https only, no credentials in the URL, and no name or address that
 * points at the machine or its network (localhost and `.local`, `.internal` and `.localhost`
 * names, any IPv6 literal, and IPv4 literals in loopback, private, link-local, carrier-grade NAT,
 * multicast and reserved ranges). It looks at the URL only: a public name can still resolve to a
 * private address, so a host that fetches on a user's behalf must also enforce egress rules, or
 * pass its own `allowRemote` with an explicit list of hosts.
 */
export function publicHttpsRemote(url: URL): boolean {
	if (url.protocol !== 'https:' || url.username || url.password) return false;
	const host = url.hostname.toLowerCase().replace(/\.$/, '');
	if (host === '' || host.startsWith('[') || host.includes(':')) return false;
	if (host === 'localhost' || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host))
		return false;
	if (/^\d+(\.\d+){3}$/.test(host)) return !PRIVATE_V4.some((p) => p.test(host));
	// a name made only of digits and dots is some other spelling of an address
	return !/^[\d.]+$/.test(host);
}

function limitBytes(
	maxBytes: number,
	onBytes?: (bytes: number) => void
): TransformStream<Uint8Array, Uint8Array> {
	let seen = 0;
	return new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			seen += chunk.byteLength;
			if (seen > maxBytes)
				throw new BuildsmithError(
					'BudgetExhausted',
					`Git response exceeds ${maxBytes} bytes`,
					{
						stage: 'fetch',
						remedy: 'raise maxBytes or fetch less history'
					}
				);
			onBytes?.(chunk.byteLength);
			controller.enqueue(chunk);
		}
	});
}
