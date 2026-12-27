import { describe, expect, it } from 'vitest';
import {
	guardedContent,
	guardedFetch,
	guardedIndex,
	guardedRequest,
	guardedStream,
	MAX_REDIRECTS,
	openDocumentCache,
	type DocumentCache,
	type FetchOptions
} from '../../src/composer/http';
import { composerRepository } from '../../src/composer/registry';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import { digestOf, type Digest } from '../../src/core/hash';
import type { BlobStore, ByteRange } from '../../src/core/types';
import { publicHttpsRemote } from '../../src/git/transport/http';
import { createMemoryBlobStore, putBytes, type MemoryBlobStore } from '../../src/storage/cas';

type Call = { url: string; headers: Headers };
type Reply = (call: Call) => Response;

function fakeHost(routes: Record<string, Reply>, blobs: MemoryBlobStore = createMemoryBlobStore()) {
	const calls: Call[] = [];
	const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const call = { url: String(input), headers: new Headers(init?.headers) };
		calls.push(call);
		const reply = routes[call.url];
		return reply ? reply(call) : new Response('missing', { status: 404 });
	};
	return {
		calls,
		host: { fetch: fetcher as typeof fetch, blobs }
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

const conditional =
	(etag: string, payload: string, headers: Record<string, string> = {}): Reply =>
	(call) =>
		call.headers.get('if-none-match') === etag
			? new Response(null, { status: 304, headers })
			: new Response(payload, { headers: { etag, ...headers } });

describe('guarded HTTP', () => {
	it('refuses a plain http URL and a private address before sending anything', async () => {
		const { host, calls } = fakeHost({});
		const insecure = guardedFetch(host, 'http://repo.example.org/packages.json', options());
		await expect(insecure).rejects.toSatisfy((e) => isBuildsmithError(e, 'PolicyDenied'));
		const local = guardedFetch(host, 'https://10.0.0.5/packages.json', options());
		await expect(local).rejects.toSatisfy((e) => isBuildsmithError(e, 'PolicyDenied'));
		expect(calls).toHaveLength(0);
	});

	it('reports a request that never gets an answer as NetworkFailure', async () => {
		const host = {
			fetch: (async () => {
				throw new TypeError('getaddrinfo ENOTFOUND gone.example.org');
			}) as typeof fetch,
			blobs: createMemoryBlobStore()
		};
		const attempt = guardedFetch(host, 'https://gone.example.org/x.zip', options());
		await expect(attempt).rejects.toSatisfy((e) => isBuildsmithError(e, 'NetworkFailure'));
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
		await expect(attempt).rejects.toSatisfy(
			(e) =>
				isBuildsmithError(e, 'BudgetExhausted') &&
				e.message === 'https://repo.example.org/big.json passes 1024 bytes'
		);
	});

	it('answers a conditional request from the store on a 304', async () => {
		const url = 'https://repo.example.org/p2/vendor/lib.json';
		const cache: DocumentCache = new Map();
		const { host, calls } = fakeHost({
			[url]: (call) =>
				call.headers.get('if-none-match') === '"v1"'
					? new Response(null, { status: 304 })
					: new Response('{"packages":{}}', {
							headers: { etag: '"v1"', 'cache-control': 'max-age=0' }
						})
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
		expect(evicted.calls).toHaveLength(1);
		expect(evicted.calls[0]?.headers.get('if-none-match')).toBeNull();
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
					: new Response('{"a":2}', {
							headers: { etag: '"i1"', 'cache-control': 'max-age=0' }
						})
		});
		expect(await readAll((await guardedIndex(host, url, options({ cache })))!)).toBe('{"a":2}');
		expect(host.blobs.keys()).toHaveLength(1);
		expect(await readAll((await guardedIndex(host, url, options({ cache })))!)).toBe('{"a":2}');
		expect(calls[1]?.headers.get('if-none-match')).toBe('"i1"');
		expect(calls).toHaveLength(2);
	});
});

describe('document cache', () => {
	const url = 'https://repo.example.org/p2/vendor/lib.json';
	const body = '{"packages":{}}';
	const MINUTE = 60_000;
	const maxAge = (seconds: number, extra: Record<string, string> = {}): Reply =>
		text(body, { 'cache-control': `max-age=${seconds}`, ...extra });
	const clock = () => {
		let t = 0;
		return { now: () => t, advance: (ms: number) => void (t += ms) };
	};

	it('answers a fresh document from the cache with no request', async () => {
		const cache: DocumentCache = new Map();
		const { host, calls } = fakeHost({ [url]: maxAge(600) });
		await guardedFetch(host, url, options({ cache }));
		const second = await guardedFetch(host, url, options({ cache }));
		expect(second?.cache).toBe('hit');
		expect(calls).toHaveLength(1);
	});

	it('uses ten minutes as freshness when the server sends no max-age', async () => {
		const cache: DocumentCache = new Map();
		const time = clock();
		const { host, calls } = fakeHost({ [url]: text(body, { etag: '"v1"' }) });
		await guardedFetch(host, url, options({ cache, now: time.now }));
		time.advance(9 * MINUTE);
		await guardedFetch(host, url, options({ cache, now: time.now }));
		expect(calls).toHaveLength(1);
		time.advance(2 * MINUTE);
		await guardedFetch(host, url, options({ cache, now: time.now }));
		expect(calls).toHaveLength(2);
		expect(calls[1]?.headers.get('if-none-match')).toBe('"v1"');
	});

	it('takes the default freshness from the freshMs option', async () => {
		const cache: DocumentCache = new Map();
		const time = clock();
		const { host, calls } = fakeHost({ [url]: text(body) });
		await guardedFetch(host, url, options({ cache, now: time.now, freshMs: 1000 }));
		time.advance(1000);
		await guardedFetch(host, url, options({ cache, now: time.now, freshMs: 1000 }));
		expect(calls).toHaveLength(2);
	});

	it('extends freshness from the 304 that confirms a stale copy', async () => {
		const cache: DocumentCache = new Map();
		const time = clock();
		const { host, calls } = fakeHost({
			[url]: conditional('"v1"', body, { 'cache-control': 'max-age=60' })
		});
		await guardedFetch(host, url, options({ cache, now: time.now }));
		time.advance(61_000);
		const revalidated = await guardedFetch(host, url, options({ cache, now: time.now }));
		expect(revalidated?.cache).toBe('hit');
		time.advance(30_000);
		await guardedFetch(host, url, options({ cache, now: time.now }));
		expect(calls).toHaveLength(2);
	});

	it('does not store a response marked no-store', async () => {
		const cache: DocumentCache = new Map();
		const { host, calls } = fakeHost({ [url]: text(body, { 'cache-control': 'no-store' }) });
		await guardedFetch(host, url, options({ cache }));
		await guardedFetch(host, url, options({ cache }));
		expect(calls).toHaveLength(2);
		expect(host.blobs.keys()).toHaveLength(0);
	});

	it('refetches a stored body whose bytes no longer match its digest', async () => {
		const cache: DocumentCache = new Map();
		const { host, calls } = fakeHost({ [url]: conditional('"v1"', body) });
		await guardedFetch(host, url, options({ cache }));
		let tampered = false;
		const store = host.blobs;
		const damaged = {
			...host,
			blobs: {
				...store,
				get: async (
					key: Parameters<BlobStore['get']>[0],
					range?: Parameters<BlobStore['get']>[1]
				) => (tampered ? new Response('not the body').body : store.get(key, range))
			}
		};
		tampered = true;
		const again = await guardedFetch(damaged, url, options({ cache }));
		expect(again?.cache).toBe('miss');
		expect(new TextDecoder().decode(again?.bytes)).toBe(body);
		expect(calls).toHaveLength(2);
		expect(calls[1]?.headers.get('if-none-match')).toBeNull();
	});

	it('answers a missing document from the cache when offline', async () => {
		const cache: DocumentCache = new Map();
		const { host, calls } = fakeHost({});
		expect(await guardedFetch(host, url, options({ cache }))).toBeNull();
		expect(await guardedFetch(host, url, options({ cache, offline: true }))).toBeNull();
		expect(calls).toHaveLength(1);
	});

	it('throws NetworkFailure offline for a document that was never stored', async () => {
		const { host, calls } = fakeHost({ [url]: text(body) });
		const attempt = guardedFetch(host, url, options({ offline: true }));
		await expect(attempt).rejects.toSatisfy((e) => isBuildsmithError(e, 'NetworkFailure'));
		expect(calls).toHaveLength(0);
	});

	it('answers a stale stored document offline without a request', async () => {
		const cache: DocumentCache = new Map();
		const time = clock();
		const { host, calls } = fakeHost({ [url]: maxAge(1) });
		await guardedFetch(host, url, options({ cache, now: time.now }));
		time.advance(MINUTE);
		const offline = await guardedFetch(
			host,
			url,
			options({ cache, now: time.now, offline: true })
		);
		expect(offline?.cache).toBe('hit');
		expect(calls).toHaveLength(1);
	});

	it('reopens a persisted index by digest and answers from the stored bodies', async () => {
		const blobs = createMemoryBlobStore();
		const first = fakeHost({ [url]: maxAge(600) }, blobs);
		const cache = await openDocumentCache(blobs);
		await guardedFetch(first.host, url, options({ cache }));
		const index = await cache.flush();

		const reopened = await openDocumentCache(blobs, { index });
		const second = fakeHost({}, blobs);
		const again = await guardedFetch(second.host, url, options({ cache: reopened }));
		expect(again?.cache).toBe('hit');
		expect(second.calls).toHaveLength(0);
	});

	it('starts empty when the index does not match its digest', async () => {
		const blobs = createMemoryBlobStore();
		const { host } = fakeHost({ [url]: maxAge(600) }, blobs);
		const cache = await openDocumentCache(blobs);
		await guardedFetch(host, url, options({ cache }));
		const index = await cache.flush();
		const tampered: BlobStore = {
			...blobs,
			get: async (key, range) =>
				key === index ? new Response('{}').body : blobs.get(key, range)
		};
		const reopened = await openDocumentCache(tampered, { index });
		expect(reopened.get(url)).toBeUndefined();
	});

	it('evicts the oldest stored documents past maxBytes and deletes their blobs', async () => {
		const blobs = createMemoryBlobStore();
		const cache = await openDocumentCache(blobs, { maxBytes: 130 });
		const names = ['a', 'b', 'c'].map((n) => `https://repo.example.org/p2/${n}.json`);
		for (const [i, name] of names.entries()) {
			const { host } = fakeHost(
				{ [name]: text(String(i).repeat(60), { 'cache-control': 'max-age=600' }) },
				blobs
			);
			await guardedFetch(host, name, options({ cache }));
		}
		await cache.flush();
		expect(cache.get(names[0]!)).toBeUndefined();
		expect(cache.get(names[2]!)).toBeDefined();
		expect(blobs.keys()).toHaveLength(3);
	});

	it('does not evict when the store cannot delete', async () => {
		const blobs = createMemoryBlobStore();
		const store: BlobStore = { ...blobs, delete: undefined };
		const cache = await openDocumentCache(store, { maxBytes: 10 });
		for (const name of ['a', 'b']) {
			const { host } = fakeHost(
				{ [`https://repo.example.org/${name}.json`]: maxAge(600) },
				blobs
			);
			await guardedFetch(host, `https://repo.example.org/${name}.json`, options({ cache }));
		}
		expect(cache.get('https://repo.example.org/a.json')).toBeDefined();
		expect(cache.get('https://repo.example.org/b.json')).toBeDefined();
	});

	it('keeps documents of different credential scopes apart and out of the index', async () => {
		const blobs = createMemoryBlobStore();
		const cache = await openDocumentCache(blobs);
		const { host, calls } = fakeHost({ [url]: maxAge(600) }, blobs);
		const leased = { cache, authHost: 'repo.example.org' };
		await guardedFetch(host, url, options({ ...leased, scope: 'a' }));
		await guardedFetch(host, url, options({ ...leased, scope: 'b' }));
		await guardedFetch(host, url, options({ ...leased, scope: 'a' }));
		expect(calls).toHaveLength(2);
		// the body of a private document never reaches the host's store
		expect(await blobs.has(digestOf('sha256', new TextEncoder().encode(body)))).toBe(false);

		const reopened = await openDocumentCache(blobs, { index: await cache.flush() });
		expect(reopened.get(url)).toBeUndefined();
	});

	it('gives no authorization header to a redirect into the leased host', async () => {
		const { host, calls } = fakeHost({
			'https://packages.example.net/a.json': redirect('https://repo.example.org/a.json'),
			'https://repo.example.org/a.json': text('{}')
		});
		await guardedFetch(
			host,
			'https://packages.example.net/a.json',
			options({
				headers: { authorization: 'Bearer t' },
				authHost: 'repo.example.org',
				scope: 'a'
			})
		);
		expect(calls.map((call) => call.headers.get('authorization'))).toEqual([null, null]);
	});

	it('drops the authorization header on a redirect to another host', async () => {
		const { host, calls } = fakeHost({
			'https://repo.example.org/a.json': redirect('https://packages.example.net/a.json'),
			'https://packages.example.net/a.json': text('{}')
		});
		await guardedFetch(
			host,
			'https://repo.example.org/a.json',
			options({ headers: { authorization: 'Bearer t' }, authHost: 'repo.example.org' })
		);
		expect(calls[0]?.headers.get('authorization')).toBe('Bearer t');
		expect(calls[1]?.headers.get('authorization')).toBeNull();
	});

	it('sends no authorization to a host other than the leased one', async () => {
		const { host, calls } = fakeHost({ 'https://packages.example.net/a.json': text('{}') });
		await guardedFetch(
			host,
			'https://packages.example.net/a.json',
			options({ headers: { authorization: 'Bearer t' }, authHost: 'repo.example.org' })
		);
		expect(calls[0]?.headers.get('authorization')).toBeNull();
	});
});

describe('stored bodies with a known digest', () => {
	const url = 'https://packages.example.org/p/vendor-index.json';
	const body = '{"packages":{"vendor/lib":{"sha256":"0a1b"}}}';
	const digest: Digest = digestOf('sha256', new TextEncoder().encode(body));
	const sha = digest.slice('sha256:'.length);

	// counts reads of a whole body, the read that hashes it; ranged reads are how a body is streamed
	function counting(inner: MemoryBlobStore) {
		const whole: Digest[] = [];
		const store: MemoryBlobStore = {
			...inner,
			get: (key: Digest, range?: ByteRange) => {
				if (range === undefined) whole.push(key);
				return inner.get(key, range);
			}
		};
		return { store, whole };
	}

	it('hashes a stored body once and streams later reads from the store', async () => {
		const inner = createMemoryBlobStore();
		const { store, whole } = counting(inner);
		const cache: DocumentCache = new Map();
		const { host, calls } = fakeHost({ [url]: text(body) }, store);
		const opts = options({ cache });
		for (let i = 0; i < 3; i++) {
			expect(await readAll((await guardedContent(host, url, sha, opts))!)).toBe(body);
		}
		expect(calls).toHaveLength(1);
		expect(whole).toHaveLength(0);
	});

	it('hashes a body the process has not checked before streaming it', async () => {
		const inner = createMemoryBlobStore();
		await putBytes(inner, new TextEncoder().encode(body));
		const tampered: MemoryBlobStore = {
			...inner,
			get: (key: Digest, range?: ByteRange) =>
				range === undefined && key === digest
					? Promise.resolve(new Response('not the body').body)
					: inner.get(key, range)
		};
		const cache: DocumentCache = new Map([[url, { digest, size: body.length }]]);
		const { host, calls } = fakeHost({ [url]: text(body) }, tampered);
		expect(await readAll((await guardedContent(host, url, sha, options({ cache })))!)).toBe(
			body
		);
		expect(calls).toHaveLength(1);
	});

	it('refetches a checked body that has left the store', async () => {
		const inner = createMemoryBlobStore();
		const cache: DocumentCache = new Map();
		const { host, calls } = fakeHost({ [url]: text(body) }, inner);
		await guardedContent(host, url, sha, options({ cache }));
		await inner.delete(digest);
		expect(await readAll((await guardedContent(host, url, sha, options({ cache })))!)).toBe(
			body
		);
		expect(calls).toHaveLength(2);
	});
});

describe('composer repository cache', () => {
	const root = 'https://repo.example.org/packages.json';
	const lib = 'https://repo.example.org/p2/vendor/lib.json';
	const rootDoc = JSON.stringify({
		packages: {},
		'metadata-url': 'https://repo.example.org/p2/%package%.json'
	});
	const libDoc = JSON.stringify({
		packages: { 'vendor/lib': [{ name: 'vendor/lib', version: '1.0.0' }] }
	});
	const noLease = { lease: async () => null };

	const solve = (blobs: MemoryBlobStore, routes: Record<string, Reply>, cache: DocumentCache) => {
		const { host, calls } = fakeHost(routes, blobs);
		const meter = new BudgetMeter(defaultBudget('latency'));
		const repo = composerRepository({
			host: { ...host, credentials: noLease },
			meter,
			url: 'https://repo.example.org',
			cache
		});
		return { repo, meter, calls };
	};

	it('makes no request and moves no bytes on a second solve inside the freshness window', async () => {
		const blobs = createMemoryBlobStore();
		const routes = {
			[root]: text(rootDoc, { 'cache-control': 'max-age=600' }),
			[lib]: text(libDoc, { 'cache-control': 'max-age=600' })
		};
		const cache = await openDocumentCache(blobs);
		const first = solve(blobs, routes, cache);
		expect(await first.repo.versions('vendor/lib')).toHaveLength(1);
		expect(first.meter.used.requests).toBe(2);
		const bodies =
			new TextEncoder().encode(rootDoc).byteLength +
			new TextEncoder().encode(libDoc).byteLength;
		expect(first.meter.used.transfer).toBe(bodies);

		const second = solve(
			blobs,
			routes,
			await openDocumentCache(blobs, { index: await cache.flush() })
		);
		expect(await second.repo.versions('vendor/lib')).toHaveLength(1);
		expect(second.meter.used.requests).toBe(0);
		expect(second.meter.used.transfer).toBe(0);
	});

	it('revalidates stale documents and moves no bytes on a 304', async () => {
		const blobs = createMemoryBlobStore();
		const stale = { 'cache-control': 'max-age=0' };
		const routes = {
			[root]: conditional('"r1"', rootDoc, stale),
			[lib]: conditional('"l1"', libDoc, stale)
		};
		const cache = await openDocumentCache(blobs);
		await solve(blobs, routes, cache).repo.versions('vendor/lib');

		const second = solve(blobs, routes, cache);
		expect(await second.repo.versions('vendor/lib')).toHaveLength(1);
		expect(second.meter.used.requests).toBe(2);
		expect(second.meter.used.transfer).toBe(0);
		expect(second.calls.map((call) => call.headers.get('if-none-match'))).toEqual([
			'"r1"',
			'"l1"'
		]);
	});

	it('sends the lease as authorization and keeps its documents apart from public ones', async () => {
		const blobs = createMemoryBlobStore();
		const routes = {
			[root]: text(rootDoc, { 'cache-control': 'max-age=600' }),
			[lib]: text(libDoc, { 'cache-control': 'max-age=600' })
		};
		const { host, calls } = fakeHost(routes, blobs);
		const cache = await openDocumentCache(blobs);
		const leased = composerRepository({
			host: {
				...host,
				credentials: { lease: async () => ({ scheme: 'bearer', value: 'tok' }) }
			},
			meter: new BudgetMeter(defaultBudget('latency')),
			url: 'https://repo.example.org',
			cache
		});
		await leased.versions('vendor/lib');
		expect(calls[0]?.headers.get('authorization')).toBe('Bearer tok');
		const reopened = await openDocumentCache(blobs, { index: await cache.flush() });
		expect(reopened.get(root)).toBeUndefined();
	});

	it('keeps the lease off documents on another host and persists those documents', async () => {
		const blobs = createMemoryBlobStore();
		const other = 'https://packages.example.net/p2/vendor/lib.json';
		const routes = {
			[root]: text(
				JSON.stringify({
					packages: {},
					'metadata-url': 'https://packages.example.net/p2/%package%.json'
				}),
				{ 'cache-control': 'max-age=600' }
			),
			[other]: text(libDoc, { 'cache-control': 'max-age=600' })
		};
		const { host, calls } = fakeHost(routes, blobs);
		const cache = await openDocumentCache(blobs);
		const repo = composerRepository({
			host: {
				...host,
				credentials: { lease: async () => ({ scheme: 'bearer', value: 'tok' }) }
			},
			meter: new BudgetMeter(defaultBudget('latency')),
			url: 'https://repo.example.org',
			cache
		});
		expect(await repo.versions('vendor/lib')).toHaveLength(1);
		expect(calls[0]?.headers.get('authorization')).toBe('Bearer tok');
		expect(calls[1]?.url).toBe(other);
		expect(calls[1]?.headers.get('authorization')).toBeNull();
		const reopened = await openDocumentCache(blobs, { index: await cache.flush() });
		expect(reopened.get(other)).toBeDefined();
	});
});
