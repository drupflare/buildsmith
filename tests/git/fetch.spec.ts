import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { digestOf } from '../../src/core/hash';
import type { Host } from '../../src/core/types';
import { fetchTree, type FetchTreeOptions } from '../../src/git/fetch';
import { encodePacket } from '../../src/git/pktline';
import {
	assertLinksStayInside,
	linkEscapes,
	parseCommitObject,
	parseTreeObject,
	PathFilter
} from '../../src/git/trees';
import { createMemoryHost } from '../../src/hosts/memory';
import { readBytes } from '../../src/storage/cas';
import { hasGit, serve, smartAdvertisement } from '../utils/git';
import { git, makeTreeRepo, type TreeRepo } from '../utils/tree-repo';

const remote = 'https://git.example.test/owner/repo.git';

/** A fake fetch that answers like smart HTTP in front of a local repository, counting calls. */
function serverFetch(dir: string, calls: string[]): typeof fetch {
	return (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = String(input);
		const version = new Headers(init.headers).get('git-protocol') === 'version=2' ? 2 : 0;
		calls.push(url);
		if (url.endsWith('/info/refs?service=git-upload-pack'))
			return new Response(smartAdvertisement(dir, version));
		if (url.endsWith('/git-upload-pack'))
			return new Response(serve(dir, init.body as Uint8Array, version));
		return new Response('missing', { status: 404 });
	}) as typeof fetch;
}

const text = (bytes: Uint8Array | null) =>
	new TextDecoder('latin1').decode(bytes ?? new Uint8Array());

describe.skipIf(!hasGit)('fetchTree limits and delta chains', () => {
	it('spends every response byte on the transfer counter', async () => {
		const repo = makeTreeRepo();
		try {
			let sent = 0;
			const counting = (async (input: string | URL | Request, init?: RequestInit) => {
				const response = await serverFetch(repo.dir, [])(input, init);
				const bytes = new Uint8Array(await response.arrayBuffer());
				sent += bytes.length;
				return new Response(bytes, { status: response.status });
			}) as typeof fetch;
			const host = createMemoryHost({ fetch: counting }) as Host;
			const meter = new BudgetMeter(defaultBudget());
			await fetchTree({ remote, ref: 'main', host, meter });
			expect(sent).toBeGreaterThan(0);
			expect(meter.used.transfer).toBe(sent);
		} finally {
			repo.cleanup();
		}
	});

	it('refuses with BudgetExhausted once the transfer cap is passed', async () => {
		const repo = makeTreeRepo();
		try {
			const host = createMemoryHost({ fetch: serverFetch(repo.dir, []) }) as Host;
			const cap = 64;
			const meter = new BudgetMeter({ ...defaultBudget(), maxTransferBytes: cap });
			await expect(fetchTree({ remote, ref: 'main', host, meter })).rejects.toMatchObject({
				code: 'BudgetExhausted'
			});
			expect(meter.used.transfer).toBeLessThanOrEqual(cap);
		} finally {
			repo.cleanup();
		}
	});

	it('fetches past an unwanted blob over maxObjectBytes and never stores it', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-big-'));
		try {
			git(dir, 'init', '-q', '-b', 'main');
			const payload = randomBytes(512 * 1024);
			writeFileSync(join(dir, 'keep.txt'), 'kept\n');
			writeFileSync(join(dir, 'big.bin'), payload);
			git(dir, 'add', '-A');
			git(dir, 'commit', '-q', '-m', 'big');
			const host = createMemoryHost({ fetch: serverFetch(dir, []) }) as Host;
			const meter = new BudgetMeter(defaultBudget());
			const got = await fetchTree({
				remote,
				ref: 'main',
				host,
				meter,
				paths: ['keep.txt'],
				maxObjectBytes: 256 * 1024
			});
			expect(got.manifest.entries.map((entry) => entry.path)).toEqual(['keep.txt']);
			expect(await host.blobs.has(digestOf('sha256', payload))).toBe(false);
			expect(meter.used.transfer).toBeGreaterThan(payload.length);

			await expect(
				fetchTree({
					remote,
					ref: 'main',
					host,
					meter: new BudgetMeter(defaultBudget()),
					maxObjectBytes: 256 * 1024
				})
			).rejects.toMatchObject({ code: 'BudgetExhausted' });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('resolves every blob of a native delta chain through a tiny base cache', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-chain-'));
		try {
			git(dir, 'init', '-q', '-b', 'main');
			const body = Array.from({ length: 600 }, (_, i) => `line ${i} shared text\n`).join('');
			for (let i = 0; i < 40; i++) writeFileSync(join(dir, `f${i}.txt`), `${i}\n${body}`);
			git(dir, 'add', '-A');
			git(dir, 'commit', '-q', '-m', 'many');
			git(dir, 'repack', '-adf', '--depth=50', '--window=250');
			const host = createMemoryHost({ fetch: serverFetch(dir, []) }) as Host;
			const got = await fetchTree({
				remote,
				ref: 'main',
				host,
				meter: new BudgetMeter(defaultBudget()),
				baseCacheBytes: 1024
			});
			expect(got.manifest.entries.length).toBe(40);
			for (const entry of got.manifest.entries) {
				const native = execFileSync('git', ['cat-file', 'blob', `HEAD:${entry.path}`], {
					cwd: dir
				});
				const stored = await readBytes(host.blobs, entry.digest!);
				expect(Buffer.from(stored!).equals(native)).toBe(true);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe.skipIf(!hasGit)('fetchTree with paths against a filtering server', () => {
	let dir: string;
	let commit: string;
	const big = randomBytes(600 * 1024);

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'buildsmith-filter-'));
		git(dir, 'init', '-q', '-b', 'main');
		mkdirSync(join(dir, 'src'));
		writeFileSync(join(dir, 'src', 'one.txt'), 'one\n');
		writeFileSync(join(dir, 'data.bin'), big);
		git(dir, 'add', '-A');
		git(dir, 'commit', '-q', '-m', 'filtered');
		commit = git(dir, 'rev-parse', 'HEAD');
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	function configure(allowFilter: boolean, allowAnySha1: boolean): void {
		git(dir, 'config', 'uploadpack.allowFilter', String(allowFilter));
		git(dir, 'config', 'uploadpack.allowAnySHA1InWant', String(allowAnySha1));
	}

	function hostFor(calls: string[] = []): Host {
		return createMemoryHost({ fetch: serverFetch(dir, calls) }) as Host;
	}

	it('moves only the commit, the trees and the wanted blob for a one-file path', async () => {
		configure(true, true);
		const full = new BudgetMeter(defaultBudget());
		await fetchTree({ remote, ref: 'main', host: hostFor(), meter: full });

		const host = hostFor();
		const meter = new BudgetMeter(defaultBudget());
		const got = await fetchTree({ remote, ref: 'main', host, meter, paths: ['src/one.txt'] });
		expect(got.stats).toMatchObject({ filtered: true, blobsRequested: 1, fallbacks: 0 });
		expect(meter.used.transfer).toBeLessThan(full.used.transfer / 10);

		const entry = got.manifest.entries.find((e) => e.path === 'src/one.txt')!;
		const native = execFileSync('git', ['cat-file', 'blob', 'main:src/one.txt'], { cwd: dir });
		expect(Buffer.from((await readBytes(host.blobs, entry.digest!))!).equals(native)).toBe(
			true
		);
		expect(await host.blobs.has(digestOf('sha256', big))).toBe(false);
	});

	it('makes one fetch request for paths: [] and requests no blob', async () => {
		configure(true, true);
		const calls: string[] = [];
		const got = await fetchTree({
			remote,
			ref: commit,
			host: hostFor(calls),
			meter: new BudgetMeter(defaultBudget()),
			paths: []
		});
		expect(calls.filter((url) => url.endsWith('/git-upload-pack'))).toHaveLength(1);
		expect(got.stats).toMatchObject({
			filtered: true,
			blobsRequested: 0,
			blobsStored: 0,
			fallbacks: 0,
			requests: 2
		});
		expect(got.manifest.entries).toEqual([]);
	});

	it('takes the full fetch when the server does not advertise filter', async () => {
		configure(false, true);
		const meter = new BudgetMeter(defaultBudget());
		const got = await fetchTree({
			remote,
			ref: 'main',
			host: hostFor(),
			meter,
			paths: ['src/one.txt']
		});
		expect(got.stats).toMatchObject({ filtered: false, blobsRequested: 0, fallbacks: 0 });
		expect(meter.used.transfer).toBeGreaterThan(big.length);
		expect(got.manifest.entries.map((e) => e.path)).toEqual(['src/one.txt']);
	});

	it('falls back to the full fetch when the server refuses a want by ID', async () => {
		// stock upload-pack serves a blob by ID over v2, so a refusing server is simulated here
		configure(true, true);
		const real = serverFetch(dir, []);
		const refusing = (async (input: string | URL | Request, init: RequestInit = {}) => {
			const body =
				init.body instanceof Uint8Array ? Buffer.from(init.body).toString('latin1') : '';
			if (
				String(input).endsWith('/git-upload-pack') &&
				body.includes('want ') &&
				!body.includes(`want ${commit}`)
			) {
				return new Response(encodePacket('ERR upload-pack: not our ref\n'));
			}
			return real(input, init);
		}) as typeof fetch;
		const got = await fetchTree({
			remote,
			ref: 'main',
			host: createMemoryHost({ fetch: refusing }) as Host,
			meter: new BudgetMeter(defaultBudget()),
			paths: ['src/one.txt']
		});
		expect(got.stats).toMatchObject({ filtered: false, blobsRequested: 0, fallbacks: 1 });
		expect(got.manifest.entries.map((e) => e.path)).toEqual(['src/one.txt']);
	});
});

describe.skipIf(!hasGit)('fetchTree against a real repository', () => {
	let repo: TreeRepo;
	beforeAll(() => {
		repo = makeTreeRepo();
	});
	afterAll(() => repo.cleanup());

	function setup(calls: string[] = []) {
		const host = createMemoryHost({ fetch: serverFetch(repo.dir, calls) });
		return { host: host as Host, meter: new BudgetMeter(defaultBudget()) };
	}

	it('returns every file, mode, link and gitlink of the commit, and stores the contents', async () => {
		const calls: string[] = [];
		const { host, meter } = setup(calls);
		const got = await fetchTree({ remote, ref: 'main', host, meter });
		expect(got.commit).toBe(repo.commit);
		const listed = git(repo.dir, 'ls-tree', '-r', 'HEAD')
			.split('\n')
			.map((line) => {
				const [meta, path] = line.split('\t') as [string, string];
				return { path, mode: meta.split(' ')[0]!.replace(/^0+/, '') };
			});
		expect(got.manifest.entries.map((e) => [e.path, e.mode.replace(/^0+/, '')])).toEqual(
			listed.map((l) => [l.path, l.mode]).sort(([a], [b]) => (a! < b! ? -1 : 1))
		);
		for (const [path, content] of Object.entries(repo.files)) {
			const entry = got.manifest.entries.find((e) => e.path === path)!;
			expect(text(await readBytes(host.blobs, entry.digest!))).toBe(content);
		}
		expect(got.manifest.entries.find((e) => e.path === 'link')).toMatchObject({
			mode: '120000',
			target: 'README.md'
		});
		expect(got.manifest.entries.find((e) => e.path === 'sub')).toMatchObject({
			mode: '160000',
			commit: 'c'.repeat(40)
		});
		expect(got.manifest.entries.find((e) => e.path === 'bin/run.sh')?.mode).toBe('100755');
		// capability discovery, ls-refs and the fetch itself
		expect(got.stats).toMatchObject({ protocol: 2, requests: 3 });
	});

	it('works over protocol v0 and resolves tags, HEAD and a commit ID', async () => {
		for (const [ref, version] of [
			['main', 0],
			['v1', 0],
			['HEAD', 0],
			[repo.commit, 0],
			['v1', 2],
			['HEAD', 2]
		] as const) {
			const { host, meter } = setup();
			const got = await fetchTree({ remote, ref, host, meter, version });
			expect(got.commit).toBe(repo.commit);
			expect(got.stats.protocol).toBe(version);
		}
	});

	it('keeps only the paths asked for', async () => {
		const { host, meter } = setup();
		const got = await fetchTree({ remote, ref: 'main', host, meter, paths: ['src'] });
		expect(got.manifest.entries.map((e) => e.path)).toEqual(['src/a.php', 'src/lib/b.php']);
		const single = await fetchTree({
			remote,
			ref: 'main',
			host,
			meter: new BudgetMeter(defaultBudget()),
			paths: ['vendor/x/big.txt']
		});
		expect(single.manifest.entries).toHaveLength(1);
	});

	it('refuses a checkout holding a symlink that points outside it', async () => {
		const evil = makeTreeRepo({ links: { escape: '../../etc/passwd' } });
		try {
			const host = createMemoryHost({ fetch: serverFetch(evil.dir, []) }) as Host;
			await expect(
				fetchTree({ remote, ref: 'main', host, meter: new BudgetMeter(defaultBudget()) })
			).rejects.toMatchObject({ code: 'PolicyDenied' });
		} finally {
			evil.cleanup();
		}
	});

	it('fails with Unsatisfiable for a ref the remote does not have', async () => {
		const { host, meter } = setup();
		await expect(fetchTree({ remote, ref: 'nope', host, meter })).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});

	it('refuses a remote the host policy does not allow, before any request', async () => {
		const calls: string[] = [];
		const { host, meter } = setup(calls);
		await expect(
			fetchTree({ remote, ref: 'main', host, meter, allowRemote: () => false })
		).rejects.toMatchObject({ code: 'PolicyDenied' });
		expect(calls).toEqual([]);
	});

	it('refuses internal targets under the default policy, before any request', async () => {
		const calls: string[] = [];
		const { host, meter } = setup(calls);
		for (const target of [
			'https://127.0.0.1/r.git',
			'https://localhost/r.git',
			'http://github.com/r.git'
		]) {
			await expect(
				fetchTree({ remote: target, ref: 'main', host, meter })
			).rejects.toMatchObject({ code: 'PolicyDenied' });
		}
		expect(calls).toEqual([]);
	});

	it('stops with BudgetExhausted when the request budget is too small', async () => {
		const { host } = setup();
		const meter = new BudgetMeter({ ...defaultBudget(), maxRequests: 1 });
		await expect(fetchTree({ remote, ref: 'main', host, meter })).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
	});
});

describe.skipIf(!hasGit)('fetchTree redirects and commit IDs that are not tips', () => {
	let repo: TreeRepo;
	let hidden: string;
	beforeAll(() => {
		repo = makeTreeRepo();
		// an ancestor of the new main that no ref names, so upload-pack refuses a want for it over v0
		hidden = git(repo.dir, 'commit-tree', 'HEAD^{tree}', '-m', 'hidden');
		repo.commit = git(repo.dir, 'commit-tree', 'HEAD^{tree}', '-p', hidden, '-m', 'top');
		git(repo.dir, 'update-ref', 'refs/heads/main', repo.commit);
	});
	afterAll(() => repo.cleanup());

	const hostFor = (send: typeof fetch) => createMemoryHost({ fetch: send }) as Host;

	// stock stateless upload-pack serves any commit a tip reaches, so a server that refuses one is simulated
	function refusing(dir: string, id: string): typeof fetch {
		const real = serverFetch(dir, []);
		return (async (input: string | URL | Request, init: RequestInit = {}) => {
			const body =
				init.body instanceof Uint8Array ? Buffer.from(init.body).toString('latin1') : '';
			if (String(input).endsWith('/git-upload-pack') && body.includes(`want ${id}`))
				return new Response(encodePacket(`ERR upload-pack: not our ref ${id}\n`));
			return real(input, init);
		}) as typeof fetch;
	}

	it('follows a redirect on discovery and fetches from the redirected base', async () => {
		const calls: string[] = [];
		const real = serverFetch(repo.dir, calls);
		const mirror = `https://mirror.example.test/owner/repo.git`;
		const moved = (async (input: string | URL | Request, init: RequestInit = {}) => {
			if (String(input) === `${remote}/info/refs?service=git-upload-pack`)
				return new Response(null, {
					status: 301,
					headers: { location: `${mirror}/info/refs?service=git-upload-pack` }
				});
			return real(String(input).replace(remote, mirror), init);
		}) as typeof fetch;
		const got = await fetchTree({
			remote,
			ref: 'main',
			host: hostFor(moved),
			meter: new BudgetMeter(defaultBudget())
		});
		expect(got.commit).toBe(repo.commit);
		expect(calls.every((url) => url.startsWith(mirror))).toBe(true);
	});

	it('fetches a full commit ID that is not a tip, and says it took the history path', async () => {
		const got = await fetchTree({
			remote,
			ref: hidden,
			version: 0,
			host: hostFor(refusing(repo.dir, hidden)),
			meter: new BudgetMeter(defaultBudget())
		});
		expect(got.commit).toBe(hidden);
		expect(got.tree).toBe(git(repo.dir, 'rev-parse', `${hidden}^{tree}`));
		expect(got.stats).toMatchObject({ history: true });
		expect(got.manifest.entries.map((e) => e.path)).toContain('README.md');
	});

	it('resolves a short prefix among the commits of the advertised history', async () => {
		const got = await fetchTree({
			remote,
			ref: hidden.slice(0, 8),
			version: 0,
			host: hostFor(serverFetch(repo.dir, [])),
			meter: new BudgetMeter(defaultBudget())
		});
		expect(got.commit).toBe(hidden);
	});

	it('takes the history path tree-first, with the blobs by ID, when the server filters', async () => {
		git(repo.dir, 'config', 'uploadpack.allowFilter', 'true');
		git(repo.dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
		try {
			const got = await fetchTree({
				remote,
				ref: hidden.slice(0, 8),
				host: hostFor(serverFetch(repo.dir, [])),
				meter: new BudgetMeter(defaultBudget())
			});
			expect(got.commit).toBe(hidden);
			expect(got.stats).toMatchObject({ protocol: 2, history: true, filtered: true });
			expect(got.stats.blobsRequested).toBeGreaterThan(0);
			expect(got.manifest.entries.map((e) => e.path)).toContain('README.md');
		} finally {
			git(repo.dir, 'config', '--unset', 'uploadpack.allowFilter');
			git(repo.dir, 'config', '--unset', 'uploadpack.allowAnySHA1InWant');
		}
	});

	it('fails with Unsatisfiable naming a prefix that matches no commit', async () => {
		await expect(
			fetchTree({
				remote,
				ref: 'c0ffee00',
				version: 0,
				host: hostFor(serverFetch(repo.dir, [])),
				meter: new BudgetMeter(defaultBudget())
			})
		).rejects.toMatchObject({
			code: 'Unsatisfiable',
			message: expect.stringContaining('c0ffee00')
		});
	});

	it('fails with Unsatisfiable naming a prefix that matches two commits', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-chain-'));
		try {
			git(dir, 'init', '-q', '-b', 'main');
			// fixed dates and messages keep the IDs, and so the collision, the same on every run
			let stream = '';
			for (let i = 1; i <= 1500; i++) {
				const message = `c${i}\n`;
				stream +=
					`commit refs/heads/main\nmark :${i}\n` +
					`author t <t@e.test> 1700000000 +0000\ncommitter t <t@e.test> 1700000000 +0000\n` +
					`data ${message.length}\n${message}`;
				if (i > 1) stream += `from :${i - 1}\n`;
				stream += '\n';
			}
			execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: stream });
			const seen = new Map<string, string>();
			let clash: string | undefined;
			for (const id of git(dir, 'rev-list', 'main').split('\n')) {
				const prefix = id.slice(0, 4);
				if (seen.has(prefix)) {
					clash = prefix;
					break;
				}
				seen.set(prefix, id);
			}
			expect(clash, 'the chain holds two commits with one 4-character prefix').toBeDefined();
			await expect(
				fetchTree({
					remote,
					ref: clash!,
					version: 0,
					host: hostFor(serverFetch(dir, [])),
					meter: new BudgetMeter(defaultBudget())
				})
			).rejects.toMatchObject({
				code: 'Unsatisfiable',
				message: expect.stringContaining(clash!)
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('tree parsing', () => {
	const entry = (mode: string, name: string) =>
		new Uint8Array([
			...new TextEncoder().encode(`${mode} ${name}\0`),
			...new Uint8Array(20).fill(1)
		]);

	it('reads entries and refuses names that could escape or hide a .git directory', () => {
		expect(parseTreeObject(entry('100644', 'a.txt'))).toEqual([
			{ mode: '100644', name: 'a.txt', oid: '01'.repeat(20) }
		]);
		for (const name of ['.git', '.GIT', '..', '.', 'a/b', 'a\\b']) {
			expect(() => parseTreeObject(entry('40000', name))).toThrow(/not allowed/);
		}
		expect(() => parseTreeObject(entry('100000', 'x'))).toThrow(/unknown mode/);
		expect(() => parseTreeObject(entry('100644', 'x').subarray(0, 12))).toThrow(/truncated/);
	});

	it('refuses a tree that names one entry twice', () => {
		const twice = new Uint8Array([...entry('100644', 'a'), ...entry('100644', 'a')]);
		expect(() => parseTreeObject(twice)).toThrow(/twice/);
	});

	it('tells links that stay inside the checkout from links that leave it', () => {
		expect(linkEscapes('dir/link', '../README.md')).toBe(false);
		expect(linkEscapes('link', 'sub/file')).toBe(false);
		expect(linkEscapes('a/b/link', '../../x')).toBe(false);
		for (const target of ['', '/etc/passwd', '../x', 'a/../../x', 'C:\\x', 'a\\b']) {
			expect(linkEscapes('link', target)).toBe(true);
		}
		expect(linkEscapes('a/link', '../../x')).toBe(true);
	});

	it('follows link chains and refuses one that reaches above the root', () => {
		const link = (path: string, target: string) => ({ path, mode: '120000', target });
		// dir/up resolves to the root, so reaching through it and one level up leaves the tree
		expect(() => assertLinksStayInside([link('dir/up', '..'), link('l', 'dir/up/..')])).toThrow(
			/outside/
		);
		expect(() =>
			assertLinksStayInside([link('a', 'b'), link('b', 'c'), link('c', 'README.md')])
		).not.toThrow();
		expect(() => assertLinksStayInside([link('a', 'b'), link('b', 'a')])).toThrow(/loops/);
		expect(() =>
			assertLinksStayInside([link('dir/up', '..'), link('l', 'dir/up/other')])
		).not.toThrow();
	});

	it('reads the tree and parents of a commit', () => {
		const data = new TextEncoder().encode(
			`tree ${'a'.repeat(40)}\nparent ${'b'.repeat(40)}\nauthor x\n\nmessage`
		);
		expect(parseCommitObject(data)).toEqual({
			tree: 'a'.repeat(40),
			parents: ['b'.repeat(40)]
		});
		expect(() => parseCommitObject(new TextEncoder().encode('author x\n\nm'))).toThrow();
	});

	it('matches files under a prefix and the directories that lead to it', () => {
		const filter = new PathFilter(['src/lib', 'README.md']);
		expect(filter.keeps('src/lib/b.php')).toBe(true);
		expect(filter.keeps('src/a.php')).toBe(false);
		expect(filter.reaches('src')).toBe(true);
		expect(filter.reaches('docs')).toBe(false);
		expect(() => new PathFilter(['../x'])).toThrow(TypeError);
	});
});

describe.skipIf(!hasGit)('fetchTree blob shares', () => {
	function shareRepo(): string {
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-share-'));
		git(dir, 'init', '-q', '-b', 'main');
		for (let i = 0; i < 9; i++) {
			mkdirSync(join(dir, `d${i % 3}`), { recursive: true });
			writeFileSync(join(dir, `d${i % 3}`, `f${i}.txt`), `file ${i}\n`);
		}
		writeFileSync(join(dir, 'd0', '.gitattributes'), '# empty\n');
		git(dir, 'add', '-A');
		git(dir, 'commit', '-q', '-m', 'shares');
		git(dir, 'config', 'uploadpack.allowFilter', 'true');
		return dir;
	}

	const share = (dir: string, blobShare: FetchTreeOptions['blobShare'], version?: 0 | 2) =>
		fetchTree({
			remote,
			ref: 'main',
			host: createMemoryHost({ fetch: serverFetch(dir, []) }) as Host,
			meter: new BudgetMeter(defaultBudget()),
			blobShare,
			version
		});

	it('splits the blobs into shares that are disjoint and together complete', async () => {
		const dir = shareRepo();
		try {
			const whole = await share(dir, undefined);
			const parts = await Promise.all(
				[0, 1, 2].map((index) => share(dir, { index, shards: 3 }))
			);
			const paths = parts.flatMap((part) => part.manifest.entries.map((entry) => entry.path));
			expect(paths.sort()).toEqual(whole.manifest.entries.map((entry) => entry.path).sort());
			expect(new Set(paths).size).toBe(paths.length);
			for (const part of parts) expect(part.manifest.entries.length).toBeGreaterThan(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('fetches the pinned paths in every share', async () => {
		const dir = shareRepo();
		try {
			const always = (path: string) => path.endsWith('.gitattributes');
			const parts = await Promise.all(
				[0, 1, 2].map((index) => share(dir, { index, shards: 3, always }))
			);
			for (const part of parts) {
				expect(part.manifest.entries.map((entry) => entry.path)).toContain(
					'd0/.gitattributes'
				);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses a share from a server that does not filter by ID', async () => {
		const dir = shareRepo();
		try {
			await expect(share(dir, { index: 0, shards: 2 }, 0)).rejects.toMatchObject({
				code: 'UnsupportedFeature'
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
