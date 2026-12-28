import { describe, expect, it } from 'vitest';
import type { BakeInput } from '../../../src/bake/types';
import { orderModules } from '../../../src/cms/drupal/split/order';
import { type ModuleInfo, scanModules } from '../../../src/cms/drupal/split/scan';
import { isBuildsmithError } from '../../../src/core/errors';
import type { TreeEntry } from '../../../src/core/types';
import { createMemoryBlobStore, putBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';

const enc = new TextEncoder();

async function treeOf(files: Record<string, string>): Promise<BakeInput> {
	const blobs = createMemoryBlobStore();
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		const bytes = enc.encode(text);
		const digest = await putBytes(blobs, bytes);
		entries.push({ path, mode: '100644', size: bytes.byteLength, digest });
	}
	return { tree: await buildManifest(entries), blobs };
}

function info(name: string, dependencies: string[] = [], implementer = false): ModuleInfo {
	return { name, dependencies, implementsModulesInstalled: implementer };
}

function hookOf(modules: ModuleInfo[], name: string): boolean {
	return modules.find((m) => m.name === name)!.implementsModulesInstalled;
}

async function errorOf(fn: () => unknown): Promise<unknown> {
	try {
		await fn();
	} catch (e) {
		return e;
	}
	return undefined;
}

describe('scanModules', () => {
	it('reads dependencies in list and inline form, without project prefix or version', async () => {
		const tree = await treeOf({
			'modules/a/a.info.yml':
				'name: A\ntype: module\ndependencies:\n  - drupal:views (>=1.0)\n  - token\n',
			'modules/b/b.info.yml': 'name: B\ntype: module\ndependencies: [a, "token:token"]\n'
		});

		const modules = await scanModules(tree);

		expect(modules.map((m) => [m.name, m.dependencies])).toEqual([
			['a', ['views', 'token']],
			['b', ['a', 'token']]
		]);
	});

	it('skips themes, profiles and anything under a tests directory', async () => {
		const tree = await treeOf({
			'themes/t/t.info.yml': 'name: T\ntype: theme\n',
			'profiles/p/p.info.yml': 'name: P\ntype: profile\n',
			'modules/a/tests/modules/t_test/t_test.info.yml': 'name: T test\ntype: module\n',
			'modules/a/a.info.yml': 'name: A\ntype: module\n'
		});

		expect((await scanModules(tree)).map((m) => m.name)).toEqual(['a']);
	});

	it('finds a procedural hook in .module, .install and an included .inc file', async () => {
		const tree = await treeOf({
			'modules/ma/ma.info.yml': 'name: MA\n',
			'modules/ma/ma.module': '<?php\nfunction ma_modules_installed(array $m, bool $s) {}\n',
			'modules/mb/mb.info.yml': 'name: MB\n',
			'modules/mb/mb.install': '<?php\nfunction mb_modules_installed(array $m, bool $s) {}\n',
			'modules/mc/mc.info.yml': 'name: MC\n',
			'modules/mc/mc.module': "<?php\nmodule_load_include('inc', 'mc', 'includes/mc');\n",
			'modules/mc/includes/mc.inc':
				'<?php\nfunction mc_modules_installed(array $m, bool $s) {}\n'
		});

		const modules = await scanModules(tree);

		expect(['ma', 'mb', 'mc'].map((n) => hookOf(modules, n))).toEqual([true, true, true]);
	});

	it('ignores a hook name that only appears in a comment or a string', async () => {
		const tree = await treeOf({
			'modules/md/md.info.yml': 'name: MD\n',
			'modules/md/md.module':
				"<?php\n// function md_modules_installed() {}\n$s = 'function md_modules_installed(';\n"
		});

		expect(hookOf(await scanModules(tree), 'md')).toBe(false);
	});

	it('finds the hook as a Hook attribute in either argument form only', async () => {
		const tree = await treeOf({
			'modules/me/me.info.yml': 'name: ME\n',
			'modules/me/src/Hook/Installed.php':
				"<?php\nclass Installed {\n  #[Hook('modules_installed')]\n  public function run() {}\n}\n",
			'modules/mf/mf.info.yml': 'name: MF\n',
			'modules/mf/src/Hook/Installed.php':
				'<?php\nclass Installed {\n  #[\\Drupal\\Core\\Hook\\Attribute\\Hook(hook: "modules_installed")]\n  public function run() {}\n}\n',
			'modules/mg/mg.info.yml': 'name: MG\n',
			'modules/mg/src/Hook/Other.php':
				"<?php\nclass Other {\n  #[Hook('module_preinstall')]\n  public function run() {}\n}\n"
		});

		const modules = await scanModules(tree);

		expect(['me', 'mf', 'mg'].map((n) => hookOf(modules, n))).toEqual([true, true, false]);
	});

	it('does not count a hook in a nested module against its parent', async () => {
		const tree = await treeOf({
			'modules/parent/parent.info.yml': 'name: Parent\n',
			'modules/parent/modules/child/child.info.yml': 'name: Child\n',
			'modules/parent/modules/child/src/Hook/Installed.php':
				"<?php\nclass Installed {\n  #[Hook('modules_installed')]\n  public function run() {}\n}\n"
		});

		const modules = await scanModules(tree);

		expect(hookOf(modules, 'child')).toBe(true);
		expect(hookOf(modules, 'parent')).toBe(false);
	});

	it('takes the copy of a module drupal would, and merges two at one level', async () => {
		const tree = await treeOf({
			'modules/contrib/a/a.info.yml': 'name: A\ndependencies: [x]\n',
			'core/modules/a/a.info.yml': 'name: A\ndependencies: [y]\n',
			'modules/contrib/b/b.info.yml': 'name: B\ndependencies: [x]\n',
			'modules/contrib/s/modules/b/b.info.yml': 'name: B\ndependencies: [y]\n',
			'modules/contrib/s/modules/b/b.module':
				'<?php function b_modules_installed($modules) {}\n'
		});

		const modules = await scanModules(tree);

		expect(modules.find((m) => m.name === 'a')!.dependencies).toEqual(['x']);
		expect(modules.find((m) => m.name === 'b')!.dependencies.sort()).toEqual(['x', 'y']);
		expect(hookOf(modules, 'b')).toBe(true);
	});
});

describe('orderModules', () => {
	it('puts an implementer and its dependencies first, dependencies before dependants', () => {
		const infos = [info('x', ['y'], true), info('y', ['z']), info('z'), info('w')];

		const order = orderModules(infos, ['x', 'y', 'z', 'w']);

		expect(order).toEqual({ first: [['z', 'y', 'x']], waves: [[['w']]] });
	});

	it('cuts the first wave into batches as well', () => {
		const infos = [info('x', ['y'], true), info('y', ['z']), info('z')];

		expect(orderModules(infos, ['x'], 2).first).toEqual([['z', 'y'], ['x']]);
	});

	it('leaves an implementer out of the first wave when the install list does not hold it', () => {
		const infos = [info('x', [], true), info('y')];

		expect(orderModules(infos, ['y'])).toEqual({ first: [], waves: [[['y']]] });
	});

	it('pulls a dependency that the install list omits into the install', () => {
		const infos = [info('x', ['y']), info('y')];

		expect(orderModules(infos, ['x'])).toEqual({ first: [], waves: [[['y']], [['x']]] });
	});

	it('puts independent modules in one batch and a dependant in a later wave', () => {
		const infos = [info('a'), info('b', ['a']), info('c')];

		expect(orderModules(infos, ['a', 'b', 'c'])).toEqual({
			first: [],
			waves: [[['a', 'c']], [['b']]]
		});
	});

	it('splits a wave into batches no larger than max', () => {
		const infos = ['a', 'b', 'c', 'd', 'e'].map((n) => info(n));

		const { waves } = orderModules(
			infos,
			infos.map((m) => m.name),
			2
		);

		expect(waves.map((wave) => wave.map((b) => b.length))).toEqual([[2, 2, 1]]);
	});

	it('defaults to 24 modules per batch', () => {
		const infos = Array.from({ length: 70 }, (_, i) => info(`m${String(i).padStart(3, '0')}`));

		const { waves } = orderModules(
			infos,
			infos.map((m) => m.name)
		);

		expect(waves[0]!.map((b) => b.length)).toEqual([24, 24, 22]);
	});

	it('never places a module in a wave that is not after the wave of each dependency', () => {
		const infos = [
			info('a'),
			info('b', ['a']),
			info('c', ['b', 'a']),
			info('d', ['c']),
			info('e'),
			info('f', ['e'], true),
			info('g', ['d', 'f'])
		];

		const { first, waves } = orderModules(
			infos,
			infos.map((m) => m.name),
			2
		);
		const early = first.flat();
		const placed = new Map<string, number>(early.map((n) => [n, -1]));
		waves.forEach((wave, i) => wave.flat().forEach((n) => placed.set(n, i)));

		for (const m of infos.filter((m) => !early.includes(m.name))) {
			for (const dep of m.dependencies) {
				expect(placed.get(dep)!).toBeLessThan(placed.get(m.name)!);
			}
		}
	});

	it('throws on a dependency cycle', async () => {
		const infos = [info('a', ['b']), info('b', ['a'])];

		const caught = await errorOf(() => orderModules(infos, ['a']));

		expect(isBuildsmithError(caught, 'Unsatisfiable')).toBe(true);
		expect((caught as Error).message).toContain('a > b > a');
	});

	it('throws when a dependency is not in the module list', () => {
		const infos = [info('x', ['nope'])];

		expect(() => orderModules(infos, ['x'])).toThrow(/x needs nope/);
	});

	it('throws when max is below one', () => {
		expect(() => orderModules([info('a')], ['a'], 0)).toThrow();
	});
});
