import { npmMetadataUrl, npmRegistry, registryFor } from '@drupflare/buildsmith/npm';
import { describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { createMemoryBlobStore } from '../../src/storage/cas';
import { codeOf, rejectionOf } from './helpers';

it('builds npm metadata URLs for scoped and unscoped packages', () => {
	expect(npmMetadataUrl('jquery')).toBe('https://registry.npmjs.org/jquery');
	expect(npmMetadataUrl('@scope/name')).toBe('https://registry.npmjs.org/%40scope%2Fname');
	expect(() => npmMetadataUrl('../name')).toThrow(TypeError);
});

describe('npmMetadataUrl', () => {
	it('uses another registry and refuses names that are not packages', () => {
		expect(npmMetadataUrl('x', 'https://npm.example/')).toBe('https://npm.example/x');
		expect(() => npmMetadataUrl('../name')).toThrow(TypeError);
		expect(() => npmMetadataUrl('A b')).toThrow(TypeError);
	});
});

describe('registryFor', () => {
	it('prefers a scope entry, then registry, then the npmrc registry key, then npmjs', () => {
		const npmrc = {
			'@corp:registry': 'https://corp.example',
			registry: 'https://mirror.example'
		};
		expect(registryFor('@corp/x', { npmrc })).toBe('https://corp.example');
		expect(registryFor('@other/x', { npmrc })).toBe('https://mirror.example');
		expect(registryFor('x', { registry: 'https://explicit.example', npmrc })).toBe(
			'https://explicit.example'
		);
		expect(registryFor('x')).toBe('https://registry.npmjs.org');
	});
});

const DOC = {
	name: 'left-pad',
	'dist-tags': { latest: '1.3.0' },
	versions: {
		'1.0.0': {
			version: '1.0.0',
			dist: {
				tarball: 'https://registry.npmjs.org/left-pad/-/left-pad-1.0.0.tgz',
				shasum: 'a'.repeat(40)
			}
		},
		'1.3.0': {
			version: '1.3.0',
			dependencies: { dep: '^1' },
			optionalDependencies: { opt: '^2' },
			peerDependencies: { peer: '*' },
			peerDependenciesMeta: { peer: { optional: true } },
			os: ['linux'],
			cpu: 'x64',
			bin: 'cli.js',
			hasInstallScript: true,
			deprecated: 'old',
			dist: {
				tarball: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz',
				integrity: 'sha512-AAAA'
			}
		}
	}
};

function fakeRegistry(routes: Record<string, () => Response>) {
	const calls: { url: string; headers: Headers }[] = [];
	const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const call = { url: String(input), headers: new Headers(init?.headers) };
		calls.push(call);
		const reply = routes[call.url];
		return reply ? reply() : new Response('missing', { status: 404 });
	};
	return { calls, fetcher: fetcher as typeof fetch };
}

function registryOver(
	fetcher: typeof fetch,
	extra: Partial<Parameters<typeof npmRegistry>[0]> = {}
) {
	return npmRegistry({
		host: {
			fetch: fetcher,
			blobs: createMemoryBlobStore(),
			credentials: { lease: async () => null }
		},
		meter: new BudgetMeter(defaultBudget('latency')),
		...extra
	});
}

describe('npmRegistry', () => {
	it('asks for abbreviated metadata and reads versions, platform, bins and integrity', async () => {
		const { calls, fetcher } = fakeRegistry({
			'https://registry.npmjs.org/left-pad': () => Response.json(DOC)
		});
		const registry = registryOver(fetcher);
		const packument = await registry.packument('left-pad');
		expect(calls[0]?.headers.get('accept')).toBe('application/vnd.npm.install-v1+json');
		expect(packument?.distTags).toEqual({ latest: '1.3.0' });
		expect(packument?.versions['1.3.0']).toMatchObject({
			dependencies: { dep: '^1' },
			optionalDependencies: { opt: '^2' },
			peerDependencies: { peer: '*' },
			optionalPeers: ['peer'],
			os: ['linux'],
			cpu: ['x64'],
			bin: { 'left-pad': 'cli.js' },
			hasInstallScript: true,
			deprecated: 'old',
			integrity: 'sha512-AAAA'
		});
		// a legacy shasum becomes a sha1 integrity string
		expect(packument?.versions['1.0.0']?.integrity).toBe(
			`sha1-${btoa(String.fromCharCode(...new Uint8Array(20).fill(0xaa)))}`
		);
	});

	it('fetches each name once, answers null for an unknown package, and encodes scopes', async () => {
		const { calls, fetcher } = fakeRegistry({
			'https://registry.npmjs.org/left-pad': () => Response.json(DOC),
			'https://registry.npmjs.org/%40s%2Fn': () => Response.json({ ...DOC, name: '@s/n' })
		});
		const registry = registryOver(fetcher);
		await Promise.all([registry.packument('left-pad'), registry.packument('left-pad')]);
		await registry.packument('left-pad');
		expect(await registry.packument('nope')).toBeNull();
		expect((await registry.packument('@s/n'))?.name).toBe('@s/n');
		expect(calls.map((c) => c.url)).toEqual([
			'https://registry.npmjs.org/left-pad',
			'https://registry.npmjs.org/nope',
			'https://registry.npmjs.org/%40s%2Fn'
		]);
	});

	it('sends each host only its own lease and uses the scope registry from npmrc', async () => {
		const { calls, fetcher } = fakeRegistry({
			'https://corp.example/%40corp%2Fx': () => Response.json({ ...DOC, name: '@corp/x' }),
			'https://registry.npmjs.org/left-pad': () => Response.json(DOC)
		});
		const registry = registryOver(fetcher, {
			npmrc: {
				'@corp:registry': 'https://corp.example/',
				'//corp.example/:_authToken': 'in-file-token'
			},
			host: {
				fetch: fetcher,
				blobs: createMemoryBlobStore(),
				credentials: {
					lease: async ({ host }) =>
						host === 'corp.example' ? { scheme: 'bearer', value: 'leased' } : null
				}
			}
		});
		await registry.packument('@corp/x');
		await registry.packument('left-pad');
		expect(calls[0]?.headers.get('authorization')).toBe('Bearer leased');
		expect(calls[1]?.headers.get('authorization')).toBeNull();
		expect(calls.flatMap((c) => [...c.headers.values()]).join(' ')).not.toContain(
			'in-file-token'
		);
	});

	it('refuses private hosts, http and oversize or malformed documents', async () => {
		const { fetcher } = fakeRegistry({
			'https://registry.npmjs.org/big': () => Response.json(DOC),
			'https://registry.npmjs.org/bad': () => new Response('not json'),
			'https://registry.npmjs.org/empty': () => Response.json({ name: 'empty' })
		});
		const policy = await rejectionOf(
			registryOver(fetcher, { registry: 'http://registry.example.com' }).packument('x')
		);
		expect(codeOf(policy)).toBe('PolicyDenied');
		const local = await rejectionOf(
			registryOver(fetcher, { registry: 'https://localhost' }).packument('x')
		);
		expect(codeOf(local)).toBe('PolicyDenied');
		expect(
			codeOf(
				await rejectionOf(registryOver(fetcher, { maxDocumentBytes: 10 }).packument('big'))
			)
		).toBe('BudgetExhausted');
		expect(codeOf(await rejectionOf(registryOver(fetcher).packument('bad')))).toBe(
			'NetworkFailure'
		);
		expect(codeOf(await rejectionOf(registryOver(fetcher).packument('empty')))).toBe(
			'NetworkFailure'
		);
	});

	it('retries a name after a failure instead of remembering it', async () => {
		let attempts = 0;
		const { fetcher } = fakeRegistry({
			'https://registry.npmjs.org/flaky': () =>
				++attempts === 1 ? new Response('no', { status: 503 }) : Response.json(DOC)
		});
		const registry = registryOver(fetcher);
		expect(codeOf(await rejectionOf(registry.packument('flaky')))).toBe('NetworkFailure');
		expect((await registry.packument('flaky'))?.name).toBe('flaky');
	});
});
