/// <reference types="node" />
import { zlibSync } from 'fflate';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fromHex, gitObjectId } from '../../../src/core/hash';
import {
	cloneWorktree,
	fetchWorktree,
	formatPorcelain,
	lastCommitSubject,
	remoteTags,
	updateWorktree,
	worktreeHead,
	worktreeStatus
} from '../../../src/hosts/node/git-worktree';
import {
	createNodeWorktreeFiles,
	type WorktreeFiles
} from '../../../src/hosts/node/worktree-files';
import { hasGit, makeRepo, serve, smartAdvertisement, type TestRepo } from '../../utils/git';
import { git, makeTreeRepo, type TreeRepo } from '../../utils/tree-repo';

const remote = 'https://git.example.test/owner/repo.git';
const enc = (text: string) => new TextEncoder().encode(text);
const cleanups: (() => void)[] = [];

afterAll(() => {
	for (const cleanup of cleanups) cleanup();
});

function source(): TestRepo {
	const repo = makeRepo();
	cleanups.push(repo.cleanup);
	return repo;
}

function treeSource(): TreeRepo {
	const repo = makeTreeRepo();
	cleanups.push(repo.cleanup);
	return repo;
}

function target(): { dir: string; files: WorktreeFiles } {
	const dir = mkdtempSync(join(tmpdir(), 'buildsmith-wc-'));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return { dir, files: createNodeWorktreeFiles(dir) };
}

/** Runs native git and returns its raw stdout, so the leading space of a porcelain line survives. */
function native(cwd: string, ...args: string[]): { status: number; stdout: string } {
	const result = spawnSync('git', args, {
		cwd,
		encoding: 'utf8',
		env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
	});
	return { status: result.status ?? -1, stdout: result.stdout };
}

/**
 * A fake fetch in front of a local repository, answering as smart HTTP does. With `protocol` set,
 * the server answers that protocol whatever the client asks for.
 */
function serverFetch(dir: string, protocol?: 0 | 2): typeof fetch {
	return (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = String(input);
		const version =
			protocol ?? (new Headers(init.headers).get('git-protocol') === 'version=2' ? 2 : 0);
		if (url.endsWith('/info/refs?service=git-upload-pack'))
			return new Response(smartAdvertisement(dir, version));
		if (url.endsWith('/git-upload-pack'))
			return new Response(serve(dir, init.body as Uint8Array, version));
		return new Response('missing', { status: 404 });
	}) as typeof fetch;
}

/** Writes one loose object into a git directory and returns its ID. */
function looseWrite(gitDir: string, type: 'blob' | 'tree' | 'commit', data: Uint8Array): string {
	const oid = gitObjectId(type, data);
	const header = enc(`${type} ${data.byteLength}\0`);
	const raw = new Uint8Array(header.byteLength + data.byteLength);
	raw.set(header);
	raw.set(data, header.byteLength);
	const file = join(gitDir, 'objects', oid.slice(0, 2), oid.slice(2));
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, zlibSync(raw));
	return oid;
}

type TreeItem = [mode: string, name: string, oid: string];

function treeBytes(items: TreeItem[]): Uint8Array {
	const parts: Uint8Array[] = [];
	for (const [mode, name, oid] of items) parts.push(enc(`${mode} ${name}\0`), fromHex(oid));
	return Buffer.concat(parts);
}

/**
 * Puts a commit on `main` whose tree holds a file `a.txt` and a directory with the given name that
 * carries `config` and `hooks/post-checkout`, as a hostile remote would.
 */
function plantHostileCommit(repo: TestRepo, parent: string, dirName: string): string {
	const gitDir = join(repo.dir, '.git');
	const blob = (text: string) => looseWrite(gitDir, 'blob', enc(text));
	const tree = (items: TreeItem[]) => looseWrite(gitDir, 'tree', treeBytes(items));
	const hooks = tree([['100755', 'post-checkout', blob('#!/bin/sh\necho planted\n')]]);
	const planted = tree([
		['100644', 'config', blob('[core]\n\tsshCommand = planted\n')],
		['40000', 'hooks', hooks]
	]);
	const root = tree([
		['100644', 'a.txt', blob('hostile\n')],
		['40000', dirName, planted]
	]);
	const commit = Buffer.from(
		`tree ${root}\nparent ${parent}\nauthor t <t@example.test> 0 +0000\n` +
			`committer t <t@example.test> 0 +0000\n\nhostile\n`
	);
	const oid = looseWrite(gitDir, 'commit', commit);
	writeFileSync(join(gitDir, 'refs', 'heads', 'main'), `${oid}\n`);
	return oid;
}

describe.skipIf(!hasGit)('git working copy', () => {
	it('clones a local repository into a checkout native git reads', async () => {
		const repo = source();
		const dest = target();

		expect(await cloneWorktree({ remote: repo.dir, files: dest.files })).toEqual({
			branch: 'main',
			commit: repo.head
		});
		expect(native(dest.dir, 'status', '--porcelain').stdout).toBe('');
		expect(native(dest.dir, 'rev-parse', 'HEAD').stdout.trim()).toBe(repo.head);
		expect(native(dest.dir, 'fsck', '--strict').status).toBe(0);
		expect(native(dest.dir, 'log', '--format=%H').stdout.trim().split('\n')).toEqual([
			repo.head,
			repo.first
		]);
		expect(native(dest.dir, 'tag').stdout.trim().split('\n').sort()).toEqual([
			'v0.9.0',
			'v1.0.0'
		]);
		expect(readFileSync(join(dest.dir, 'a.txt'), 'utf8')).toBe('two\n');
	});

	it('keeps links, executables and submodules as native git records them', async () => {
		const tree = treeSource();
		const dest = target();

		await cloneWorktree({ remote: tree.dir, files: dest.files });
		expect(native(dest.dir, 'status', '--porcelain').stdout).toBe('');
		expect(native(dest.dir, 'fsck').status).toBe(0);
		expect(native(dest.dir, 'rev-parse', 'HEAD').stdout.trim()).toBe(tree.commit);
		expect(await worktreeStatus(dest.files)).toEqual([]);
	});

	it('clones over smart HTTP with protocol v2, and falls back to v0', async () => {
		const repo = source();
		for (const protocol of [undefined, 0] as const) {
			const dest = target();
			const result = await cloneWorktree({
				remote,
				files: dest.files,
				fetch: serverFetch(repo.dir, protocol)
			});
			expect(result.commit).toBe(repo.head);
			expect(native(dest.dir, 'status', '--porcelain').stdout).toBe('');
			expect(native(dest.dir, 'fsck').status).toBe(0);
		}
	});

	it('fast-forwards over smart HTTP and refuses a dirty tree', async () => {
		const repo = source();
		const dest = target();
		const fetch = serverFetch(repo.dir);
		await cloneWorktree({ remote, files: dest.files, fetch });

		writeFileSync(join(repo.dir, 'a.txt'), 'three\n');
		git(repo.dir, 'commit', '-q', '-am', 'three');
		const next = git(repo.dir, 'rev-parse', 'HEAD');

		writeFileSync(join(dest.dir, 'a.txt'), 'local\n');
		await expect(updateWorktree({ files: dest.files, fetch })).rejects.toMatchObject({
			code: 'Conflict'
		});
		expect(native(dest.dir, 'rev-parse', 'HEAD').stdout.trim()).toBe(repo.head);

		writeFileSync(join(dest.dir, 'a.txt'), 'two\n');
		expect(await updateWorktree({ files: dest.files, fetch })).toEqual({
			from: repo.head,
			to: next
		});
		expect(readFileSync(join(dest.dir, 'a.txt'), 'utf8')).toBe('three\n');
		expect(native(dest.dir, 'status', '--porcelain').stdout).toBe('');
		expect(native(dest.dir, 'log', '-1', '--format=%H').stdout.trim()).toBe(next);
		expect(await updateWorktree({ files: dest.files, fetch })).toEqual({
			from: next,
			to: next
		});
	});

	it('fetches without touching a dirty checkout', async () => {
		const repo = source();
		const dest = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });
		writeFileSync(join(dest.dir, 'a.txt'), 'local\n');

		git(repo.dir, 'commit', '-q', '--allow-empty', '-m', 'empty');
		const next = git(repo.dir, 'rev-parse', 'HEAD');
		expect((await fetchWorktree({ files: dest.files })).commit).toBe(next);
		expect(readFileSync(join(dest.dir, 'a.txt'), 'utf8')).toBe('local\n');
		expect(native(dest.dir, 'rev-parse', 'refs/remotes/origin/main').stdout.trim()).toBe(next);
	});

	it('refuses an update that does not descend from the checkout', async () => {
		const repo = source();
		const dest = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });

		git(repo.dir, 'reset', '-q', '--hard', repo.first);
		writeFileSync(join(repo.dir, 'a.txt'), 'other\n');
		git(repo.dir, 'commit', '-q', '-am', 'other');

		await expect(updateWorktree({ files: dest.files })).rejects.toMatchObject({
			code: 'Conflict'
		});
		expect(native(dest.dir, 'rev-parse', 'HEAD').stdout.trim()).toBe(repo.head);
	});

	it('reports the same porcelain status as native git, including after git add', async () => {
		const repo = source();
		const dest = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });

		writeFileSync(join(dest.dir, 'a.txt'), 'edited\n');
		writeFileSync(join(dest.dir, 'new.txt'), 'x\n');
		expect(formatPorcelain(await worktreeStatus(dest.files))).toBe(
			native(dest.dir, 'status', '--porcelain').stdout
		);

		native(dest.dir, 'add', 'new.txt');
		const staged = native(dest.dir, 'status', '--porcelain').stdout;
		expect(staged).toBe(' M a.txt\nA  new.txt\n');
		expect(formatPorcelain(await worktreeStatus(dest.files))).toBe(staged);
	});

	it('reports deletions and mode changes as native git does', async () => {
		const tree = treeSource();
		const dest = target();
		await cloneWorktree({ remote: tree.dir, files: dest.files });

		const listing = native(dest.dir, 'ls-files', '-s').stdout.split('\n');
		const executable = listing.find((line) => line.startsWith('100755'))!.split('\t')[1]!;
		const removed = listing.find((line) => line.startsWith('100644'))!.split('\t')[1]!;
		chmodSync(join(dest.dir, executable), 0o644);
		rmSync(join(dest.dir, removed));

		const porcelain = native(dest.dir, 'status', '--porcelain').stdout;
		expect(porcelain).toContain(` M ${executable}\n`);
		expect(porcelain).toContain(` D ${removed}\n`);
		expect(formatPorcelain(await worktreeStatus(dest.files))).toBe(porcelain);
	});

	it('names the last commit subject and the checked-out branch', async () => {
		const repo = source();
		const dest = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });

		expect(await lastCommitSubject(dest.files)).toBe('two');
		expect(await worktreeHead(dest.files)).toEqual({ branch: 'main', commit: repo.head });
	});

	it('lists the tags a remote holds with the object each ref points at', async () => {
		const repo = source();
		expect(await remoteTags(repo.dir)).toEqual([
			{ name: 'v0.9.0', object: git(repo.dir, 'rev-parse', 'refs/tags/v0.9.0') },
			{ name: 'v1.0.0', object: git(repo.dir, 'rev-parse', 'refs/tags/v1.0.0') }
		]);
	});

	it('refuses a clone into a directory that holds files, and an unknown branch', async () => {
		const repo = source();
		const dest = target();
		writeFileSync(join(dest.dir, 'x.txt'), 'x');
		await expect(cloneWorktree({ remote: repo.dir, files: dest.files })).rejects.toMatchObject({
			code: 'Conflict'
		});

		const empty = target();
		await expect(
			cloneWorktree({ remote: repo.dir, branch: 'missing', files: empty.files })
		).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});

	it('refuses a remote that is neither https nor an absolute path', async () => {
		const dest = target();
		await expect(
			cloneWorktree({ remote: 'http://git.example.test/repo.git', files: dest.files })
		).rejects.toBeInstanceOf(TypeError);
	});

	it.each(['.git', '.GIT', 'git~1', '.git.'])(
		'refuses a tree that plants a %s directory, and writes nothing into the checkout',
		async (dirName) => {
			const repo = source();
			plantHostileCommit(repo, repo.head, dirName);
			const dest = target();

			await expect(
				cloneWorktree({ remote: repo.dir, files: dest.files })
			).rejects.toMatchObject({
				code: 'PolicyDenied'
			});
			expect(existsSync(join(dest.dir, 'a.txt'))).toBe(false);
			expect(existsSync(join(dest.dir, '.git', 'config'))).toBe(false);
			expect(readdirSync(dest.dir).filter((name) => name !== '.git')).toEqual([]);
		}
	);

	it('refuses a fast-forward to a tree that plants a .GIT hooks directory', async () => {
		const repo = source();
		const dest = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });

		plantHostileCommit(repo, repo.head, '.GIT');
		await expect(updateWorktree({ files: dest.files })).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		expect(readFileSync(join(dest.dir, 'a.txt'), 'utf8')).toBe('two\n');
		// the filesystem is case-insensitive on macOS, so compare the exact listing
		expect(readdirSync(dest.dir).sort()).toEqual(['.git', 'a.txt']);
	});
});

/** Writes a file under `root`, making its parent directories. */
function put(root: string, path: string, text: string): void {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
}

interface IgnoreCase {
	name: string;
	/** Files committed to the source, ignore files included. Tracked files are force-added. */
	committed: Record<string, string>;
	/** Tracked files to change in the checkout. */
	edit?: string[];
	/** Untracked files to create in the checkout. */
	local: string[];
	/** Text for `.git/info/exclude` in the checkout. */
	exclude?: string;
}

const ignoreCases: IgnoreCase[] = [
	{
		name: 'basename patterns match at any depth',
		committed: { '.gitignore': '*.log\n' },
		local: ['a.log', 'sub/b.log', 'c.txt']
	},
	{
		name: 'anchored and inner-slash patterns match from their own directory',
		committed: { '.gitignore': '/build\ndocs/out\n' },
		local: ['build/x', 'sub/build/y', 'docs/out/z', 'other/docs/out/z']
	},
	{
		name: 'a directory-only pattern skips a plain file',
		committed: { '.gitignore': 'cache/\n' },
		local: ['cache', 'nested/cache/x']
	},
	{
		name: 'a negation re-includes a file, but not under an excluded directory',
		committed: { '.gitignore': '*.txt\n!keep.txt\ndist/\n!dist/keep.txt\n' },
		local: ['keep.txt', 'drop.txt', 'dist/keep.txt', 'dist/x.js']
	},
	{
		name: 'a deeper .gitignore overrides a shallower one',
		committed: { '.gitignore': '*.dat\n', 'sub/.gitignore': '!keep.dat\n' },
		local: ['x.dat', 'sub/keep.dat', 'sub/x.dat', 'sub/deeper/y.dat']
	},
	{
		name: 'question marks, classes and double stars',
		committed: {
			'.gitignore': '?.bin\n[ab].c\n[!ab].d\n**/deep.tmp\nlogs/**\na/**/b.md\n'
		},
		local: [
			'x.bin',
			'xy.bin',
			'a.c',
			'c.c',
			'a.d',
			'c.d',
			'deep/dir/deep.tmp',
			'deep.tmp',
			'logs/x/y.log',
			'a/b.md',
			'a/q/r/b.md',
			'a/b.md.bak'
		]
	},
	{
		name: 'escaped hash and bang, and unescaped trailing spaces',
		committed: { '.gitignore': '\\#hash.txt\n\\!bang.txt\ntrail.x   \n' },
		local: ['#hash.txt', '!bang.txt', 'trail.x']
	},
	{
		name: 'info/exclude applies below .gitignore',
		committed: { '.gitignore': '!keep.key\n' },
		exclude: '*.key\n',
		local: ['keep.key', 'x.key']
	},
	{
		name: 'untracked directories collapse unless they hold tracked files',
		committed: {
			'.gitignore': 'onlyign/\n*.log\n',
			'mixed/t.txt': 'tracked\n',
			'top.txt': 'top\n'
		},
		edit: ['top.txt'],
		local: [
			'lone.txt',
			'newdir/inner/f.txt',
			'newdir/ign.log',
			'mixed/extra/u.txt',
			'mixed/u2.txt',
			'onlyign/sub/a.txt',
			'docs/ignored.log'
		]
	},
	{
		name: 'tracked files stay visible under an ignored directory',
		committed: { '.gitignore': 'build/\n', 'build/out.js': 'built\n' },
		edit: ['build/out.js'],
		local: ['build/new.js']
	}
];

describe.skipIf(!hasGit)('git working copy ignore rules and packed refs', () => {
	it.each(ignoreCases)('reports the same status as native git: $name', async (c) => {
		const repo = source();
		for (const [path, text] of Object.entries(c.committed)) put(repo.dir, path, text);
		git(repo.dir, 'add', '-f', '.');
		git(repo.dir, 'commit', '-q', '-m', 'rules');
		const dest = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });

		for (const path of c.edit ?? []) put(dest.dir, path, 'edited\n');
		for (const path of c.local) put(dest.dir, path, 'local\n');
		if (c.exclude !== undefined) put(dest.dir, '.git/info/exclude', c.exclude);
		expect(formatPorcelain(await worktreeStatus(dest.files))).toBe(
			native(dest.dir, 'status', '--porcelain').stdout
		);
	});

	it('updates over an ignored file that the incoming tree writes, as native git does', async () => {
		const repo = source();
		put(repo.dir, '.gitignore', 'g.txt\n');
		git(repo.dir, 'add', '.');
		git(repo.dir, 'commit', '-q', '-m', 'ignore');
		const dest = target();
		const oracle = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });
		await cloneWorktree({ remote: repo.dir, files: oracle.files });
		put(dest.dir, 'g.txt', 'ignored\n');
		put(oracle.dir, 'g.txt', 'ignored\n');

		const from = git(repo.dir, 'rev-parse', 'HEAD');
		put(repo.dir, 'g.txt', 'tracked\n');
		git(repo.dir, 'add', '-f', 'g.txt');
		git(repo.dir, 'commit', '-q', '-m', 'track g');
		const to = git(repo.dir, 'rev-parse', 'HEAD');

		expect(await updateWorktree({ files: dest.files })).toEqual({ from, to });
		expect(readFileSync(join(dest.dir, 'g.txt'), 'utf8')).toBe('tracked\n');
		expect(native(oracle.dir, 'fetch', 'origin').status).toBe(0);
		expect(native(oracle.dir, 'merge', '--ff-only', 'refs/remotes/origin/main').status).toBe(0);
		expect(readFileSync(join(oracle.dir, 'g.txt'), 'utf8')).toBe('tracked\n');
		expect(native(dest.dir, 'status', '--porcelain').stdout).toBe('');
	});

	it('updates past an untracked file that the incoming tree does not write, as native git does', async () => {
		const repo = source();
		const dest = target();
		const oracle = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });
		await cloneWorktree({ remote: repo.dir, files: oracle.files });
		put(dest.dir, 'scratch/notes.txt', 'local\n');
		put(oracle.dir, 'scratch/notes.txt', 'local\n');

		put(repo.dir, 'a.txt', 'three\n');
		git(repo.dir, 'commit', '-q', '-am', 'three');
		const next = git(repo.dir, 'rev-parse', 'HEAD');

		expect(await updateWorktree({ files: dest.files })).toEqual({ from: repo.head, to: next });
		expect(readFileSync(join(dest.dir, 'scratch/notes.txt'), 'utf8')).toBe('local\n');
		expect(native(oracle.dir, 'fetch', 'origin').status).toBe(0);
		expect(native(oracle.dir, 'merge', '--ff-only', 'refs/remotes/origin/main').status).toBe(0);
		expect(native(dest.dir, 'status', '--porcelain').stdout).toBe('?? scratch/\n');
	});

	it('refuses an update that would overwrite an untracked file, as native git does', async () => {
		const repo = source();
		const dest = target();
		const oracle = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });
		await cloneWorktree({ remote: repo.dir, files: oracle.files });
		put(dest.dir, 'n.txt', 'local\n');
		put(oracle.dir, 'n.txt', 'local\n');

		put(repo.dir, 'n.txt', 'tracked\n');
		git(repo.dir, 'add', '.');
		git(repo.dir, 'commit', '-q', '-m', 'add n');

		await expect(updateWorktree({ files: dest.files })).rejects.toMatchObject({
			code: 'Conflict'
		});
		expect(readFileSync(join(dest.dir, 'n.txt'), 'utf8')).toBe('local\n');
		expect(native(oracle.dir, 'fetch', 'origin').status).toBe(0);
		expect(
			native(oracle.dir, 'merge', '--ff-only', 'refs/remotes/origin/main').status
		).not.toBe(0);
		expect(readFileSync(join(oracle.dir, 'n.txt'), 'utf8')).toBe('local\n');
	});

	it('reads refs that git pack-refs moved into packed-refs', async () => {
		const repo = source();
		const dest = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });
		expect(native(dest.dir, 'pack-refs', '--all', '--prune').status).toBe(0);

		expect(await worktreeHead(dest.files)).toEqual({ branch: 'main', commit: repo.head });
		expect(formatPorcelain(await worktreeStatus(dest.files))).toBe('');
		git(repo.dir, 'commit', '-q', '--allow-empty', '-m', 'next');
		const next = git(repo.dir, 'rev-parse', 'HEAD');
		expect(await updateWorktree({ files: dest.files })).toEqual({ from: repo.head, to: next });
		expect(native(dest.dir, 'status', '--porcelain').stdout).toBe('');
	});
});

describe.skipIf(!hasGit)('git working copy over packed objects', () => {
	/** A repository whose big file has six revisions, so a repack stores it as a delta chain. */
	function revisions(): TestRepo {
		const repo = source();
		const lines = Array.from({ length: 2000 }, (_, i) => `line ${i} ${'x'.repeat(24)}`);
		for (let rev = 0; rev < 6; rev++) {
			lines[rev * 7] = `revision ${rev}`;
			writeFileSync(join(repo.dir, 'big.txt'), `${lines.join('\n')}\n`);
			git(repo.dir, 'add', '.');
			git(repo.dir, 'commit', '-q', '-m', `rev ${rev}`);
		}
		return repo;
	}

	/** Clones the repository, then repacks the working copy with native git and drops its loose objects. */
	async function packedCopy(repo: TestRepo): Promise<{ dir: string; files: WorktreeFiles }> {
		const dest = target();
		await cloneWorktree({ remote: repo.dir, files: dest.files });
		expect(native(dest.dir, 'gc', '--aggressive', '--quiet').status).toBe(0);
		expect(native(dest.dir, 'count-objects').stdout).toMatch(/^0 objects/);
		expect(native(dest.dir, 'verify-pack', '-v', packPaths(dest.dir).idx).stdout).toMatch(
			/chain length = [1-9]/
		);
		return dest;
	}

	function packPaths(dir: string): { idx: string; pack: string } {
		const packDir = join(dir, '.git/objects/pack');
		const idx = readdirSync(packDir).find((name) => name.endsWith('.idx'));
		if (!idx) throw new Error('no pack index was written');
		return { idx: join(packDir, idx), pack: join(packDir, idx.replace(/\.idx$/, '.pack')) };
	}

	it('reads a repacked working copy with delta chains as native git does', async () => {
		const repo = revisions();
		const dest = await packedCopy(repo);
		const head = git(repo.dir, 'rev-parse', 'HEAD');
		expect(await worktreeHead(dest.files)).toEqual({ branch: 'main', commit: head });
		expect(formatPorcelain(await worktreeStatus(dest.files))).toBe(
			native(dest.dir, 'status', '--porcelain').stdout
		);

		writeFileSync(join(dest.dir, 'big.txt'), 'edited\n');
		expect(formatPorcelain(await worktreeStatus(dest.files))).toBe(' M big.txt\n');
		expect(native(dest.dir, 'status', '--porcelain').stdout).toBe(' M big.txt\n');
		native(dest.dir, 'checkout', '--', 'big.txt');

		// the update writes revision 1 back, a blob that is only in the pack as a delta
		writeFileSync(join(repo.dir, 'big.txt'), native(repo.dir, 'show', 'HEAD~4:big.txt').stdout);
		git(repo.dir, 'commit', '-q', '-am', 'back to revision 1');
		const next = git(repo.dir, 'rev-parse', 'HEAD');
		expect(await updateWorktree({ files: dest.files })).toEqual({ from: head, to: next });
		expect(native(dest.dir, 'rev-parse', 'HEAD').stdout.trim()).toBe(next);
		expect(native(dest.dir, 'status', '--porcelain').stdout).toBe('');
		expect(formatPorcelain(await worktreeStatus(dest.files))).toBe('');
		expect(readFileSync(join(dest.dir, 'big.txt'), 'utf8')).toBe(
			native(repo.dir, 'show', 'HEAD:big.txt').stdout
		);
		expect(await lastCommitSubject(dest.files)).toBe('back to revision 1');
	});

	it('refuses a pack index cut short with IntegrityMismatch', async () => {
		const dest = await packedCopy(revisions());
		const { idx } = packPaths(dest.dir);
		const bytes = readFileSync(idx);
		chmodSync(idx, 0o644);
		writeFileSync(idx, bytes.subarray(0, Math.floor(bytes.length / 2)));
		await expect(worktreeStatus(dest.files)).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
	});

	it('refuses a pack cut short with IntegrityMismatch', async () => {
		const dest = await packedCopy(revisions());
		const { pack } = packPaths(dest.dir);
		const bytes = readFileSync(pack);
		chmodSync(pack, 0o644);
		writeFileSync(pack, bytes.subarray(0, Math.floor(bytes.length / 2)));
		await expect(worktreeStatus(dest.files)).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
	});
});
