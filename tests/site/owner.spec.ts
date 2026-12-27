import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
	recoverOwnerToken,
	recoveryProof,
	resetAdminPassword,
	rotateOwnerToken
} from '../../src/site';

const ORIGIN = 'https://site.example';

function answering(...replies: [number, unknown, Record<string, string>?][]) {
	const seen: { url: string; init: RequestInit }[] = [];
	const fetch = (async (url: string, init: RequestInit) => {
		seen.push({ url, init });
		const [status, body, headers] = replies[Math.min(seen.length, replies.length) - 1]!;
		return new Response(JSON.stringify(body), { status, headers: headers ?? {} });
	}) as typeof globalThis.fetch;
	return { seen, site: { origin: ORIGIN, fetch } };
}

describe('rotateOwnerToken', () => {
	it('sends the current token once, refusing redirects, and returns the new one', async () => {
		const { site, seen } = answering([200, { ownerToken: 'new', rotated: true }]);
		expect(await rotateOwnerToken(site, 'old')).toBe('new');
		expect(seen[0]!.url).toBe(`${ORIGIN}/rotate-token`);
		expect(seen[0]!.init.redirect).toBe('manual');
		expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer old');
	});

	it('never puts a token in an error and names a redirect as a refusal', async () => {
		const refused = answering([401, { error: 'owner token required' }]);
		const error = await rotateOwnerToken(refused.site, 'sekret').catch((e) => e);
		expect(error.code).toBe('AuthRequired');
		expect(`${error.message} ${error.remedy}`).not.toContain('sekret');
		const moved = answering([302, {}, { location: 'https://elsewhere.example/' }]);
		await expect(rotateOwnerToken(moved.site, 't')).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
		expect(moved.seen).toHaveLength(1);
	});

	it('sends nothing over plain http off localhost', async () => {
		const { seen, site } = answering([200, { ownerToken: 'x' }]);
		await expect(
			rotateOwnerToken({ ...site, origin: 'http://site.example' }, 't')
		).rejects.toMatchObject({ code: 'PolicyDenied' });
		expect(seen).toHaveLength(0);
	});
});

describe('resetAdminPassword', () => {
	it('returns the password the site set', async () => {
		const { site } = answering([200, { name: 'admin', password: 'p4ss', blocked: false }]);
		expect(await resetAdminPassword(site, 't')).toEqual({
			name: 'admin',
			password: 'p4ss',
			blocked: false
		});
	});
});

describe('owner token recovery', () => {
	it('keys the proof on the host and the hash of the nonce, never the nonce', () => {
		const proof = recoveryProof('https://Site.Example', 1_000);
		const hash = createHash('sha256').update(proof.nonce).digest('hex');
		expect(proof.key).toBe(`recover:site.example:${hash}`);
		expect(proof.key).not.toContain(proof.nonce);
		expect(JSON.parse(proof.value)).toEqual({ host: 'site.example', exp: 61_000 });
	});

	it('writes the proof, waits until it arrives and returns the new token', async () => {
		const { site, seen } = answering(
			[404, { reason: 'unknown' }],
			[200, { ownerToken: 'fresh', rotated: true }]
		);
		const written: string[] = [];
		const pauses: number[] = [];
		const result = await recoverOwnerToken(site, {
			writeProof: async (key) => void written.push(key),
			sleep: async (ms) => void pauses.push(ms)
		});
		expect(result).toBe('fresh');
		expect(written).toHaveLength(1);
		expect(pauses).toEqual([5_000]);
		expect(seen).toHaveLength(2);
	});

	it('passes the status and retry-after of a refusal, and takes the clock it is given', async () => {
		const locked = answering([429, { error: 'slow down' }, { 'retry-after': '30' }]);
		let expiry = 0;
		const error = await recoverOwnerToken(locked.site, {
			writeProof: async (_key, value) => void (expiry = JSON.parse(value).exp),
			now: () => 1_000
		}).catch((e) => e);
		expect(error.detail).toEqual({ status: 429, retryAfter: '30' });
		expect(expiry).toBe(61_000);
	});

	it('stops well before the site locks the client out', async () => {
		const { site, seen } = answering([404, { reason: 'unknown' }]);
		await expect(
			recoverOwnerToken(site, {
				writeProof: async () => {},
				sleep: async () => {},
				intervalMs: 1
			})
		).rejects.toThrow('did not reach');
		expect(seen).toHaveLength(8);
	});
});
