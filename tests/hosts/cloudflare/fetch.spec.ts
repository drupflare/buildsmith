import { afterEach, describe, expect, it, vi } from 'vitest';
import { workerFetch } from '../../../src/hosts/cloudflare';

const stub = () => {
	const fake = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response());
	vi.stubGlobal('fetch', fake);
	return () => new Headers(fake.mock.calls[0]![1]!.headers);
};

afterEach(() => vi.unstubAllGlobals());

describe('workerFetch', () => {
	it('sends a user-agent, which the Workers runtime leaves out', async () => {
		const sent = stub();
		await workerFetch('https://example.com/a', { headers: { accept: 'text/plain' } });
		expect(sent().get('user-agent')).toBe('buildsmith');
		expect(sent().get('accept')).toBe('text/plain');
	});

	it('keeps a user-agent the caller set, on the init or on the request', async () => {
		let sent = stub();
		await workerFetch('https://example.com/a', { headers: { 'User-Agent': 'mine' } });
		expect(sent().get('user-agent')).toBe('mine');
		sent = stub();
		await workerFetch(new Request('https://example.com/a', { headers: { 'user-agent': 'r' } }));
		expect(sent().get('user-agent')).toBe('r');
	});

	it('can be called as a method of a host object', async () => {
		stub();
		const host = { fetch: workerFetch };
		await expect(host.fetch('https://example.com/a')).resolves.toBeInstanceOf(Response);
	});
});
