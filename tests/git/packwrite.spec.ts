/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import {
	createGitBlob,
	createGitCommit,
	createGitTree,
	type GitObject
} from '../../src/git/objects';
import { readPack } from '../../src/git/pack';
import { packStream } from '../../src/git/packwrite';
import { createMemoryBlobStore } from '../../src/storage/cas';
import { makeRepo, readAll, type TestRepo } from '../utils/git';

const identity = {
	name: 'test',
	email: 'test@example.test',
	timestamp: 1_700_000_000,
	timezone: '+0000'
};

function git(cwd: string, args: string[], input?: Uint8Array) {
	return spawnSync('git', args, {
		cwd,
		input,
		encoding: 'utf8',
		env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
	});
}

/** A blob, a tree holding it, and a commit on top of the repository's head. */
async function newCommitObjects(repo: TestRepo, text: string) {
	const blob = await createGitBlob(text);
	const tree = await createGitTree([{ name: 'new.txt', mode: '100644', id: blob.id }]);
	const commit = await createGitCommit(tree.id, repo.head, identity, identity, 'add new.txt\n');
	return { blob, tree, commit, objects: [blob, tree, commit] as GitObject[] };
}

describe('packStream', () => {
	let repo: TestRepo;
	let scratch: string;

	beforeAll(() => {
		repo = makeRepo();
		scratch = mkdtempSync(join(tmpdir(), 'buildsmith-pack-'));
	});

	afterAll(() => {
		repo.cleanup();
		rmSync(scratch, { recursive: true, force: true });
	});

	it('writes a pack that git index-pack --strict and git fsck accept', async () => {
		const clone = join(scratch, 'strict.git');
		git(scratch, ['clone', '-q', '--bare', repo.dir, clone]);
		const { commit, objects } = await newCommitObjects(repo, 'strict check\n');

		const meter = new BudgetMeter(defaultBudget('latency'));
		const bytes = new Uint8Array(await readAll(packStream(objects, { meter }).stream));
		const packPath = join(clone, 'objects', 'pack', 'pack-strict.pack');
		writeFileSync(packPath, bytes);

		const index = git(clone, ['index-pack', '--strict', packPath]);
		expect(index.status, index.stderr).toBe(0);
		const fsck = git(clone, ['fsck', '--full']);
		expect(fsck.status, fsck.stderr).toBe(0);
		expect(git(clone, ['cat-file', '-t', commit.id]).stdout.trim()).toBe('commit');
	});

	it('parses back through readPack with the same object IDs and types', async () => {
		const { objects } = await newCommitObjects(repo, 'round trip\n');
		const meter = new BudgetMeter(defaultBudget('latency'));
		const pack = packStream(objects, { meter });
		const seen: { oid: string; type: string; data: Uint8Array }[] = [];
		const spill = createMemoryBlobStore();
		for await (const object of readPack(pack.stream, { meter, spill })) {
			seen.push({ oid: object.oid, type: object.type, data: object.data! });
		}
		expect(seen.map((o) => [o.oid, o.type])).toEqual(objects.map((o) => [o.id, o.type]));
		for (const [i, object] of objects.entries()) {
			expect(seen[i]!.data).toEqual(object.data);
		}
	});

	it('reports the bytes it produced, equal to the pack length', async () => {
		const { objects } = await newCommitObjects(repo, 'count\n');
		const meter = new BudgetMeter(defaultBudget('latency'));
		const pack = packStream(objects, { meter });
		const bytes = await readAll(pack.stream);
		expect(pack.bytes()).toBe(bytes.byteLength);
		expect(meter.used.transfer).toBe(bytes.byteLength);
	});

	it('refuses an object that does not fit the memory reservation', async () => {
		const big = await createGitBlob(new Uint8Array(4096).fill(7));
		const meter = new BudgetMeter({ ...defaultBudget('latency'), maxMemoryBytes: 1024 });
		const error = await readAll(packStream([big], { meter }).stream).then(
			() => undefined,
			(e: unknown) => e
		);
		expect(isBuildsmithError(error, 'BudgetExhausted')).toBe(true);
	});

	it('refuses an object type that a pack cannot hold', () => {
		const meter = new BudgetMeter(defaultBudget('latency'));
		const tag = { type: 'tag', data: new Uint8Array() } as unknown as GitObject;
		expect(() => packStream([tag], { meter })).toThrow(TypeError);
	});
});
