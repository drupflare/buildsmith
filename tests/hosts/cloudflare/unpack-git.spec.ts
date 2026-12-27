import { LanePool, serveLane } from '@gmitch215/folio/workers';
import { inflateSync } from 'fflate';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultLimits } from '../../../src/archive/limits';
import { defaultBudget } from '../../../src/core/budget';
import type { TreeEntry } from '../../../src/core/types';
import { publicHttpsRemote } from '../../../src/git/transport/http';
import {
	createUnpackStore,
	laneUnpacker,
	unpackTasks,
	type UnpackBatch
} from '../../../src/hosts/cloudflare/unpack';
import { gitRouteOf, unpackGitShard, ZIP_ROUTE } from '../../../src/hosts/cloudflare/unpack-git';
import { createMemoryBlobStore } from '../../../src/storage/cas';
import { hasGit, serve, smartAdvertisement } from '../../utils/git';
import { git } from '../../utils/tree-repo';
import { fakeSqlStorage } from './fake-sql';

const limits = defaultLimits(defaultBudget('latency'));
const repo = 'https://api.github.com/repos/acme/repo/zipball';
const job = (sha: string) => ({
	name: 'acme/repo',
	url: `${repo}/${sha}`,
	dir: 'vendor/acme/repo'
});

/** A repository shaped like a package: docs and tests that the archive leaves out, a link, a mode bit. */
function fixture(attributes: string, extra?: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), 'buildsmith-gitroute-'));
	git(dir, 'init', '-q', '-b', 'main');
	for (const sub of ['src/bin', 'docs', 'tests', 'lib'])
		mkdirSync(join(dir, sub), { recursive: true });
	writeFileSync(join(dir, 'README.md'), '# repo\n');
	writeFileSync(join(dir, 'src', 'a.php'), '<?php\n'.repeat(300));
	writeFileSync(join(dir, 'src', 'bin', 'run'), '#!/bin/sh\necho hi\n');
	chmodSync(join(dir, 'src', 'bin', 'run'), 0o755);
	writeFileSync(join(dir, 'docs', 'guide.md'), 'guide\n');
	writeFileSync(join(dir, 'tests', 'unit.php'), '<?php\n');
	for (let i = 0; i < 12; i++)
		writeFileSync(join(dir, 'lib', `m${i}.txt`), `module ${i}\n`.repeat(40 + i));
	symlinkSync('../README.md', join(dir, 'src', 'readme-link'));
	writeFileSync(join(dir, '.gitattributes'), attributes);
	git(dir, 'add', '-A');
	extra?.(dir);
	git(dir, 'commit', '-q', '-m', 'fixture');
	git(dir, 'config', 'uploadpack.allowFilter', 'true');
	return { dir, sha: git(dir, 'rev-parse', 'HEAD').trim() };
}

/** The repository over smart HTTP and the zipball the forge would serve for it, from memory. */
function forge(dir: string, zip: Uint8Array): typeof fetch {
	return (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = String(input);
		if (url.endsWith('/zipball/' + git(dir, 'rev-parse', 'HEAD').trim()))
			return new Response(zip);
		const version = new Headers(init.headers).get('git-protocol') === 'version=2' ? 2 : 0;
		if (url.endsWith('/info/refs?service=git-upload-pack'))
			return new Response(smartAdvertisement(dir, version));
		if (url.endsWith('/git-upload-pack'))
			return new Response(serve(dir, init.body as Uint8Array, version));
		return new Response('missing', { status: 404 });
	}) as typeof fetch;
}

/** The zipball a forge serves: `git archive`, which applies export-ignore. */
function zipball(dir: string, sha: string): Uint8Array {
	return execFileSync('git', ['archive', '--format=zip', `--prefix=repo-${sha}/`, sha], {
		cwd: dir,
		maxBuffer: 64 * 1024 * 1024
	});
}

type Batched = UnpackBatch['files'];

function sink() {
	const files: Batched = [];
	return { files, send: async (batch: UnpackBatch) => (files.push(...batch.files), 0) };
}

/** Entries and file text, sorted by path, so two routes compare as one list. */
function listing(files: Batched) {
	const text = new TextDecoder('latin1');
	return files
		.map(({ entry, bytes, deflated }) => ({
			entry,
			text: bytes ? text.decode(bytes) : deflated && text.decode(inflateSync(deflated))
		}))
		.sort((a, b) => (a.entry.path < b.entry.path ? -1 : 1));
}

async function zipRoute(dir: string, sha: string, shards: number): Promise<Batched> {
	const out = sink();
	const task = unpackTasks({
		send: out.send,
		limits,
		fetch: forge(dir, zipball(dir, sha))
	}).unpack!;
	for (let shard = 0; shard < shards; shard++) {
		await task(JSON.stringify({ ...job(sha), scope: 's', shard, shards }), undefined as never);
	}
	return out.files;
}

async function gitRoute(dir: string, sha: string, shards: number): Promise<Batched> {
	const out = sink();
	for (let shard = 0; shard < shards; shard++) {
		await unpackGitShard({
			job: { ...job(sha), scope: 's' },
			shard,
			shards,
			send: out.send,
			fetch: forge(dir, zipball(dir, sha)),
			allowRemote: publicHttpsRemote
		});
	}
	return out.files;
}

describe('gitRouteOf', () => {
	it('maps a GitHub zipball to its repository and commit', () => {
		const sha = 'a'.repeat(40);
		expect(gitRouteOf(`${repo}/${sha}`)).toEqual({
			remote: 'https://github.com/acme/repo.git',
			commit: sha
		});
		expect(gitRouteOf('https://example.test/core.zip')).toBeUndefined();
		expect(gitRouteOf(`${repo}/main`)).toBeUndefined();
	});
});

describe.skipIf(!hasGit)('laneUnpacker', () => {
	it('splits over git by default and fetches the zip when git cannot serve the package', async () => {
		const { dir, sha } = fixture('*.php export-subst\n');
		try {
			const store = createUnpackStore(fakeSqlStorage(), createMemoryBlobStore());
			const fetch = forge(dir, zipball(dir, sha));
			const lane = serveLane(
				unpackTasks({ send: (batch) => store.receive(batch), limits, fetch })
			);
			const pool: LanePool = new LanePool(fakeSqlStorage(), {
				width: 2,
				transport: { work: () => lane.work(pool) }
			});
			const unpacker = laneUnpacker({ pool, store, scope: 'f', shards: () => 2 });
			const archive = (await unpacker.unpack([job(sha)])).get('acme/repo')!;
			expect(archive.digest).toMatch(/^sha256:/);
			expect(archive.entries.map((e) => e.path)).toContain('vendor/acme/repo/src/a.php');
			expect(
				pool.results().some((row) => row.id.startsWith('fv') && row.state === 'done')
			).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe.skipIf(!hasGit)('unpackGitShard', () => {
	it('sends the same entries and bytes as the zip route, in two shares', async () => {
		const { dir, sha } = fixture('docs export-ignore\n/tests export-ignore\n');
		try {
			const viaGit = listing(await gitRoute(dir, sha, 2));
			const viaZip = listing(await zipRoute(dir, sha, 2));
			expect(viaGit).toEqual(viaZip);
			const paths = viaGit.map(({ entry }) => entry.path);
			expect(paths).toContain('vendor/acme/repo/src/a.php');
			expect(paths).toContain('vendor/acme/repo/lib/m0.txt');
			expect(paths).not.toContain('vendor/acme/repo/docs/guide.md');
			expect(paths).not.toContain('vendor/acme/repo/tests/unit.php');
			const modes = Object.fromEntries(
				viaGit.map(({ entry }) => [entry.path, entry.mode] as const)
			);
			expect(modes['vendor/acme/repo/src/bin/run']).toBe('100755');
			const link = viaGit.find(({ entry }) => entry.path.endsWith('readme-link'))!.entry;
			expect(link).toEqual<TreeEntry>({
				path: 'vendor/acme/repo/src/readme-link',
				mode: '120000',
				size: '../README.md'.length,
				target: '../README.md'
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('hands a package with an attribute it does not handle to the zip route', async () => {
		const { dir, sha } = fixture('*.php export-subst\n');
		try {
			await expect(gitRoute(dir, sha, 2)).rejects.toThrow(ZIP_ROUTE);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('hands a package with a gitlink to the zip route', async () => {
		const { dir, sha } = fixture('', (d) =>
			git(d, 'update-index', '--add', '--cacheinfo', `160000,${'c'.repeat(40)},sub`)
		);
		try {
			await expect(gitRoute(dir, sha, 1)).rejects.toThrow(ZIP_ROUTE);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
