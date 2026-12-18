/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isBuildsmithError, type ErrorCode } from '../../src/core/errors';
import { gitObjectId } from '../../src/core/hash';
import type { FileChange } from '../../src/git/changes';
import { applyChanges, type GitBaseTree } from '../../src/git/edit';
import { parseTreeObject } from '../../src/git/trees';
import { makeTreeRepo, type TreeRepo } from '../utils/tree-repo';

const enc = (text: string) => new TextEncoder().encode(text);

/** Reads the raw tree objects reachable from a commit, the way fetchTree keeps them. */
function baseOf(dir: string, commit: string): GitBaseTree {
	const trees = new Map<string, ReturnType<typeof parseTreeObject>>();
	const cat = (oid: string) =>
		new Uint8Array(spawnSync('git', ['cat-file', 'tree', oid], { cwd: dir }).stdout);
	const visit = (oid: string) => {
		if (trees.has(oid)) return;
		const entries = parseTreeObject(cat(oid));
		trees.set(oid, entries);
		for (const entry of entries) if (entry.mode === '40000') visit(entry.oid);
	};
	const root = spawnSync('git', ['rev-parse', `${commit}^{tree}`], {
		cwd: dir,
		encoding: 'utf8'
	}).stdout.trim();
	visit(root);
	return { root, trees };
}

/** Writes the same change set with native git into a scratch index and returns its tree ID. */
function nativeRoot(repo: TreeRepo, scratch: string, changes: readonly FileChange[]): string {
	const env = { ...process.env, GIT_INDEX_FILE: join(scratch, `index-${Math.random()}`) };
	const run = (args: string[], input?: Uint8Array): string => {
		const result = spawnSync('git', args, { cwd: repo.dir, env, input, encoding: 'utf8' });
		if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
		return result.stdout.trim();
	};
	run(['read-tree', repo.commit]);
	const current = (path: string) => {
		const [mode = '', oid = ''] = run(['ls-files', '-s', '--', path]).split(/\s+/);
		return { mode, oid };
	};
	for (const change of changes) {
		if (change.kind === 'write') {
			const oid = run(['hash-object', '-w', '--stdin'], change.content);
			const mode = change.mode ?? current(change.path).mode ?? '100644';
			run(['update-index', '--add', '--cacheinfo', `${mode},${oid},${change.path}`]);
		} else if (change.kind === 'delete') {
			run(['update-index', '--force-remove', change.path]);
		} else if (change.kind === 'rename') {
			const { mode, oid } = current(change.from);
			run(['update-index', '--force-remove', change.from]);
			run(['update-index', '--add', '--cacheinfo', `${mode},${oid},${change.to}`]);
		} else {
			const { oid } = current(change.path);
			run(['update-index', '--add', '--cacheinfo', `${change.mode},${oid},${change.path}`]);
		}
	}
	return run(['write-tree']);
}

async function refusal(promise: Promise<unknown>, code: ErrorCode): Promise<void> {
	const error = await promise.then(
		() => undefined,
		(e: unknown) => e
	);
	expect(isBuildsmithError(error, code)).toBe(true);
}

describe('applyChanges', () => {
	let repo: TreeRepo;
	let scratch: string;
	let base: GitBaseTree;

	beforeAll(() => {
		repo = makeTreeRepo({ links: { lnk: 'README.md' } });
		scratch = mkdtempSync(join(tmpdir(), 'buildsmith-edit-'));
		base = baseOf(repo.dir, repo.commit);
	});

	afterAll(() => {
		repo.cleanup();
		rmSync(scratch, { recursive: true, force: true });
	});

	/** Applies the changes and checks the root against native git's write-tree. */
	async function matchesNative(changes: FileChange[]) {
		const result = await applyChanges(base, changes);
		expect(result.root).toBe(nativeRoot(repo, scratch, changes));
		return result;
	}

	it('writes a new file in a new directory and matches native write-tree', async () => {
		const result = await matchesNative([
			{ kind: 'write', path: 'new/deep/file.txt', content: enc('hello\n'), mode: '100644' }
		]);
		expect(result.noop).toBe(false);
		const blob = result.objects.find((o) => o.type === 'blob')!;
		expect(blob.id).toBe(gitObjectId('blob', enc('hello\n')));
		expect(result.objects.filter((o) => o.type === 'tree')).toHaveLength(3);
	});

	it('lists the new blob before the changed trees, bottom-up', async () => {
		const result = await applyChanges(base, [
			{ kind: 'write', path: 'src/lib/c.php', content: enc('<?php\n'), mode: '100644' }
		]);
		const kinds = result.objects.map((o) => o.type);
		expect(kinds).toEqual(['blob', 'tree', 'tree', 'tree']);
		expect(result.objects.at(-1)!.id).toBe(result.root);
	});

	it('overwrites a file and keeps its mode when none is given', async () => {
		await matchesNative([{ kind: 'write', path: 'bin/run.sh', content: enc('#!/bin/sh\n') }]);
		await matchesNative([
			{ kind: 'write', path: 'README.md', content: enc('# new\n'), mode: '100644' }
		]);
	});

	it('reports a no-op when the bytes and mode are already there', async () => {
		const result = await applyChanges(base, [
			{ kind: 'write', path: 'README.md', content: enc('# readme\n'), mode: '100644' }
		]);
		expect(result).toEqual({ noop: true, root: base.root, objects: [] });
	});

	it('reports a no-op for an identical write that names no mode', async () => {
		const result = await applyChanges(base, [
			{ kind: 'write', path: 'bin/run.sh', content: enc('#!/bin/sh\necho run\n') }
		]);
		expect(result.noop).toBe(true);
		expect(result.objects).toEqual([]);
	});

	it('deletes the last file of a directory and drops the directory', async () => {
		await matchesNative([{ kind: 'delete', path: 'docs/img.bin' }]);
	});

	it('refuses to delete a missing path', async () => {
		await refusal(applyChanges(base, [{ kind: 'delete', path: 'nope.txt' }]), 'Unsatisfiable');
	});

	it('renames a file and keeps its blob', async () => {
		const result = await matchesNative([
			{ kind: 'rename', from: 'src/a.php', to: 'src/moved/a.php' }
		]);
		expect(result.objects.some((o) => o.type === 'blob')).toBe(false);
	});

	it('refuses to rename from a missing path', async () => {
		await refusal(
			applyChanges(base, [{ kind: 'rename', from: 'ghost.txt', to: 'x.txt' }]),
			'Unsatisfiable'
		);
	});

	it('refuses to rename onto an existing path', async () => {
		await refusal(
			applyChanges(base, [{ kind: 'rename', from: 'src/a.php', to: 'README.md' }]),
			'PolicyDenied'
		);
	});

	it('changes the mode with chmod and matches native write-tree', async () => {
		await matchesNative([{ kind: 'chmod', path: 'README.md', mode: '100755' }]);
	});

	it('refuses chmod on a path that is not a file', async () => {
		await refusal(
			applyChanges(base, [{ kind: 'chmod', path: 'lnk', mode: '100755' }]),
			'UnsupportedFeature'
		);
	});

	it('keeps symlinks and gitlinks untouched when another file changes', async () => {
		await matchesNative([
			{ kind: 'write', path: 'README.md', content: enc('# x\n'), mode: '100644' }
		]);
	});

	it('applies a batch in order and matches native write-tree', async () => {
		await matchesNative([
			{ kind: 'write', path: 'src/a.php', content: enc('<?php echo 1;\n'), mode: '100644' },
			{ kind: 'delete', path: 'vendor/x/big.txt' },
			{ kind: 'rename', from: 'bin/run.sh', to: 'tools/run.sh' },
			{ kind: 'write', path: 'tools/extra.txt', content: enc('e\n'), mode: '100644' }
		]);
	});

	it('applies a write after a delete of the same path', async () => {
		await matchesNative([
			{ kind: 'delete', path: 'src/a.php' },
			{ kind: 'write', path: 'src/a.php', content: enc('again\n'), mode: '100644' }
		]);
	});

	it('refuses paths with .git in any letter case, dot-dot, backslash, NUL or a leading slash', async () => {
		for (const path of ['.git/config', 'a/.GIT/x', '../x', 'a/../b', 'a\\b', 'a\0b', '/abs']) {
			await refusal(
				applyChanges(base, [{ kind: 'write', path, content: enc('x'), mode: '100644' }]),
				'PolicyDenied'
			);
		}
	});

	it('refuses a new path that differs from an existing one only by case', async () => {
		await refusal(
			applyChanges(base, [
				{ kind: 'write', path: 'readme.md', content: enc('x'), mode: '100644' }
			]),
			'PolicyDenied'
		);
	});

	it('accepts a new name that collides with no existing name by case', async () => {
		await matchesNative([
			{ kind: 'write', path: 'Brand.NEW', content: enc('x'), mode: '100644' }
		]);
	});

	it('refuses to write a file over a directory or under a file', async () => {
		await refusal(
			applyChanges(base, [{ kind: 'write', path: 'src', content: enc('x'), mode: '100644' }]),
			'PolicyDenied'
		);
		await refusal(
			applyChanges(base, [
				{ kind: 'write', path: 'README.md/child', content: enc('x'), mode: '100644' }
			]),
			'PolicyDenied'
		);
	});

	it('throws Conflict when an expected blob differs and passes when it matches', async () => {
		const readme = spawnSync('git', ['ls-tree', repo.commit, 'README.md'], {
			cwd: repo.dir,
			encoding: 'utf8'
		}).stdout.split(/\s+/)[2]!;
		const change: FileChange = {
			kind: 'write',
			path: 'README.md',
			content: enc('# moved on\n'),
			mode: '100644'
		};
		await refusal(
			applyChanges(base, [change], {
				expectedBlobs: new Map([['README.md', 'f'.repeat(40)]])
			}),
			'Conflict'
		);
		const ok = await applyChanges(base, [change], {
			expectedBlobs: new Map([['README.md', readme]])
		});
		expect(ok.noop).toBe(false);
	});
});
