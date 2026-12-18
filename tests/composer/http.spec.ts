import { describe, expect, it } from 'vitest';
import {
	guardedFetch,
	guardedIndex,
	guardedRequest,
	guardedStream,
	MAX_REDIRECTS,
	type DocumentCache,
	type FetchOptions
} from '../../src/composer/http';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import { publicHttpsRemote } from '../../src/git/transport/http';
import { createMemoryBlobStore } from '../../src/storage/cas';

type Call = { url: string; headers: Headers };
type Reply = (call: Call) => Response;

function fakeHost(routes: Record<string, Reply>) {
	const calls: Call[] = [];
	const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const call = { url: String(input), headers: new Headers(init?.headers) };
		calls.push(call);
		const reply = routes[call.url];
		return reply ? reply(call) : new Response('missing', { status: 404 });
	};
	return {
		calls,
		host: { fetch: fetcher as typeof fetch, blobs: createMemoryBlobStore() }
	};
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	const reader = stream.getReader();
	let out = '';
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		out += decoder.decode(next.value, { stream: true });
	}
	return out + decoder.decode();
}

function options(overrides: Partial<FetchOptions> = {}): FetchOptions {
	return {
		meter: new BudgetMeter(defaultBudget('latency')),
		allowRemote: publicHttpsRemote,
		maxBytes: 1 << 20,
		...overrides
	};
}

const text =
	(body: string, headers: Record<string, string> = {}): Reply =>
	() =>
		new Response(body, { headers });

const redirect =
	(location: string): Reply =>
	() =>
		new Response(null, { status: 302, headers: { location } });

describe('guarded HTTP', () => {
	it('refuses a plain http URL and a private address before sending anything', async () => {
		const { host, calls } = fakeHost({});
		const insecure = guardedFetch(host, 'http://repo.example.org/packages.json', options());
		await expect(insecure).rejects.toSatisfy((e) => isBuildsmithError(e, 'PolicyDenied'));
		const local = guardedFetch(host, 'https://10.0.0.5/packages.json', options());
		await expect(local).rejects.toSatisfy((e) => isBuildsmithError(e, 'PolicyDenied'));
		expect(calls).toHaveLength(0);
	});

	it('checks every redirect hop against the host policy', async () => {
		const { host, calls } = fakeHost({
			'https://repo.example.org/a.json': redirect('https://10.0.0.5/a.json')
		});
		const attempt = guardedFetch(host, 'https://repo.example.org/a.json', options());
		await expect(attempt).rejects.toSatisfy((e) => isBuildsmithError(e, 'PolicyDenied'));
		expect(calls.map((call) => call.url)).toEqual(['https://repo.example.org/a.json']);
	});

	it('follows three redirects, refuses a fourth, and counts each hop', async () => {
		const chain = (n: number) => `https://repo.example.org/hop${n}.json`;
		const routes: Record<string, Reply> = {};
		for (let n = 0; n < 4; n++) routes[chain(n)] = redirect(chain(n + 1));
		routes[chain(4)] = text('{}');
		expect(MAX_REDIRECTS).toBe(3);

		const three = fakeHost({ ...routes, [chain(3)]: text('{}') });
		const meter = new BudgetMeter(defaultBudget('latency'));
		const ok = await guardedFetch(three.host, chain(0), options({ meter }));
		expect(ok?.bytes.byteLength).toBe(2);
		expect(meter.used.requests).toBe(4);

		const four = fakeHost(routes);
		const failed = guardedFetch(four.host, chain(0), options());
		await expect(failed).rejects.toSatisfy((e) => isBuildsmithError(e, 'NetworkFailure'));
	});

	it('rejects a body over maxBytes with BudgetExhausted', async () => {
		const { host } = fakeHost({ 'https://repo.example.org/big.json': text('x'.repeat(2048)) });
		const attempt = guardedFetch(
			host,
			'https://repo.example.org/big.json',
			options({ maxBytes: 1024 })
		);
		await expect(attempt).rejects.toSatisfy((e) => isBuildsmithError(e, 'BudgetExhausted'));
	});

	it('answers a conditional request from the store on a 304', async () => {
		const url = 'https://repo.example.org/p2/vendor/lib.json';
		const cache: DocumentCache = new Map();
		const { host, calls } = fakeHost({
			[url]: (call) =>
				call.headers.get('if-none-match') === '"v1"'
					? new Response(null, { status: 304 })
					: new Response('{"packages":{}}', { headers: { etag: '"v1"' } })
		});
		const first = await guardedFetch(host, url, options({ cache }));
		expect(first?.cache).toBe('miss');
		const second = await guardedFetch(host, url, options({ cache }));
		expect(second?.cache).toBe('hit');
		expect(new TextDecoder().decode(second?.bytes)).toBe('{"packages":{}}');
		expect(calls[1]?.headers.get('if-none-match')).toBe('"v1"');
	});

	it('refetches without a validator when the stored copy is gone', async () => {
		const url = 'https://repo.example.org/p2/vendor/lib.json';
		const cache: DocumentCache = new Map();
		const first = fakeHost({
			[url]: () => new Response('{"ok":true}', { headers: { etag: '"v1"' } })
		});
		await guardedFetch(first.host, url, options({ cache }));

		const evicted = fakeHost({
			[url]: (call) =>
				call.headers.get('if-none-match')
					? new Response(null, { status: 304 })
					: new Response('{"ok":true}', { headers: { etag: '"v1"' } })
		});
		const again = await guardedFetch(evicted.host, url, options({ cache }));
		expect(again?.cache).toBe('miss');
		expect(evicted.calls).toHaveLength(2);
		expect(evicted.calls[1]?.headers.get('if-none-match')).toBeNull();
	});

	it('returns null for a missing document and an error for a server failure', async () => {
		const { host } = fakeHost({
			'https://repo.example.org/fail.json': () => new Response('no', { status: 500 })
		});
		expect(
			await guardedFetch(host, 'https://repo.example.org/gone.json', options())
		).toBeNull();
		await expect(
			guardedFetch(host, 'https://repo.example.org/fail.json', options())
		).rejects.toSatisfy((e) => isBuildsmithError(e, 'NetworkFailure'));
	});

	it('streams a body under the transfer cap and reports overflow as BudgetExhausted', async () => {
		const url = 'https://repo.example.org/index.json';
		const { host } = fakeHost({ [url]: text('x'.repeat(100)) });
		const stream = await guardedStream(host, url, options({ maxBytes: 50 }));
		const reader = stream!.getReader();
		const read = (async () => {
			for (;;) {
				const next = await reader.read();
				if (next.done) return;
			}
		})();
		await expect(read).rejects.toSatisfy((e) => isBuildsmithError(e, 'BudgetExhausted'));
	});

	it('returns the final response of a plain request without following it when it is not a redirect', async () => {
		const { host } = fakeHost({ 'https://repo.example.org/x': text('hi') });
		const response = await guardedRequest(host, 'https://repo.example.org/x', options());
		expect(response.status).toBe(200);
	});

	it('streams an index without storing it when the server sends no validator', async () => {
		const url = 'https://repo.example.org/p/index.json';
		const { host } = fakeHost({ [url]: text('{"a":1}') });
		const stream = await guardedIndex(host, url, options());
		expect(await readAll(stream!)).toBe('{"a":1}');
		expect(host.blobs.keys()).toHaveLength(0);
	});

	it('stores an index with a validator and answers the revalidation from the store', async () => {
		const url = 'https://repo.example.org/p/index.json';
		const cache: DocumentCache = new Map();
		const { host, calls } = fakeHost({
			[url]: (call) =>
				call.headers.get('if-none-match') === '"i1"'
					? new Response(null, { status: 304 })
					: new Response('{"a":2}', { headers: { etag: '"i1"' } })
		});
		expect(await readAll((await guardedIndex(host, url, options({ cache })))!)).toBe('{"a":2}');
		expect(host.blobs.keys()).toHaveLength(1);
		expect(await readAll((await guardedIndex(host, url, options({ cache })))!)).toBe('{"a":2}');
		expect(calls[1]?.headers.get('if-none-match')).toBe('"i1"');
		expect(calls).toHaveLength(2);
	});
});
