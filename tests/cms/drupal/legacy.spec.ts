import { describe, expect, it } from 'vitest';
import { anachronBootstrap } from '../../../src/cms/drupal/bootstrap';
import { applyLegacyRewrites, isLegacyTree } from '../../../src/cms/drupal/legacy';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { TreeHandle } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { readBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';

const enc = new TextEncoder();

const LEGACY = {
	'index.php': '<?php\n',
	'modules/block/block.info': 'name = Block\ncore = 7.x\n',
	'modules/block/block.module': '<?php\n$s{0};\n',
	'sites/default/settings.php': '<?php\n'
};

/** Stores `files`, runs the rewrite on them and returns the host, the tree and the result. */
async function rewrite(files: Record<string, string | Uint8Array>) {
	const host = createMemoryHost();
	const { handle, manifest } = await makeTree(host, files);
	const meter = new BudgetMeter(defaultBudget());
	const out = await applyLegacyRewrites({ tree: handle, host, meter });
	return { host, meter, out, original: handle, originalManifest: manifest };
}

/** The text of one file in a stored tree, read one byte per character. */
async function latin1(host: ReturnType<typeof createMemoryHost>, tree: TreeHandle, path: string) {
	const manifest = await host.trees.get(tree.digest);
	const entry = manifest?.entries.find((e) => e.path === path);
	if (entry?.digest === undefined) return undefined;
	const bytes = await readBytes(host.blobs, entry.digest);
	return bytes === null ? undefined : new TextDecoder('latin1').decode(bytes);
}

async function pathsOf(host: ReturnType<typeof createMemoryHost>, tree: TreeHandle) {
	const manifest = await host.trees.get(tree.digest);
	return manifest?.entries.map((entry) => entry.path) ?? [];
}

describe('isLegacyTree', () => {
	it('is true when a .info file has no .info.yml beside it', () => {
		expect(isLegacyTree(['modules/block/block.info'])).toBe(true);
	});

	it('is false when every .info file has its .info.yml', () => {
		expect(isLegacyTree(['modules/block/block.info', 'modules/block/block.info.yml'])).toBe(
			false
		);
		expect(isLegacyTree(['index.php'])).toBe(false);
	});
});

describe('applyLegacyRewrites', () => {
	it('leaves a tree without legacy files alone', async () => {
		const { out, meter, original } = await rewrite({ 'web/index.php': '<?php\n' });
		expect(out.tree.digest).toBe(original.digest);
		expect(out.applied).toBe(false);
		expect(out.relaxations).toEqual([]);
		expect(out.renameCoreCollisions).toBe(false);
		expect(meter.used.files).toBe(0);
	});

	it('writes the .info.yml beside a legacy .info and rewrites the syntax', async () => {
		const { host, out } = await rewrite(LEGACY);
		expect(out.applied).toBe(true);
		const paths = await pathsOf(host, out.tree);
		expect(paths).toContain('modules/block/block.info.yml');
		expect(await latin1(host, out.tree, 'modules/block/block.module')).toContain('$s[0];');
		expect(out.relaxations.map((r) => r.ruleId)).toEqual(
			expect.arrayContaining(['relax:legacy-syntax', 'relax:legacy-info'])
		);
	});

	it('names the contrib release for a dropped core module the tree depends on', async () => {
		const info = (name: string, ...dependencies: string[]) =>
			[
				`name = ${name}`,
				'core = 7.x',
				...dependencies.map((d) => `dependencies[] = ${d}`),
				''
			].join('\n');
		const { out } = await rewrite({
			'modules/data/data.info': info('data', 'rdf', 'drupal:forum', 'views', 'tracker'),
			'modules/data/data.module': '<?php\n',
			'modules/tracker/tracker.info': info('tracker'),
			'modules/tracker/tracker.module': '<?php\n'
		});
		expect(out.requires).toEqual({ 'drupal/forum': '1.0.6', 'drupal/rdf': '4.0.1' });
	});

	it('keeps the original tree and its manifest unchanged', async () => {
		const { host, out, original, originalManifest } = await rewrite(LEGACY);
		expect(out.tree.digest).not.toBe(original.digest);
		expect(await host.trees.get(original.digest)).toEqual(originalManifest);
	});

	it('adds the return types core declares and records it', async () => {
		const source =
			'<?php\nclass A implements \\IteratorAggregate {\n  public function getIterator() { return new \\ArrayIterator([]); }\n}\n';
		const { host, out } = await rewrite({ ...LEGACY, 'modules/block/block.module': source });
		expect(out.relaxations.map((r) => r.ruleId)).toContain('relax:return-types');
		expect(await latin1(host, out.tree, 'modules/block/block.module')).toContain(
			'getIterator(): \\Traversable'
		);
	});

	it('rewrites a file that is not utf-8 without changing its other bytes', async () => {
		// 0xe9 alone is latin-1, not utf-8
		const source = Uint8Array.from(
			'<?php\n// caf\xe9\nclass A implements \\IteratorAggregate {\n  public function getIterator() { return new \\ArrayIterator([]); }\n}\n',
			(char) => char.charCodeAt(0)
		);
		const { host, out } = await rewrite({ ...LEGACY, 'modules/block/block.module': source });
		const text = await latin1(host, out.tree, 'modules/block/block.module');
		expect(text).toContain('// caf\xe9\n');
		expect(text).toContain('getIterator(): \\Traversable');
	});

	it('moves an aliased module and turns the rename switch on', async () => {
		const { host, out } = await rewrite({
			...LEGACY,
			'modules/views/views.info': 'name = Views\ncore = 7.x\n',
			'modules/views/views.module': '<?php\n'
		});
		expect(out.renameCoreCollisions).toBe(true);
		expect(out.relaxations.map((r) => r.ruleId)).toContain('relax:core-collisions');
		expect(await pathsOf(host, out.tree)).toContain(
			'modules/anachron_views/anachron_views.info.yml'
		);
	});

	it('renames a function that collides with core in every file', async () => {
		const { host, out } = await rewrite({
			...LEGACY,
			'modules/views/views.info': 'name = Views\ncore = 7.x\n',
			'modules/views/views.module': '<?php\nfunction drupal_flush_all_caches() {}\n'
		});
		expect(
			await latin1(host, out.tree, 'modules/anachron_views/anachron_views.module')
		).toContain('function anachron_drupal_flush_all_caches() {}');
	});

	it('leaves the rename switch off and the names as they are when no module is aliased', async () => {
		const { host, out } = await rewrite({
			...LEGACY,
			'modules/block/block.module': '<?php\nfunction drupal_flush_all_caches() {}\n'
		});
		expect(out.renameCoreCollisions).toBe(false);
		expect(out.relaxations.map((r) => r.ruleId)).not.toContain('relax:core-collisions');
		expect(await latin1(host, out.tree, 'modules/block/block.module')).toContain(
			'function drupal_flush_all_caches() {}'
		);
	});

	it('counts the output files on the meter', async () => {
		const { host, out, meter } = await rewrite(LEGACY);
		expect(meter.used.files).toBe((await pathsOf(host, out.tree)).length);
	});

	it('stops with BudgetExhausted when the tree is larger than the memory budget', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, LEGACY);
		const meter = new BudgetMeter({ ...defaultBudget(), maxMemoryBytes: 16 });
		await expect(applyLegacyRewrites({ tree: handle, host, meter })).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
	});

	it('refuses a tree whose content is missing from the store', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, LEGACY);
		const blobs = { ...host.blobs, get: async () => null };
		await expect(
			applyLegacyRewrites({
				tree: handle,
				host: { ...host, blobs },
				meter: new BudgetMeter(defaultBudget())
			})
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});
});

describe('anachronBootstrap with the rename rule', () => {
	it('sets the rename switch when a core collision was relaxed', () => {
		expect(anachronBootstrap([{ ruleId: 'relax:core-collisions' }])).toEqual({
			path: 'buildsmith-bootstrap.php',
			contents: "<?php\n\n$GLOBALS['conf']['anachron_rename_core_collisions'] = true;\n"
		});
	});

	it('sets both switches when both rules applied', () => {
		const file = anachronBootstrap([
			{ ruleId: 'relax:core-gate' },
			{ ruleId: 'relax:core-collisions' }
		]);
		expect(file?.contents).toContain('anachron_ignore_core_requirement');
		expect(file?.contents).toContain('anachron_rename_core_collisions');
	});
});
