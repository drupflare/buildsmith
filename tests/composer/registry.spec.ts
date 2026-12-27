import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	composerRepository,
	compositeRepository,
	drupalPackagist,
	globMatch,
	packageRepository,
	packagist,
	pathRepository,
	repositoriesFromComposerJson,
	repositoriesWithWarnings,
	type RepositoryEntry
} from '../../src/composer/registry';
import type { Candidate, Repository } from '../../src/composer/repository';
import { solve, type SolverRepository } from '../../src/composer/solver';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { sha256Hex } from '../../src/core/hash';
import { createMemoryHost } from '../../src/hosts/memory';
import { createMemoryBlobStore } from '../../src/storage/cas';
import { hasGit } from '../utils/git';
import { startReceiveServer, type ReceiveServer } from '../utils/receive-server';
import { git } from '../utils/tree-repo';

type Call = { url: string; headers: Headers };
type Reply = (call: Call) => Response;

function fakeHost(routes: Record<string, Reply>, blobs = createMemoryBlobStore()) {
	const calls: Call[] = [];
	const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const call = { url: String(input), headers: new Headers(init?.headers) };
		calls.push(call);
		const reply = routes[call.url];
		return reply ? reply(call) : new Response('missing', { status: 404 });
	};
	return {
		calls,
		host: { fetch: fetcher as typeof fetch, blobs, credentials: { lease: async () => null } }
	};
}

const json =
	(body: unknown, headers: Record<string, string> = {}): Reply =>
	() =>
		new Response(JSON.stringify(body), {
			headers: { 'content-type': 'application/json', ...headers }
		});

const plain =
	(body: string): Reply =>
	() =>
		new Response(body);

// Read from https://repo.packagist.org/packages.json and https://packages.drupal.org/8/packages.json on 2026-12-17.
const PACKAGIST_ROOT = {
	packages: [],
	'notify-batch': 'https://packagist.org/downloads/',
	'providers-url': '/p/%package%$%hash%.json',
	'metadata-url': 'https://repo.packagist.org/p2/%package%.json',
	'metadata-changes-url': 'https://packagist.org/metadata/changes.json',
	search: 'https://packagist.org/search.json?q=%query%&type=%type%',
	list: 'https://packagist.org/packages/list.json',
	'security-advisories': {
		metadata: true,
		'api-url': 'https://packagist.org/api/security-advisories/'
	},
	'providers-api': 'https://packagist.org/providers/%package%.json',
	providers: []
};
const DRUPAL_ROOT = {
	'notify-batch': '/8/downloads',
	'metadata-url': '/files/packages/8/p2/%package%.json',
	'available-package-patterns': ['drupal/*'],
	search: '/8/search.json?s=%query%',
	'security-advisories': {
		metadata: true,
		'api-url': 'https://packages.drupal.org/8/security-advisories'
	},
	'metadata-changes-url': '/8/metadata/changes.json'
};
// The first four names of https://packagist.org/providers/psr/log-implementation.json, read 2026-12-17.
const PSR_PROVIDERS = {
	providers: [
		{ name: 'symfony/console', description: '', type: 'library' },
		{ name: 'monolog/monolog', description: '', type: 'library' }
	]
};

const countOf = (calls: Call[], url: string) => calls.filter((call) => call.url === url).length;

function thrown(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return undefined;
}

const ROOT = 'https://repo.example.org/packages.json';
const LIB = 'https://repo.example.org/p2/vendor/lib.json';
const LIB_DOC = JSON.stringify({ packages: { 'vendor/lib': { '1.0.0': { version: '1.0.0' } } } });
const LIB_HASH = sha256Hex(LIB_DOC);
const OTHER_DOC = JSON.stringify({
	packages: { 'vendor/other': { '2.0.0': { version: '2.0.0' } } }
});
const OTHER_HASH = sha256Hex(OTHER_DOC);
const TARGET_DOC = JSON.stringify({
	packages: { 'vendor/target': { '1.0.0': { version: '1.0.0' } } }
});
const TARGET_HASH = sha256Hex(TARGET_DOC);

function meter() {
	return new BudgetMeter(defaultBudget('latency'));
}

function candidate(name: string, version: string): Candidate {
	return {
		name,
		version,
		type: 'library',
		require: {},
		autoload: {},
		bin: [],
		extra: {},
		raw: { name, version },
		conflict: {},
		replace: {},
		provide: {}
	};
}

function fixedRepo(
	name: string,
	offers: Record<string, Candidate[]>,
	seen: string[] = []
): Repository {
	return {
		name,
		async versions(pkg) {
			seen.push(`${name}:${pkg}`);
			return offers[pkg] ?? null;
		}
	};
}

describe('composer repositories', () => {
	it('expands a minified v2 list, applying __unset to inherited fields', async () => {
		const { host } = fakeHost({
			[ROOT]: json({ 'metadata-url': 'https://repo.example.org/p2/%package%.json' }),
			[LIB]: json({
				minified: 'composer/2.0',
				packages: {
					'vendor/lib': [
						{
							name: 'vendor/lib',
							version: '2.0.0',
							require: { php: '^8.1', 'vendor/dep': '^1' },
							extra: { 'installer-name': 'lib' },
							dist: {
								type: 'zip',
								url: 'https://dist.example.org/lib-2.zip',
								reference: 'r2'
							},
							time: '2024-02-01T00:00:00+00:00'
						},
						{ version: '1.0.0', require: '__unset' },
						{ version: '0.9.0', abandoned: 'vendor/new' }
					]
				}
			})
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		const found = await repo.versions('vendor/lib');
		expect(found?.map((c) => c.version)).toEqual(['2.0.0', '1.0.0', '0.9.0']);
		expect(found?.[0]).toMatchObject({
			require: { php: '^8.1', 'vendor/dep': '^1' },
			installerName: 'lib',
			dist: { type: 'zip', url: 'https://dist.example.org/lib-2.zip', reference: 'r2' },
			time: '2024-02-01T00:00:00+00:00'
		});
		expect(found?.[1]?.require).toEqual({});
		expect(found?.[2]).toMatchObject({ abandoned: 'vendor/new', dist: found?.[0]?.dist });
	});

	it('reads packages.json once for many names and metadata once per name', async () => {
		const other = 'https://repo.example.org/p2/vendor/other.json';
		const { host, calls } = fakeHost({
			[ROOT]: json({ 'metadata-url': 'https://repo.example.org/p2/%package%.json' }),
			[LIB]: json({ packages: { 'vendor/lib': [{ version: '1.0.0' }] } }),
			[other]: json({ packages: { 'vendor/other': [{ version: '3.0.0' }] } })
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		await repo.versions('vendor/lib');
		await repo.versions('vendor/other');
		await repo.versions('vendor/lib');
		expect(countOf(calls, ROOT)).toBe(1);
		expect(countOf(calls, LIB)).toBe(1);
		expect(countOf(calls, other)).toBe(1);
	});

	it('answers a name the root does not list with no request', async () => {
		const { host, calls } = fakeHost({
			[ROOT]: json({
				'available-packages': ['vendor/lib'],
				'available-package-patterns': ['drupal/*'],
				'metadata-url': 'https://repo.example.org/p2/%package%.json'
			}),
			[LIB]: json({ packages: { 'vendor/lib': [{ version: '1.0.0' }] } })
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		expect(await repo.versions('vendor/nope')).toBeNull();
		expect(calls.map((call) => call.url)).toEqual([ROOT]);
		expect(await repo.versions('vendor/lib')).toHaveLength(1);
		expect(await repo.versions('php')).toBeNull();
	});

	it('reads a v1 provider index as a stream and fetches the one provider document', async () => {
		const providerUrl = `https://repo.example.org/p/vendor/lib$${LIB_HASH}.json`;
		const indexUrl = 'https://repo.example.org/p/provider-2024.json';
		const { host, calls } = fakeHost({
			[ROOT]: json({
				'providers-url': 'https://repo.example.org/p/%package%$%hash%.json',
				'provider-includes': { 'p/provider-2024.json': { sha256: 'c'.repeat(64) } }
			}),
			[indexUrl]: plain(
				`{\n  "providers": {\n    "vendor/lib" : {\n      "sha256" : "${LIB_HASH}"\n    }\n  }\n}`
			),
			[providerUrl]: plain(LIB_DOC)
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		const found = await repo.versions('vendor/lib');
		expect(found?.map((c) => c.version)).toEqual(['1.0.0']);
		expect(countOf(calls, providerUrl)).toBe(1);
		expect(await repo.versions('vendor/none')).toBeNull();
		expect(calls.filter((call) => call.url.includes('vendor/none'))).toHaveLength(0);
	});

	it('stores an index with a validator once and scans the stored copy for later names', async () => {
		const indexUrl = 'https://repo.example.org/p/provider-2024.json';
		const indexBody = `{\n  "providers": {\n    "vendor/lib": {\n      "sha256": "${LIB_HASH}"\n    },\n    "vendor/other": {\n      "sha256": "${OTHER_HASH}"\n    }\n  }\n}`;
		const blobs = createMemoryBlobStore();
		const reads: string[] = [];
		const readStored = blobs.get;
		blobs.get = (key, range) => {
			reads.push(key);
			return readStored(key, range);
		};
		const { host, calls } = fakeHost(
			{
				[ROOT]: json({
					'providers-url': 'https://repo.example.org/p/%package%$%hash%.json',
					'provider-includes': {
						'p/provider-2024.json': { sha256: 'c'.repeat(64) }
					}
				}),
				[indexUrl]: (call) =>
					call.headers.get('if-none-match') === '"i1"'
						? new Response(null, { status: 304 })
						: new Response(indexBody, {
								headers: { etag: '"i1"', 'cache-control': 'max-age=0' }
							}),
				[`https://repo.example.org/p/vendor/lib$${LIB_HASH}.json`]: json({
					packages: { 'vendor/lib': { '1.0.0': { version: '1.0.0' } } }
				}),
				[`https://repo.example.org/p/vendor/other$${OTHER_HASH}.json`]: json({
					packages: { 'vendor/other': { '2.0.0': { version: '2.0.0' } } }
				})
			},
			blobs
		);
		const repo = composerRepository({
			host,
			meter: meter(),
			url: 'https://repo.example.org',
			cache: new Map()
		});
		expect((await repo.versions('vendor/lib'))?.map((c) => c.version)).toEqual(['1.0.0']);
		expect((await repo.versions('vendor/other'))?.map((c) => c.version)).toEqual(['2.0.0']);
		expect(calls.filter((call) => call.url === indexUrl)).toHaveLength(1);
	});

	it('reads an index whose URL names its digest once and never requests it again', async () => {
		const indexBody = `{\n  "providers": {\n    "vendor/lib": {\n      "sha256": "${LIB_HASH}"\n    },\n    "vendor/other": {\n      "sha256": "${OTHER_HASH}"\n    }\n  }\n}`;
		const indexUrl = `https://repo.example.org/p/provider-latest/${sha256Hex(indexBody)}.json`;
		const blobs = createMemoryBlobStore();
		const reads: string[] = [];
		const readStored = blobs.get;
		blobs.get = (key, range) => {
			reads.push(key);
			return readStored(key, range);
		};
		const { host, calls } = fakeHost(
			{
				[ROOT]: json({
					'providers-url': 'https://repo.example.org/p/%package%$%hash%.json',
					'provider-includes': {
						'p/provider-latest/%hash%.json': { sha256: sha256Hex(indexBody) }
					}
				}),
				[indexUrl]: plain(indexBody),
				[`https://repo.example.org/p/vendor/lib$${LIB_HASH}.json`]: plain(LIB_DOC),
				[`https://repo.example.org/p/vendor/other$${OTHER_HASH}.json`]: plain(OTHER_DOC)
			},
			blobs
		);
		const repo = composerRepository({
			host,
			meter: meter(),
			url: 'https://repo.example.org',
			cache: new Map()
		});
		expect((await repo.versions('vendor/lib'))?.map((c) => c.version)).toEqual(['1.0.0']);
		expect((await repo.versions('vendor/other'))?.map((c) => c.version)).toEqual(['2.0.0']);
		expect(await repo.versions('vendor/none')).toBeNull();
		expect(countOf(calls, indexUrl)).toBe(1);
		expect(reads.filter((key) => key.endsWith(sha256Hex(indexBody)))).toHaveLength(1);
	});

	it('finds a name whose entry straddles two chunks of an index', async () => {
		const index = `{"providers":{"vendor/lib":{"sha256":"${LIB_HASH}"}}}`;
		const cut = index.indexOf('"sha256"') + 3;
		const indexUrl = 'https://repo.example.org/p/provider-plain.json';
		const { host } = fakeHost({
			[ROOT]: json({
				'providers-url': 'https://repo.example.org/p/%package%$%hash%.json',
				'provider-includes': { 'p/provider-plain.json': { sha256: 'e'.repeat(64) } }
			}),
			[indexUrl]: () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(index.slice(0, cut)));
							controller.enqueue(new TextEncoder().encode(index.slice(cut)));
							controller.close();
						}
					})
				),
			[`https://repo.example.org/p/vendor/lib$${LIB_HASH}.json`]: plain(LIB_DOC)
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		expect((await repo.versions('vendor/lib'))?.map((c) => c.version)).toEqual(['1.0.0']);
	});

	it('takes a name from the first index that lists it', async () => {
		const first = `{"providers":{"vendor/lib":{"sha256":"${LIB_HASH}"}}}`;
		const second = `{"providers":{"vendor/lib":{"sha256":"${OTHER_HASH}"}}}`;
		const { host } = fakeHost({
			[ROOT]: json({
				'providers-url': 'https://repo.example.org/p/%package%$%hash%.json',
				'provider-includes': {
					'p/first.json': { sha256: 'e'.repeat(64) },
					'p/second.json': { sha256: 'f'.repeat(64) }
				}
			}),
			'https://repo.example.org/p/first.json': plain(first),
			'https://repo.example.org/p/second.json': plain(second),
			[`https://repo.example.org/p/vendor/lib$${LIB_HASH}.json`]: plain(LIB_DOC),
			[`https://repo.example.org/p/vendor/lib$${OTHER_HASH}.json`]: plain(OTHER_DOC)
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		expect((await repo.versions('vendor/lib'))?.map((c) => c.version)).toEqual(['1.0.0']);
	});

	it('refuses index bytes that do not match the digest in the URL and stores nothing', async () => {
		const declared = sha256Hex('the index the URL names');
		const indexUrl = `https://repo.example.org/p/provider-latest/${declared}.json`;
		const blobs = createMemoryBlobStore();
		const { host } = fakeHost(
			{
				[ROOT]: json({
					'providers-url': 'https://repo.example.org/p/%package%$%hash%.json',
					'provider-includes': { 'p/provider-latest/%hash%.json': { sha256: declared } }
				}),
				[indexUrl]: plain('tampered index bytes')
			},
			blobs
		);
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		await expect(repo.versions('vendor/lib')).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
		expect(blobs.keys()).not.toContain(`sha256:${sha256Hex('tampered index bytes')}`);
	});

	it('streams a 21.5 MB provider index with the needle across a chunk boundary', async () => {
		const size = Math.round(21.5 * 1024 * 1024);
		const chunk = 64 * 1024;
		const index = new Uint8Array(size).fill(0x20);
		const needle = `"vendor/target":{"sha256":"${TARGET_HASH}"}`;
		const straddle = chunk * 300 - 12;
		index.set(new TextEncoder().encode(needle), straddle);
		let read = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (read >= size) {
					controller.close();
					return;
				}
				const end = Math.min(size, read + chunk);
				controller.enqueue(index.subarray(read, end));
				read = end;
			}
		});
		const indexUrl = 'https://repo.example.org/p/index.json';
		const providerUrl = `https://repo.example.org/p/vendor/target$${TARGET_HASH}.json`;
		const { host } = fakeHost({
			[ROOT]: json({
				'providers-url': 'https://repo.example.org/p/%package%$%hash%.json',
				'provider-includes': { 'p/index.json': { sha256: 'd'.repeat(64) } }
			}),
			[indexUrl]: () =>
				new Response(body, { headers: { 'content-type': 'application/json' } }),
			[providerUrl]: json({
				packages: { 'vendor/target': { '1.0.0': { version: '1.0.0' } } }
			})
		});
		const budget = meter();
		const repo = composerRepository({ host, meter: budget, url: 'https://repo.example.org' });
		const found = await repo.versions('vendor/target');
		expect(found?.map((c) => c.version)).toEqual(['1.0.0']);
		expect(budget.peakMemory).toBeLessThan(4 * 1024 * 1024);
		expect(read).toBe(size);
	});

	it('shares a stored document across repositories with a conditional request', async () => {
		const cache = new Map();
		const { host, calls } = fakeHost({
			[ROOT]: json({ 'metadata-url': 'https://repo.example.org/p2/%package%.json' }),
			[LIB]: (call) =>
				call.headers.get('if-none-match') === '"v1"'
					? new Response(null, { status: 304 })
					: new Response(
							JSON.stringify({ packages: { 'vendor/lib': [{ version: '1.0.0' }] } }),
							{
								headers: { etag: '"v1"', 'cache-control': 'max-age=0' }
							}
						)
		});
		const first = composerRepository({
			host,
			meter: meter(),
			url: 'https://repo.example.org',
			cache
		});
		await first.versions('vendor/lib');
		const second = composerRepository({
			host,
			meter: meter(),
			url: 'https://repo.example.org',
			cache
		});
		const found = await second.versions('vendor/lib');
		expect(found?.map((c) => c.version)).toEqual(['1.0.0']);
		expect(
			calls
				.filter((call) => call.url === LIB)
				.at(-1)
				?.headers.get('if-none-match')
		).toBe('"v1"');
	});

	it('refuses a metadata redirect to a private host', async () => {
		const { host, calls } = fakeHost({
			[ROOT]: json({ 'metadata-url': 'https://repo.example.org/p2/%package%.json' }),
			[LIB]: () =>
				new Response(null, { status: 302, headers: { location: 'https://10.0.0.7/x' } })
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		await expect(repo.versions('vendor/lib')).rejects.toMatchObject({ code: 'PolicyDenied' });
		expect(calls.some((call) => call.url.includes('10.0.0.7'))).toBe(false);
	});

	it('refuses a metadata document over the size cap with BudgetExhausted', async () => {
		const { host } = fakeHost({
			[ROOT]: json({ 'metadata-url': 'https://repo.example.org/p2/%package%.json' }),
			[LIB]: () => new Response('x'.repeat(16 * 1024 * 1024 + 1))
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		await expect(repo.versions('vendor/lib')).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
	});

	// vardot/varbase-patches is 6.1 MiB
	it('takes a package document past 4 MiB by default', async () => {
		const { host } = fakeHost({
			[ROOT]: json({ 'metadata-url': 'https://repo.example.org/p2/%package%.json' }),
			[LIB]: json({
				packages: {
					'vendor/lib': [{ version: '1.0.0', description: 'x'.repeat(6 * 1024 * 1024) }]
				}
			})
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		expect(await repo.versions('vendor/lib')).toHaveLength(1);
	});

	it('maps abandoned, replace, provide, conflict and time from the record', async () => {
		const { host } = fakeHost({
			[ROOT]: json({ 'metadata-url': 'https://repo.example.org/p2/%package%.json' }),
			[LIB]: json({
				packages: {
					'vendor/lib': [
						{
							version: '3.0.0',
							conflict: { 'x/y': '<2.0' },
							replace: { 'z/w': 'self.version' },
							provide: { 'v/p': '1.0' },
							abandoned: true,
							time: '2025-01-01T00:00:00+00:00'
						}
					]
				}
			})
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		const [only] = (await repo.versions('vendor/lib')) ?? [];
		expect(only).toMatchObject({
			conflict: { 'x/y': '<2.0' },
			replace: { 'z/w': 'self.version' },
			provide: { 'v/p': '1.0' },
			abandoned: true,
			time: '2025-01-01T00:00:00+00:00'
		});
	});

	it('reads a 404 for the ~dev document as no dev versions, not as an error', async () => {
		const devUrl = 'https://repo.example.org/p2/vendor/lib~dev.json';
		const { host } = fakeHost({
			[ROOT]: json({ 'metadata-url': 'https://repo.example.org/p2/%package%.json' }),
			[LIB]: json({ packages: { 'vendor/lib': [{ version: '1.0.0' }] } }),
			[devUrl]: () => new Response('not found', { status: 404 })
		});
		const repo = composerRepository({
			host,
			meter: meter(),
			url: 'https://repo.example.org',
			dev: true
		});
		expect((await repo.versions('vendor/lib'))?.map((c) => c.version)).toEqual(['1.0.0']);
	});

	it('caps a JSON document at maxDocumentBytes', async () => {
		const { host } = fakeHost({
			[ROOT]: json({ 'metadata-url': 'https://repo.example.org/p2/%package%.json' }),
			[LIB]: () => new Response('x'.repeat(2048))
		});
		const repo = composerRepository({
			host,
			meter: meter(),
			url: 'https://repo.example.org',
			maxDocumentBytes: 1024
		});
		await expect(repo.versions('vendor/lib')).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
	});

	it('reads the ~dev document only when dev is on', async () => {
		const devUrl = 'https://repo.example.org/p2/vendor/lib~dev.json';
		const routes = {
			[ROOT]: json({ 'metadata-url': 'https://repo.example.org/p2/%package%.json' }),
			[LIB]: json({ packages: { 'vendor/lib': [{ version: '1.0.0' }] } }),
			[devUrl]: json({ packages: { 'vendor/lib': [{ version: 'dev-main' }] } })
		};
		const off = fakeHost(routes);
		const stable = composerRepository({
			host: off.host,
			meter: meter(),
			url: 'https://repo.example.org'
		});
		expect((await stable.versions('vendor/lib'))?.map((c) => c.version)).toEqual(['1.0.0']);
		expect(countOf(off.calls, devUrl)).toBe(0);

		const on = fakeHost(routes);
		const dev = composerRepository({
			host: on.host,
			meter: meter(),
			url: 'https://repo.example.org',
			dev: true
		});
		expect((await dev.versions('vendor/lib'))?.map((c) => c.version)).toEqual([
			'1.0.0',
			'dev-main'
		]);
	});

	it('serves inline packages from the root with no metadata request', async () => {
		const { host, calls } = fakeHost({
			[ROOT]: json({ packages: { 'vendor/inline': { '1.0.0': { version: '1.0.0' } } } })
		});
		const repo = composerRepository({ host, meter: meter(), url: 'https://repo.example.org' });
		expect((await repo.versions('vendor/inline'))?.map((c) => c.version)).toEqual(['1.0.0']);
		expect(calls.map((call) => call.url)).toEqual([ROOT]);
	});

	it('reads providers-api from the Packagist root, in the order the API gives, once per name', async () => {
		const providersUrl = 'https://packagist.org/providers/psr/log-implementation.json';
		const { host, calls } = fakeHost({
			'https://repo.packagist.org/packages.json': json(PACKAGIST_ROOT),
			[providersUrl]: json(PSR_PROVIDERS)
		});
		const repo = packagist({ host, meter: meter() });
		expect(await repo.providers?.('psr/log-implementation')).toEqual([
			'symfony/console',
			'monolog/monolog'
		]);
		await repo.providers?.('psr/log-implementation');
		expect(countOf(calls, providersUrl)).toBe(1);
	});

	it('reads a 404 from providers-api as no providers', async () => {
		const { host } = fakeHost({
			'https://repo.packagist.org/packages.json': json(PACKAGIST_ROOT)
		});
		const repo = packagist({ host, meter: meter() });
		expect(await repo.providers?.('psr/log-implementation')).toEqual([]);
	});

	it('makes no providers request for a repository whose root has no providers-api', async () => {
		const { host, calls } = fakeHost({
			'https://packages.drupal.org/8/packages.json': json(DRUPAL_ROOT)
		});
		const repo = drupalPackagist({ host, meter: meter() });
		expect(await repo.providers?.('drupal/token')).toEqual([]);
		expect(calls.map((call) => call.url)).toEqual([
			'https://packages.drupal.org/8/packages.json'
		]);
	});

	it('forwards providers from each member that has the hook, filtered by its only list', async () => {
		const hooked = (names: string[]): SolverRepository => ({
			name: 'hooked',
			versions: async () => null,
			providers: async () => names
		});
		const plain: Repository = { name: 'plain', versions: async () => null };
		const repo = compositeRepository([
			{ repository: hooked(['x/one', 'drupal/two']), only: ['x/*'] },
			{ repository: hooked(['y/three']) },
			{ repository: plain }
		]);
		expect(await repo.providers?.('psr/log-implementation')).toEqual(['x/one', 'y/three']);
		expect('providers' in compositeRepository([{ repository: plain }])).toBe(false);
	});

	it('resolves a virtual requirement through the providers hook in the solver', async () => {
		const monolog = {
			packages: {
				'monolog/monolog': [
					{
						name: 'monolog/monolog',
						version: '3.8.1',
						version_normalized: '3.8.1.0',
						type: 'library',
						require: { php: '>=8.1' },
						provide: { 'psr/log-implementation': '1.0.0' },
						dist: {
							type: 'zip',
							url: 'https://api.github.com/repos/Seldaek/monolog/zipball/abc',
							reference: 'abc'
						}
					}
				]
			}
		};
		const { host } = fakeHost({
			'https://repo.packagist.org/packages.json': json(PACKAGIST_ROOT),
			'https://packagist.org/providers/psr/log-implementation.json': json(PSR_PROVIDERS),
			'https://repo.packagist.org/p2/monolog/monolog.json': json(monolog)
		});
		const result = await solve({
			require: { 'psr/log-implementation': '^1.0' },
			dev: false,
			repositories: [packagist({ host, meter: meter() })],
			platform: { php: '8.2.0' },
			meter: meter()
		});
		expect(result.packages.map((c) => c.name)).toEqual(['monolog/monolog']);
	});

	it('uses packagist.org and packages.drupal.org/8 as their presets', async () => {
		const { host, calls } = fakeHost({
			'https://repo.packagist.org/packages.json': json({}),
			'https://packages.drupal.org/8/packages.json': json({})
		});
		await packagist({ host, meter: meter() }).versions('symfony/console');
		await drupalPackagist({ host, meter: meter() }).versions('drupal/token');
		expect(calls.map((call) => call.url)).toEqual([
			'https://repo.packagist.org/packages.json',
			'https://packages.drupal.org/8/packages.json'
		]);
	});
});

describe('inline, path and composite repositories', () => {
	it('validates inline package definitions and refuses an http dist', async () => {
		expect(
			thrown(() => packageRepository([{ name: 'Bad Name', version: '1.0.0' }]))
		).toMatchObject({
			code: 'Unsatisfiable'
		});
		expect(
			thrown(() =>
				packageRepository([
					{
						name: 'vendor/x',
						version: '1.0.0',
						dist: { type: 'zip', url: 'http://a.example.org/x.zip' }
					}
				])
			)
		).toMatchObject({ code: 'PolicyDenied' });
		const repo = packageRepository([
			{
				name: 'vendor/x',
				version: '1.0.0',
				dist: { type: 'zip', url: 'https://a.example.org/x.zip' }
			}
		]);
		expect((await repo.versions('vendor/x'))?.[0]?.dist?.url).toBe(
			'https://a.example.org/x.zip'
		);
		expect(await repo.versions('vendor/y')).toBeNull();
	});

	it('takes a path package version from composer.json or the fallback', async () => {
		const repo = pathRepository([
			{ composerJson: { name: 'vendor/local', version: '2.1.0' }, url: '/clone/local' },
			{
				composerJson: { name: 'vendor/other' },
				url: '/clone/other',
				fallbackVersion: '0.1.0'
			}
		]);
		expect((await repo.versions('vendor/local'))?.[0]).toMatchObject({
			version: '2.1.0',
			dist: { type: 'path', url: '/clone/local' }
		});
		expect((await repo.versions('vendor/other'))?.[0]?.version).toBe('0.1.0');
		expect(
			thrown(() =>
				pathRepository([{ composerJson: { name: 'vendor/none' }, url: '/clone/none' }])
			)
		).toMatchObject({ code: 'Unsatisfiable' });
	});

	it('stops at the first canonical repository that has the name', async () => {
		const seen: string[] = [];
		const canonical = fixedRepo('a', { 'v/p': [candidate('v/p', '1.0.0')] }, seen);
		const later = fixedRepo('b', { 'v/p': [candidate('v/p', '2.0.0')] }, seen);
		const repo = compositeRepository([{ repository: canonical }, { repository: later }]);
		expect((await repo.versions('v/p'))?.map((c) => c.version)).toEqual(['1.0.0']);
		expect(seen).toEqual(['a:v/p']);
	});

	it('merges non-canonical results newest first and skips filtered names', async () => {
		const seen: string[] = [];
		const first = fixedRepo('a', { 'v/p': [candidate('v/p', '1.0.0')] }, seen);
		const second = fixedRepo('b', { 'v/p': [candidate('v/p', '2.0.0')] }, seen);
		const filtered = fixedRepo('c', { 'v/p': [candidate('v/p', '9.0.0')] }, seen);
		const repo = compositeRepository([
			{ repository: first, canonical: false },
			{ repository: second, canonical: false },
			{ repository: filtered, only: ['drupal/*'] }
		]);
		expect((await repo.versions('v/p'))?.map((c) => c.version)).toEqual(['2.0.0', '1.0.0']);
		expect(seen).toEqual(['a:v/p', 'b:v/p']);
		expect(await repo.versions('v/none')).toBeNull();
	});

	it('applies glob patterns to names', () => {
		expect(globMatch('drupal/*', 'drupal/token')).toBe(true);
		expect(globMatch('drupal/*', 'symfony/console')).toBe(false);
		expect(globMatch('v/p.x', 'v/pax')).toBe(false);
	});
});

describe('repositoriesFromComposerJson', () => {
	it('skips each unsupported repository type and reads the rest', () => {
		for (const type of ['artifact', 'svn', 'hg', 'pear']) {
			const entries = repositoriesFromComposerJson(
				{ repositories: [{ type, url: 'https://example.org/x' }] },
				{ host: fakeHost({}).host, meter: meter() }
			);
			expect(entries.map((entry) => entry.repository.name)).toEqual([
				'https://repo.packagist.org'
			]);
		}
	});

	it('reads vcs, git and github repositories through vcsRepository', () => {
		const entries = repositoriesFromComposerJson(
			{
				repositories: {
					a: { type: 'vcs', url: 'https://git.example.test/acme/a.git' },
					b: { type: 'git', url: 'https://git.example.test/acme/b.git' },
					c: { type: 'github', url: 'https://github.com/acme/c.git' },
					'packagist.org': false
				}
			},
			{ host: fakeHost({}).host, meter: meter() }
		);
		expect(entries.map((entry) => entry.repository.name)).toEqual([
			'https://git.example.test/acme/a.git',
			'https://git.example.test/acme/b.git',
			'https://github.com/acme/c.git'
		]);
	});

	it('refuses a vcs repository whose URL is not https', () => {
		const error = thrown(() =>
			repositoriesFromComposerJson(
				{ repositories: [{ type: 'git', url: 'ssh://git@example.org/acme/a.git' }] },
				{ host: fakeHost({}).host, meter: meter() }
			)
		);
		expect(error).toMatchObject({ code: 'PolicyDenied' });
	});

	it('turns packagist.org off in both the array and object forms', () => {
		const deps = { host: fakeHost({}).host, meter: meter() };
		const url = 'https://packages.drupal.org/8';
		const object = repositoriesFromComposerJson(
			{ repositories: { drupal: { type: 'composer', url }, 'packagist.org': false } },
			deps
		);
		const array = repositoriesFromComposerJson(
			{ repositories: [{ type: 'composer', url }, { 'packagist.org': false }] },
			deps
		);
		expect(object).toHaveLength(1);
		expect(array).toHaveLength(1);
		expect(repositoriesFromComposerJson({}, deps)).toHaveLength(1);
	});

	it('refuses a path repository with no composer.json supplied and a non-https composer URL', () => {
		const deps = { host: fakeHost({}).host, meter: meter() };
		expect(
			thrown(() =>
				repositoriesFromComposerJson(
					{ repositories: [{ type: 'path', url: '/clone' }] },
					deps
				)
			)
		).toMatchObject({ code: 'Unsatisfiable' });
		expect(
			thrown(() =>
				repositoriesFromComposerJson(
					{ repositories: [{ type: 'composer', url: 'http://packages.example.org' }] },
					deps
				)
			)
		).toMatchObject({ code: 'PolicyDenied' });
	});

	it('builds the Varbase repository list in Composer order', async () => {
		const file = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site/composer.json';
		if (!existsSync(file)) return;
		const composerJson = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
		const { host } = fakeHost({});
		const entries: RepositoryEntry[] = repositoriesFromComposerJson(composerJson, {
			host,
			meter: meter(),
			paths: [{ url: '/clone', composerJson: { name: 'drupal/profile', version: '1.0.0' } }]
		});
		expect(entries).toHaveLength(3);
		expect(entries[0]?.repository.name).toBe('path');
		expect(entries[1]?.repository.name).toBe('https://packages.drupal.org/8');
		expect(entries[2]?.repository.name).toBe('https://repo.packagist.org');
		expect((await entries[0]!.repository.versions('drupal/profile'))?.[0]?.dist).toEqual({
			type: 'path',
			url: '/clone'
		});
	});
});

describe('repositoriesWithWarnings', () => {
	const types = ['svn', 'hg', 'perforce', 'fossil', 'pear', 'artifact'];

	it('skips each unsupported type and lists it with its type and URL', () => {
		const { repositories, skipped } = repositoriesWithWarnings(
			{
				repositories: [
					...types.map((type) => ({ type, url: `https://example.org/${type}` })),
					{ 'packagist.org': false }
				]
			},
			{ host: fakeHost({}).host, meter: meter() }
		);
		expect(repositories).toEqual([]);
		expect(skipped.map((entry) => entry.type)).toEqual(types);
		expect(skipped[0]).toMatchObject({ url: 'https://example.org/svn', type: 'svn' });
		expect(skipped[0]?.reason).toContain('svn');
	});

	it('leaves the URL unset for a skipped repository that names none', () => {
		const { skipped } = repositoriesWithWarnings(
			{ repositories: [{ type: 'hg' }, { 'packagist.org': false }] },
			{ host: fakeHost({}).host, meter: meter() }
		);
		expect(skipped).toHaveLength(1);
		expect(skipped[0]?.url).toBeUndefined();
	});

	it('still refuses a path repository with no composer.json', () => {
		const error = thrown(() =>
			repositoriesWithWarnings(
				{ repositories: [{ type: 'path', url: '/clone' }] },
				{ host: fakeHost({}).host, meter: meter() }
			)
		);
		expect(error).toMatchObject({ code: 'Unsatisfiable' });
	});

	it('has no warnings when no vcs repository is declared', () => {
		const { warnings } = repositoriesWithWarnings(
			{ repositories: [{ type: 'svn', url: 'https://example.org/x' }] },
			{ host: fakeHost({}).host, meter: meter() }
		);
		expect(warnings).toEqual([]);
	});

	it('drops the skipped repositories from the array form', () => {
		const entries = repositoriesFromComposerJson(
			{ repositories: [{ type: 'svn', url: 'https://example.org/x' }] },
			{ host: fakeHost({}).host, meter: meter() }
		);
		expect(entries.map((entry) => entry.repository.name)).toEqual([
			'https://repo.packagist.org'
		]);
	});
});

describe('repository candidate shape', () => {
	it('maps a path candidate with the Candidate field names', async () => {
		const repo = pathRepository([
			{
				composerJson: {
					name: 'vendor/x',
					version: '1.0.0',
					'require-dev': { 'vendor/t': '^1' }
				},
				url: '/x'
			}
		]);
		const [only] = (await repo.versions('vendor/x')) ?? [];
		expect(only?.requireDev).toEqual({ 'vendor/t': '^1' });
		expect(only?.raw).toMatchObject({ name: 'vendor/x', version: '1.0.0' });
	});
});

describe.skipIf(!hasGit)(
	'repositoriesWithWarnings collects the warnings of vcs repositories',
	() => {
		const remote = 'https://git.example.test/acme/widget.git';
		let dir: string;
		let server: ReceiveServer;

		beforeAll(async () => {
			dir = mkdtempSync(join(tmpdir(), 'buildsmith-registry-warn-'));
			const bare = join(dir, 'widget.git');
			const work = join(dir, 'work');
			git(dir, 'init', '-q', '-b', 'main', work);
			writeFileSync(join(work, 'composer.json'), '{"name": "acme/widget"}');
			git(work, 'add', '-A');
			git(work, 'commit', '-q', '-m', 'one');
			git(work, 'tag', 'v1.0.0');
			git(work, 'checkout', '-q', '-b', 'side');
			writeFileSync(
				join(work, 'composer.json'),
				'{\n  "name": "acme/widget",\n  "require": {"php": ">=8.1",}\n}'
			);
			git(work, 'commit', '-q', '-am', 'two');
			git(work, 'tag', 'v1.1.0');
			git(work, 'checkout', '-q', 'main');
			git(work, 'branch', '-q', '-D', 'side');
			git(dir, 'clone', '-q', '--bare', work, bare);
			server = await startReceiveServer(bare);
		});

		afterAll(async () => {
			await server?.close();
			rmSync(dir, { recursive: true, force: true });
		});

		it('gathers each repair as its vcs repository reads the ref', async () => {
			const fetchVia = (async (input: string | URL | Request, init: RequestInit = {}) =>
				globalThis.fetch(
					String(input).replace(/^https:\/\/[^/]+/, server.url),
					init
				)) as typeof fetch;
			const host = createMemoryHost({ fetch: fetchVia });
			const result = repositoriesWithWarnings(
				{ repositories: [{ type: 'vcs', url: remote }], 'packagist.org': false },
				{ host, meter: meter() }
			);
			expect(result.warnings).toEqual([]);
			await result.repositories[0]!.repository.versions('acme/widget');
			expect(result.warnings).toEqual([
				{
					url: remote,
					ref: 'refs/tags/v1.1.0',
					reason: 'line 3: removed a trailing comma before }',
					action: 'repaired'
				}
			]);
		});
	}
);
