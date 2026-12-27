import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { composerCredentials } from '../../src/composer/credentials';
import { installLock } from '../../src/composer/install';
import { parseLock } from '../../src/composer/lock';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import type { CredentialProvider, Policy } from '../../src/core/types';
import { createMemoryBlobStore } from '../../src/storage/cas';

const SECRET = 'secret-token-value';
const AUTH = {
	'http-basic': { 'repo.test': { username: 'alice', password: 'pw-value' } },
	bearer: { 'api.test': SECRET },
	'github-oauth': { 'github.test': 'gh-value' },
	'gitlab-token': { 'gitlab.test': { username: 'deploy', token: 'gl-value' } },
	'gitlab-oauth': { 'lab.test': 'oauth-value' }
};

const scope = (host: string, purpose: 'read' | 'write' = 'read') => ({ host, purpose });

describe('composerCredentials: leases', () => {
	const provider = composerCredentials(AUTH);

	it('leases each section in the header form its scheme takes', async () => {
		expect(await provider.lease(scope('repo.test'))).toEqual({
			scheme: 'basic',
			value: 'alice:pw-value'
		});
		expect(await provider.lease(scope('api.test'))).toEqual({
			scheme: 'bearer',
			value: SECRET
		});
		expect(await provider.lease(scope('github.test'))).toEqual({
			scheme: 'basic',
			value: 'x-oauth-basic:gh-value'
		});
		expect(await provider.lease(scope('gitlab.test'))).toEqual({
			scheme: 'basic',
			value: 'deploy:gl-value'
		});
		expect(await provider.lease(scope('lab.test'))).toEqual({
			scheme: 'bearer',
			value: 'oauth-value'
		});
	});

	it('matches the host exactly, ignoring case, and leases nothing for another host', async () => {
		expect(await provider.lease(scope('API.test'))).not.toBeNull();
		for (const host of ['sub.api.test', 'api.test:8443', 'evil.test', 'test']) {
			expect(await provider.lease(scope(host))).toBeNull();
		}
	});

	it('leases nothing for a write', async () => {
		expect(await provider.lease(scope('api.test', 'write'))).toBeNull();
	});

	it('asks the fallback only for a host the auth does not name', async () => {
		const asked: string[] = [];
		const fallback: CredentialProvider = {
			lease: async (s) => {
				asked.push(s.host);
				return { scheme: 'bearer', value: 'host-own' };
			}
		};
		const chained = composerCredentials(AUTH, fallback);
		expect(await chained.lease(scope('api.test'))).toEqual({
			scheme: 'bearer',
			value: SECRET
		});
		expect(await chained.lease(scope('other.test'))).toEqual({
			scheme: 'bearer',
			value: 'host-own'
		});
		expect(asked).toEqual(['other.test']);
	});
});

describe('composerCredentials: refusals', () => {
	const refusal = (auth: unknown) => {
		try {
			composerCredentials(auth);
		} catch (error) {
			return error;
		}
		return undefined;
	};

	it('refuses an auth that is not an object, an unknown section and a malformed entry', () => {
		for (const auth of [null, [], 'text', { oauth2: { 'a.test': 'x' } }, { bearer: 'x' }]) {
			expect(isBuildsmithError(refusal(auth))).toBe(true);
		}
		expect(isBuildsmithError(refusal({ 'http-basic': { 'a.test': { username: 'u' } } }))).toBe(
			true
		);
		expect(isBuildsmithError(refusal({ bearer: { 'a.test': '' } }))).toBe(true);
		expect(isBuildsmithError(refusal({ bearer: { 'a.test': 1 } }))).toBe(true);
	});

	it('refuses two credentials for one host, whatever the case', () => {
		const error = refusal({ bearer: { 'A.test': 'one' }, 'github-oauth': { 'a.test': 'two' } });
		expect(isBuildsmithError(error) && error.code).toBe('PolicyDenied');
	});

	it('never echoes a token in a refusal', () => {
		const planted = 'planted-token-value';
		const error = refusal({ bearer: { 'a.test': planted }, oauth2: { x: 1 } });
		expect(isBuildsmithError(error)).toBe(true);
		expect(JSON.stringify(error) + String((error as Error).message)).not.toContain(planted);
		const bad = refusal({ 'http-basic': { 'a.test': { username: planted, password: 3 } } });
		expect(String((bad as Error).message)).not.toContain(planted);
	});
});

describe('composerCredentials: installs', () => {
	const zip = zipSync({ 'src/a.txt': [new TextEncoder().encode('a'), {}] });
	const policy: Policy = {
		lock: 'prefer',
		objective: 'latency',
		compression: { mode: 'auto' },
		trustScope: 'test',
		budget: defaultBudget('latency')
	};

	function lockFor(url: string) {
		return parseLock({
			'content-hash': 'x',
			packages: [
				{
					name: 'acme/pkg',
					version: '1.0.0',
					type: 'library',
					dist: { type: 'zip', url },
					require: {},
					autoload: {}
				}
			]
		});
	}

	function recordingFetch(served: Map<string, Response | Uint8Array>) {
		const sent: { url: string; authorization?: string }[] = [];
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const headers = init?.headers as Record<string, string> | undefined;
			const authorization = headers?.authorization;
			sent.push({ url, ...(authorization ? { authorization } : {}) });
			const item = served.get(url);
			if (item instanceof Response) return item;
			if (item) return new Response(item as BodyInit, { status: 200 });
			return new Response('missing', { status: 404 });
		};
		return { fetch: fetch as unknown as typeof globalThis.fetch, sent };
	}

	const install = (
		url: string,
		fetch: typeof globalThis.fetch,
		credentials: CredentialProvider
	) =>
		installLock({
			lock: lockFor(url),
			composerJson: {},
			host: { fetch, blobs: createMemoryBlobStore(), credentials },
			meter: new BudgetMeter(defaultBudget('latency')),
			policy
		});

	it('sends a credential only to its host, not on after a redirect to another host', async () => {
		const served = new Map<string, Response | Uint8Array>([
			[
				'https://repo.test/pkg.zip',
				new Response(null, {
					status: 302,
					headers: { location: 'https://cdn.test/pkg.zip' }
				})
			],
			['https://cdn.test/pkg.zip', zip]
		]);
		const { fetch, sent } = recordingFetch(served);
		const credentials = composerCredentials({
			'http-basic': { 'repo.test': { username: 'alice', password: 'pw-value' } }
		});
		await install('https://repo.test/pkg.zip', fetch, credentials);
		expect(sent.map((s) => [s.url, s.authorization])).toEqual([
			['https://repo.test/pkg.zip', `Basic ${btoa('alice:pw-value')}`],
			['https://cdn.test/pkg.zip', undefined]
		]);
	});

	it('keeps a credential out of the error from a refused download', async () => {
		const { fetch } = recordingFetch(new Map());
		const credentials = composerCredentials({ bearer: { 'repo.test': SECRET } });
		let thrown: unknown;
		try {
			await install('https://repo.test/pkg.zip', fetch, credentials);
		} catch (error) {
			thrown = error;
		}
		expect(isBuildsmithError(thrown)).toBe(true);
		expect(JSON.stringify(thrown)).not.toContain(SECRET);
		expect(String((thrown as Error).message)).not.toContain(SECRET);
	});
});
