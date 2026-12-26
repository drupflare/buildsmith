import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CredentialLease, CredentialProvider } from '../../src/core/types';
import { parseRefAdvertisement } from '../../src/git/refs';
import { buildUploadPackRequest } from '../../src/git/request';
import { demuxSideband } from '../../src/git/sideband';
import { createHttpGitTransport, publicHttpsRemote } from '../../src/git/transport/http';
import { hasGit, makeRepo, readAll, serve, smartAdvertisement, type TestRepo } from '../utils/git';

const remote = 'https://git.example.test/owner/repo.git';

interface Call {
	url: string;
	init: RequestInit;
}

const provider = (lease: CredentialLease | null): CredentialProvider => ({
	lease: async () => lease
});

/** A fake fetch that answers like smart HTTP in front of a local repository. */
function serverFetch(dir: string, calls: Call[] = []): typeof fetch {
	return (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = String(input);
		calls.push({ url, init });
		const version = new Headers(init.headers).get('git-protocol') === 'version=2' ? 2 : 0;
		if (url.endsWith('/info/refs?service=git-upload-pack'))
			return new Response(smartAdvertisement(dir, version));
		if (url.endsWith('/git-upload-pack'))
			return new Response(serve(dir, init.body as Uint8Array, version));
		return new Response('missing', { status: 404 });
	}) as typeof fetch;
}

/** A fake fetch that records each call and answers with an empty body. */
function recordingFetch(calls: Call[]): typeof fetch {
	return (async (input: string | URL | Request, init: RequestInit = {}) => {
		calls.push({ url: String(input), init });
		return new Response(new Uint8Array());
	}) as typeof fetch;
}

/** A fetch that must never run. Policy refusals are checked against it. */
const neverFetch = (() => {
	throw new Error('fetch must not run');
}) as unknown as typeof fetch;

function transport(overrides: Partial<Parameters<typeof createHttpGitTransport>[0]> = {}) {
	return createHttpGitTransport({
		fetch: neverFetch,
		credentials: provider(null),
		allowRemote: () => true,
		maxBytes: 1024 * 1024,
		...overrides
	});
}

describe('publicHttpsRemote', () => {
	const allowed = (url: string) => publicHttpsRemote(new URL(url));

	it('accepts public https hosts', () => {
		expect(allowed('https://github.com/owner/repo.git')).toBe(true);
		expect(allowed('https://git.example.test:8443/owner/repo.git')).toBe(true);
		expect(allowed('https://93.184.216.34/repo.git')).toBe(true);
	});

	it('refuses other schemes, credentials and internal names', () => {
		for (const url of [
			'http://github.com/x.git',
			'ssh://github.com/x.git',
			'https://user:pw@github.com/x.git',
			'https://localhost/x.git',
			'https://app.localhost/x.git',
			'https://printer.local/x.git',
			'https://db.internal/x.git',
			'https://router.home.arpa/x.git'
		]) {
			expect(allowed(url), url).toBe(false);
		}
	});

	it('refuses IP literals in private, loopback, link-local and reserved ranges, in any spelling', () => {
		for (const host of [
			'127.0.0.1',
			'10.1.2.3',
			'172.16.0.1',
			'172.31.255.255',
			'192.168.1.1',
			'169.254.169.254',
			'100.64.0.1',
			'0.0.0.0',
			'224.0.0.1',
			'2130706433',
			'0x7f.1',
			'[::1]',
			'[::ffff:7f00:1]',
			'[fd00::1]'
		]) {
			expect(allowed(`https://${host}/x.git`), host).toBe(false);
		}
		expect(allowed('https://172.32.0.1/x.git')).toBe(true);
	});
});

describe('createHttpGitTransport policy', () => {
	it('refuses http URLs before any request', async () => {
		await expect(
			transport().discover('http://git.example.test/owner/repo.git', { version: 0 })
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('refuses credentials in the URL before any request', async () => {
		await expect(
			transport().discover('https://user:pw@git.example.test/owner/repo.git', { version: 0 })
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('asks the host policy about the URL before it fetches', async () => {
		const seen: string[] = [];
		await expect(
			transport({
				allowRemote: (url) => {
					seen.push(url.href);
					return false;
				}
			}).discover(remote, { version: 0 })
		).rejects.toMatchObject({ code: 'PolicyDenied' });
		expect(seen).toEqual([remote]);
	});

	it('refuses a call that is already aborted', async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(
			transport({ signal: controller.signal }).discover(remote, { version: 0 })
		).rejects.toBeDefined();
	});
});

describe('createHttpGitTransport requests', () => {
	it('follows redirects itself and sends no authorization without a lease', async () => {
		const calls: Call[] = [];
		const stream = await transport({ fetch: recordingFetch(calls) }).discover(remote, {
			version: 0
		});
		await stream.cancel().catch(() => undefined);
		expect(calls[0]!.init.redirect).toBe('manual');
		expect(new Headers(calls[0]!.init.headers).has('authorization')).toBe(false);
	});

	it('sends a bearer lease and the Git-Protocol header for v2', async () => {
		const calls: Call[] = [];
		const lease: CredentialLease = { scheme: 'bearer', value: 'secret-token-123' };
		const stream = await transport({
			fetch: recordingFetch(calls),
			credentials: provider(lease)
		}).discover(remote, { version: 2 });
		await stream.cancel().catch(() => undefined);
		const headers = new Headers(calls[0]!.init.headers);
		expect(headers.get('authorization')).toBe('Bearer secret-token-123');
		expect(headers.get('git-protocol')).toBe('version=2');
	});

	it('sends a basic lease as base64 of user:password', async () => {
		const calls: Call[] = [];
		const stream = await transport({
			fetch: recordingFetch(calls),
			credentials: provider({ scheme: 'basic', value: 'user:pass' })
		}).discover(remote, { version: 0 });
		await stream.cancel().catch(() => undefined);
		expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe(
			`Basic ${btoa('user:pass')}`
		);
	});

	it('maps 401 to AuthRequired without leaking the credential', async () => {
		const unauthorized = (async () => new Response('no', { status: 401 })) as typeof fetch;
		const failure = transport({
			fetch: unauthorized,
			credentials: provider({ scheme: 'bearer', value: 'secret-token-123' })
		}).discover(remote, { version: 0 });
		await expect(failure).rejects.toMatchObject({ code: 'AuthRequired' });
		const error = await failure.catch((e: unknown) => e);
		expect(JSON.stringify(error)).not.toContain('secret-token-123');
		expect(String(error)).not.toContain('secret-token-123');
	});

	it('maps a redirect loop to NetworkFailure that names the host', async () => {
		const loop = (async () =>
			new Response(null, {
				status: 302,
				headers: { location: 'https://git.example.test/again/info/refs' }
			})) as typeof fetch;
		const failure = transport({ fetch: loop }).discover(remote, { version: 0 });
		await expect(failure).rejects.toMatchObject({ code: 'NetworkFailure' });
		await expect(failure).rejects.toThrow(/git\.example\.test/);
	});

	it('names the host and status when the remote answers an error', async () => {
		const down = (async () => new Response('busy', { status: 503 })) as typeof fetch;
		const failure = transport({ fetch: down }).discover(remote, { version: 0 });
		await expect(failure).rejects.toMatchObject({ code: 'NetworkFailure' });
		await expect(failure).rejects.toThrow('git.example.test answered 503');
	});

	it('maps a network error to NetworkFailure', async () => {
		const offline = (async () => {
			throw new TypeError('fetch failed');
		}) as typeof fetch;
		await expect(
			transport({ fetch: offline }).discover(remote, { version: 0 })
		).rejects.toMatchObject({ code: 'NetworkFailure' });
	});

	it('errors the body stream past maxBytes without buffering the rest', async () => {
		const big = (async () => new Response(new Uint8Array(4096))) as typeof fetch;
		const stream = await transport({ fetch: big, maxBytes: 100 }).discover(remote, {
			version: 0
		});
		await expect(readAll(stream)).rejects.toMatchObject({ code: 'BudgetExhausted' });
	});
});

describe('createHttpGitTransport redirects', () => {
	const advertised = `${remote}/info/refs?service=git-upload-pack`;

	/** Answers the discovery with `location` and every later call with an empty body. */
	function redirecting(location: string, calls: Call[]): typeof fetch {
		return (async (input: string | URL | Request, init: RequestInit = {}) => {
			const url = String(input);
			calls.push({ url, init });
			if (url === advertised)
				return new Response(null, { status: 301, headers: { location } });
			return new Response(new Uint8Array());
		}) as typeof fetch;
	}

	it('follows a redirect and sends later calls to the redirected base', async () => {
		const calls: Call[] = [];
		const location =
			'https://git.example.test/mirror/repo.git/info/refs?service=git-upload-pack';
		const http = transport({ fetch: redirecting(location, calls) });
		(await http.discover(remote, { version: 0 })).cancel().catch(() => undefined);
		(await http.upload(remote, new Uint8Array(), { version: 0 }))
			.cancel()
			.catch(() => undefined);
		expect(calls.map((c) => c.url)).toEqual([
			advertised,
			location,
			'https://git.example.test/mirror/repo.git/git-upload-pack'
		]);
	});

	it('keeps the credential for the leased host and drops it on a cross-host hop', async () => {
		const calls: Call[] = [];
		const location =
			'https://mirror.example.test/owner/repo.git/info/refs?service=git-upload-pack';
		const http = transport({
			fetch: redirecting(location, calls),
			credentials: provider({ scheme: 'bearer', value: 'secret-token-123' })
		});
		(await http.discover(remote, { version: 0 })).cancel().catch(() => undefined);
		(await http.upload(remote, new Uint8Array(), { version: 0 }))
			.cancel()
			.catch(() => undefined);
		expect(calls.map((c) => new Headers(c.init.headers).has('authorization'))).toEqual([
			true,
			false,
			false
		]);
		expect(calls[2]!.url).toBe('https://mirror.example.test/owner/repo.git/git-upload-pack');
	});

	it('refuses a redirect to a private host under the default policy', async () => {
		const calls: Call[] = [];
		const http = transport({
			fetch: redirecting(
				'https://10.0.0.5/owner/repo.git/info/refs?service=git-upload-pack',
				calls
			),
			allowRemote: publicHttpsRemote
		});
		await expect(http.discover(remote, { version: 0 })).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		expect(calls.map((c) => c.url)).toEqual([advertised]);
	});

	it('refuses a redirect to http, and never sends a request to it', async () => {
		const calls: Call[] = [];
		const http = transport({
			fetch: redirecting(
				'http://git.example.test/owner/repo.git/info/refs?service=git-upload-pack',
				calls
			)
		});
		await expect(http.discover(remote, { version: 0 })).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		expect(calls.map((c) => c.url)).toEqual([advertised]);
	});

	it('asks the host policy about each redirect target before fetching it', async () => {
		const calls: Call[] = [];
		const seen: string[] = [];
		const http = transport({
			fetch: redirecting(
				'https://mirror.example.test/owner/repo.git/info/refs?service=git-upload-pack',
				calls
			),
			allowRemote: (url) => {
				seen.push(url.host);
				return url.host !== 'mirror.example.test';
			}
		});
		await expect(http.discover(remote, { version: 0 })).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		expect(seen).toEqual(['git.example.test', 'mirror.example.test']);
		expect(calls).toHaveLength(1);
	});

	it('refuses a redirect chain longer than the hop limit', async () => {
		const calls: Call[] = [];
		const http = transport({
			fetch: redirecting(
				'https://git.example.test/owner/repo.git/info/refs?service=git-upload-pack',
				calls
			)
		});
		await expect(http.discover(remote, { version: 0 })).rejects.toMatchObject({
			code: 'NetworkFailure'
		});
		expect(calls).toHaveLength(4);
	});
});

describe.skipIf(!hasGit)('createHttpGitTransport against git upload-pack', () => {
	let repo: TestRepo;
	beforeAll(() => {
		repo = makeRepo();
	});
	afterAll(() => repo.cleanup());

	it('discovers refs over v0 and fetches a shallow pack', async () => {
		const http = transport({ fetch: serverFetch(repo.dir) });
		const advertisement = await parseRefAdvertisement(
			await http.discover(remote, { version: 0 })
		);
		expect(advertisement.head?.oid).toBe(repo.head);
		expect(advertisement.peeled.get('refs/tags/v1.0.0')).toBe(repo.head);

		const request = buildUploadPackRequest({ version: 0, wants: [repo.head], depth: 1 });
		const body = await http.upload(remote, request, { version: 0 });
		const pack = await readAll(body.pipeThrough(demuxSideband()));
		expect(new TextDecoder().decode(pack.subarray(0, 4))).toBe('PACK');
	});
});
