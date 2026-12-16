import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import type { Host } from '../../src/core/types';
import { fetchTree } from '../../src/git/fetch';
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
