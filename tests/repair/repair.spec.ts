import { describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import type { TreeManifest } from '../../src/core/types';
import { createMemoryHost } from '../../src/hosts/memory';
import { repair } from '../../src/repair/repair';
import type { RepairContext } from '../../src/repair/types';
import { makeTree } from '../utils/tree';

const MIB3 = 3 * 1024 * 1024;

async function setup(files: Record<string, string>, bigPaths: string[] = []) {
	const host = createMemoryHost();
	const { manifest } = await makeTree(host, files);
	const tree: TreeManifest = {
		...manifest,
		entries: manifest.entries.map((entry) =>
			bigPaths.includes(entry.path) ? { ...entry, size: MIB3 } : entry
		)
	};
	const ctx: RepairContext = {
		stage: 'upload',
		tree,
		host,
		meter: new BudgetMeter(defaultBudget())
	};
	return { tree, ctx };
}

const paths = (tree: TreeManifest) => tree.entries.map((entry) => entry.path);

describe('repair', () => {
	it('leaves credential files out of the derived tree and keeps the input', async () => {
		const { tree, ctx } = await setup({
			'site/.env': 'DB_PASS=x',
			'site/web/sites/default/settings.php': '<?php',
			'site/web/modules/m/m.info.yml': 'name: m'
		});
		const out = await repair('upload.drop-secrets', { ...ctx, tree });
		expect(out.changes).toEqual([
			{ path: 'site/.env', kind: 'removed' },
			{ path: 'site/web/sites/default/settings.php', kind: 'removed' }
		]);
		expect(paths(out.tree)).toEqual(['site/web/modules/m/m.info.yml']);
		expect(out.done).toBe(true);
		expect(paths(tree)).toContain('site/.env');
	});

	it('is idempotent: a second run changes nothing and returns the same tree', async () => {
		const { tree, ctx } = await setup({ 'site/.env': 'x', 'site/a.txt': 'a' });
		const first = await repair('upload.drop-secrets', { ...ctx, tree });
		const second = await repair('upload.drop-secrets', { ...ctx, tree: first.tree });
		expect(second.changes).toEqual([]);
		expect(second.tree).toBe(first.tree);
	});

	it('reports the changes of a dry run and writes nothing', async () => {
		const { tree, ctx } = await setup({ 'site/.env': 'x', 'site/a.txt': 'a' });
		const out = await repair('upload.drop-secrets', { ...ctx, tree }, { dryRun: true });
		expect(out.changes).toEqual([{ path: 'site/.env', kind: 'removed' }]);
		expect(out.tree).toBe(tree);
		expect(paths(tree)).toContain('site/.env');
	});

	it('drops only the oversize files of a delivered package', async () => {
		const { tree, ctx } = await setup(
			{
				'web/modules/big/big.bin': 'x',
				'web/sites/default/files/movie.bin': 'x',
				'web/modules/small/small.txt': 'x'
			},
			['web/modules/big/big.bin', 'web/sites/default/files/movie.bin']
		);
		const out = await repair('delivery.drop-oversize', { ...ctx, tree, stage: 'preinstall' });
		expect(out.changes).toEqual([{ path: 'web/modules/big/big.bin', kind: 'removed' }]);
		expect(paths(out.tree)).toEqual([
			'web/modules/small/small.txt',
			'web/sites/default/files/movie.bin'
		]);
	});

	it('refuses an id no repair carries', async () => {
		const { tree, ctx } = await setup({ 'site/a.txt': 'a' });
		await expect(repair('upload.nope', { ...ctx, tree })).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
	});
});
