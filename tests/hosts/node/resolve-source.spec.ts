import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { Host, TreeEntry } from '../../../src/core/types';
import { fetchTree } from '../../../src/git/fetch';
import {
	bunPatchFiles,
	checkoutSource,
	hydrateWorker,
	isDirSpec,
	parseSourceSpec,
	restoreArtifacts
} from '../../../src/hosts/node/resolve-source';
import { patchPackageSet } from '../../../src/patches/patch-package';
import { createMemoryBlobStore, putBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';
import { hasGit, serve, smartAdvertisement } from '../../utils/git';
import { git, makeTreeRepo } from '../../utils/tree-repo';

const encoder = new TextEncoder();
const dirs: string[] = [];

function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), 'resolve-source-'));
	dirs.push(dir);
	return dir;
}

function sha256(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

function hostWith(fetch: typeof globalThis.fetch = globalThis.fetch) {
	const blobs = createMemoryBlobStore();
	const host: Pick<Host, 'fetch' | 'blobs' | 'credentials'> = {
		fetch,
		blobs,
		credentials: { lease: async () => null }
	};
	return host;
}

/** A fetch result for `files`, shaped as fetchTree returns it. */
async function fetchedTree(
	host: Pick<Host, 'blobs'>,
	commit: string,
	files: Record<string, string>
) {
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		const bytes = encoder.encode(text);
		entries.push({
			path,
			mode: '100644',
			size: bytes.byteLength,
			digest: await putBytes(host.blobs, bytes)
		});
	}
	return {
		commit,
		tree: `${commit}-tree`,
		manifest: await buildManifest(entries),
		trees: new Map(),
		stats: {
			protocol: 2,
			objects: 0,
			blobsStored: entries.length,
			blobsSkipped: 0,
			requests: 1,
			filtered: false,
			blobsRequested: 0,
			fallbacks: 0,
			history: false
		}
	};
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseSourceSpec', () => {
	it('reads owner/name#ref and a repository URL', () => {
		expect(parseSourceSpec('drupflare/worker#v1.0.5')).toEqual({
			kind: 'git',
			remote: 'https://github.com/drupflare/worker',
			ref: 'v1.0.5'
		});
		expect(parseSourceSpec('https://git.example.test/a/b.git#abc123')).toEqual({
			kind: 'git',
			remote: 'https://git.example.test/a/b.git',
			ref: 'abc123'
		});
	});

	it('reads a bare ref on the default repository of its input', () => {
		expect(parseSourceSpec('master', 'worker')).toEqual({
			kind: 'git',
			remote: 'https://github.com/drupflare/worker',
			ref: 'master'
		});
	});

	it('refuses a bare ref with no input, an empty ref and a name that is neither', () => {
		expect(() => parseSourceSpec('master')).toThrow('neither a directory nor a ref');
		expect(() => parseSourceSpec('drupflare/worker#')).toThrow('names no ref');
		expect(() => parseSourceSpec('not a spec#x')).toThrow('cannot read');
	});

	it('reads a path as a directory, whether or not it exists', () => {
		expect(parseSourceSpec('/rig/run')).toEqual({ kind: 'dir', path: '/rig/run' });
		expect(isDirSpec('./worker')).toBe(true);
		expect(isDirSpec('drupflare/worker#v1')).toBe(false);
	});
});

describe('checkoutSource', () => {
	it('publishes a fetched tree under its commit and reuses it', async () => {
		const cache = tmp();
		const host = hostWith();
		const fetched = await fetchedTree(host, 'a'.repeat(40), { 'composer.json': '{}' });
		const fetchTreeStub = vi.fn(async () => fetched);
		const options = {
			cache,
			host,
			input: 'worker' as const,
			fetchTree: fetchTreeStub as unknown as typeof fetchTree
		};

		const first = await checkoutSource('v1.0.5', options);
		expect(first).toEqual({
			dir: join(cache, 'checkouts', 'a'.repeat(40)),
			commit: 'a'.repeat(40),
			reused: false
		});
		expect(readFileSync(join(first.dir, 'composer.json'), 'utf8')).toBe('{}');

		const second = await checkoutSource('v1.0.5', options);
		expect(second.reused).toBe(true);
		expect(second.dir).toBe(first.dir);
		expect(fetchTreeStub).toHaveBeenCalledWith(
			expect.objectContaining({
				remote: 'https://github.com/drupflare/worker',
				ref: 'v1.0.5'
			})
		);
	});

	it('publishes nothing when hydrate fails', async () => {
		const cache = tmp();
		const host = hostWith();
		const fetched = await fetchedTree(host, 'b'.repeat(40), { 'a.txt': 'x' });
		await expect(
			checkoutSource('main', {
				cache,
				host,
				input: 'worker',
				fetchTree: (async () => fetched) as unknown as typeof fetchTree,
				hydrate: async () => {
					throw new Error('interpreter missing');
				}
			})
		).rejects.toThrow('interpreter missing');
		expect(existsSync(join(cache, 'checkouts', 'b'.repeat(40)))).toBe(false);
		expect(readdirSync(join(cache, 'checkouts'))).toEqual([]);
	});

	it('returns a local directory as it is', async () => {
		const dir = tmp();
		await expect(checkoutSource(dir, { cache: tmp(), host: hostWith() })).resolves.toEqual({
			dir,
			reused: true
		});
		await expect(
			checkoutSource(join(dir, 'missing'), { cache: tmp(), host: hostWith() })
		).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});
});

describe('bunPatchFiles', () => {
	it('names each patched dependency as the npm install reads it', async () => {
		const dir = tmp();
		mkdirSync(join(dir, 'patches'));
		const diff = '--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-a\n+b\n';
		writeFileSync(join(dir, 'patches/x.patch'), diff);
		writeFileSync(
			join(dir, 'package.json'),
			JSON.stringify({ patchedDependencies: { '@scope/pkg@1.2.3': 'patches/x.patch' } })
		);
		const files = await bunPatchFiles(dir);
		expect(files).toEqual([{ fileName: '@scope+pkg+1.2.3.patch', text: diff }]);
		expect([...patchPackageSet(files).set.keys()]).toEqual(['@scope/pkg']);
	});
});

describe('hydrateWorker', () => {
	it('restores nothing for a checkout without an interpreter lock, and fails a restore that cannot fetch', async () => {
		const dir = tmp();
		await restoreArtifacts(dir);
		writeFileSync(
			join(dir, 'interp.lock.json'),
			JSON.stringify({
				variant: 'long64',
				files: [{ path: '.interp/a.mjs', bytes: 1, sha256: '0'.repeat(64) }]
			})
		);
		vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
		await expect(restoreArtifacts(dir)).rejects.toMatchObject({ code: 'NetworkFailure' });
		vi.unstubAllGlobals();
	});

	it('lays an override package over the files already in node_modules', async () => {
		const dep = tmp();
		writeFileSync(join(dep, 'package.json'), '{"name":"@x/pkg"}');
		const dir = tmp();
		mkdirSync(join(dir, 'node_modules/@x/pkg'), { recursive: true });
		writeFileSync(join(dir, 'node_modules/@x/pkg/stale.js'), 'old');
		await hydrateWorker(dir, { host: hostWith(), overrides: { '@x/pkg': dep } });
		expect(readFileSync(join(dir, 'node_modules/@x/pkg/package.json'), 'utf8')).toBe(
			'{"name":"@x/pkg"}'
		);
		expect(existsSync(join(dir, 'node_modules/@x/pkg/stale.js'))).toBe(false);
	});
});

describe.skipIf(!hasGit)('fetchTree against a real repository', () => {
	function serverFetch(dir: string): typeof globalThis.fetch {
		return (async (input: string | URL | Request, init: RequestInit = {}) => {
			const url = String(input);
			const version = new Headers(init.headers).get('git-protocol') === 'version=2' ? 2 : 0;
			if (url.endsWith('/info/refs?service=git-upload-pack'))
				return new Response(smartAdvertisement(dir, version));
			if (url.endsWith('/git-upload-pack'))
				return new Response(serve(dir, init.body as Uint8Array, version));
			return new Response('missing', { status: 404 });
		}) as typeof globalThis.fetch;
	}

	it('resolves an annotated tag, a lightweight tag and a short commit ID', async () => {
		const repo = makeTreeRepo();
		try {
			git(repo.dir, 'tag', '-a', 'v9.9.9', '-m', 'release');
			git(repo.dir, 'tag', 'v9.9.8');
			const remote = 'https://git.example.test/owner/repo.git';
			const host = hostWith(serverFetch(repo.dir));
			const meter = () => new BudgetMeter(defaultBudget('latency'));
			for (const ref of ['v9.9.9', 'v9.9.8', repo.commit.slice(0, 8)]) {
				const fetched = await fetchTree({ remote, ref, host, meter: meter() });
				expect(fetched.commit).toBe(repo.commit);
			}
		} finally {
			repo.cleanup();
		}
	});
});
