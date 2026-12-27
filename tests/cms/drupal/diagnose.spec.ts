import { describe, expect, it } from 'vitest';
import { parseLock } from '../../../src/composer/lock';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { TreeManifest } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { diagnose } from '../../../src/repair/diagnose';
import type { DiagnoseInput, Stage } from '../../../src/repair/types';
import { makeTree } from '../../utils/tree';

const CORE = "<?php\nfinal class Drupal {\n\tconst VERSION = '11.0.0';\n}";

function lockOf(packages: Record<string, string>): string {
	return JSON.stringify({
		'content-hash': 'x',
		packages: Object.entries(packages).map(([name, version]) => ({ name, version })),
		'packages-dev': [],
		'minimum-stability': 'stable',
		platform: {}
	});
}

const RUNTIME = parseLock(
	JSON.parse(lockOf({ 'drupal/token': '4.0.0', 'drupal/core': '11.0.0' })) as object
);

async function tree(files: Record<string, string>) {
	const host = createMemoryHost();
	const { manifest } = await makeTree(host, files);
	return { host, tree: manifest as TreeManifest };
}

async function run(
	stage: Stage,
	files: Record<string, string>,
	runtime?: DiagnoseInput['runtime']
) {
	const { host, tree: manifest } = await tree(files);
	return diagnose({
		stage,
		tree: manifest,
		host,
		meter: new BudgetMeter(defaultBudget()),
		...(runtime ? { runtime } : {})
	});
}

describe('drupal diagnose', () => {
	it('blocks a site whose composer.json names no core', async () => {
		const { findings } = await run('preinstall', {
			'site/composer.json': '{"require":{"drupal/token":"^4"}}',
			'site/web/core/lib/Drupal.php': CORE
		});
		expect(findings).toContainEqual(
			expect.objectContaining({
				code: 'core-requirement-missing',
				severity: 'block',
				file: 'site/composer.json',
				package: 'drupal/core',
				repair: null
			})
		);
	});

	it('blocks a core requirement that does not admit Drupal 11', async () => {
		const { findings } = await run('preinstall', {
			'site/composer.json': '{"require":{"drupal/core-recommended":"^10.3"}}',
			'site/web/core/lib/Drupal.php': CORE
		});
		expect(findings).toContainEqual(
			expect.objectContaining({
				code: 'core-requirement-unsupported',
				severity: 'block',
				detail: expect.stringContaining('^10.3')
			})
		);
	});

	it('accepts a core requirement that admits Drupal 11', async () => {
		const { findings } = await run('preinstall', {
			'site/composer.json': '{"require":{"drupal/core-recommended":"^11.0 || ^10.3"}}',
			'site/web/core/lib/Drupal.php': CORE
		});
		expect(findings.some((f) => f.code.startsWith('core-requirement'))).toBe(false);
	});

	it('warns when a tree package is at another version than the runtime carries', async () => {
		const { findings } = await run(
			'preinstall',
			{
				'site/composer.json': '{"require":{"drupal/core-recommended":"^11.0"}}',
				'site/web/core/lib/Drupal.php': CORE,
				'site/composer.lock': lockOf({ 'drupal/token': '3.0.0', 'drupal/other': '1.0.0' })
			},
			RUNTIME
		);
		expect(findings.filter((f) => f.code === 'package-version-differs')).toEqual([
			expect.objectContaining({
				package: 'drupal/token',
				file: 'site/composer.lock',
				severity: 'warn',
				repair: null
			})
		]);
	});

	it('blocks a contributed dependency that neither the tree nor the runtime carries', async () => {
		const info =
			"name: Mine\ntype: module\ndependencies:\n  - 'ghostproject:ghost'\n  - 'token:token'\n";
		const { findings, unchecked } = await run(
			'preinstall',
			{
				'site/composer.json': '{"require":{"drupal/core-recommended":"^11.0"}}',
				'site/web/core/lib/Drupal.php': CORE,
				'site/web/modules/custom/mine/mine.info.yml': info,
				'site/config/sync/core.extension.yml': 'module:\n  mine: 0\ntheme: {}\n'
			},
			RUNTIME
		);
		expect(findings).toContainEqual(
			expect.objectContaining({
				code: 'extension-dependency-missing',
				package: 'drupal/ghostproject',
				file: 'site/web/modules/custom/mine/mine.info.yml',
				severity: 'block'
			})
		);
		expect(findings.some((f) => f.package === 'drupal/token')).toBe(false);
		expect(unchecked).toEqual([]);
	});

	it('does not warn about a dependency of an optional submodule the site does not enable', async () => {
		const info = "name: Demo\ntype: module\ndependencies:\n  - 'search_api:search_api'\n";
		const { findings, unchecked } = await run(
			'preinstall',
			{
				'site/composer.json': '{"require":{"drupal/core-recommended":"^11.0"}}',
				'site/web/core/lib/Drupal.php': CORE,
				'site/config/sync/core.extension.yml': 'module:\n  mine: 0\ntheme: {}\n',
				'site/web/modules/contrib/monitoring/modules/demo/monitoring_demo.info.yml': info
			},
			RUNTIME
		);
		expect(findings).toEqual([]);
		expect(unchecked).toEqual([]);
	});

	it('says the enabled state is unknown when the tree has no config export, and does not warn', async () => {
		const info = "name: Mine\ntype: module\ndependencies:\n  - 'ghostproject:ghost'\n";
		const { findings, unchecked } = await run(
			'preinstall',
			{
				'site/composer.json': '{"require":{"drupal/core-recommended":"^11.0"}}',
				'site/web/core/lib/Drupal.php': CORE,
				'site/web/modules/custom/mine/mine.info.yml': info
			},
			RUNTIME
		);
		expect(findings).toEqual([]);
		expect(unchecked).toEqual([
			{
				id: 'extension-dependency',
				needs: [
					'the enabled extensions, from a core.extension.yml, to tell an enabled extension from an optional one'
				]
			}
		]);
	});

	it('lists a bare dependency and a missing runtime as unchecked, never as passed', async () => {
		const info =
			"name: Mine\ntype: module\ndependencies:\n  - 'ghostproject:ghost'\n  - views\n";
		const { findings, unchecked } = await run('preinstall', {
			'site/composer.json': '{"require":{"drupal/core-recommended":"^11.0"}}',
			'site/web/core/lib/Drupal.php': CORE,
			'site/web/modules/custom/mine/mine.info.yml': info
		});
		expect(findings.some((f) => f.code === 'extension-dependency-missing')).toBe(false);
		expect(unchecked).toEqual([
			{
				id: 'extension-dependency',
				needs: [
					'the core module list, to tell a core module from a missing one',
					'the runtime lock'
				]
			}
		]);
	});

	it('leaves a current module with nothing to rewrite unflagged', async () => {
		const { findings, unchecked } = await run('build', {
			'site/web/modules/custom/mod/mod.info.yml':
				'name: Mod\ntype: module\ncore_version_requirement: ^11\n',
			'site/web/modules/custom/mod/mod.module':
				'<?php\nfunction mod_help() {\n\treturn 1;\n}\n'
		});
		expect(findings.some((f) => f.code === 'code-refused')).toBe(false);
		expect(unchecked.some((u) => u.id === 'code-refused')).toBe(false);
	});

	it('runs the legacy rewrite on a Drupal 7 module without failing the diagnose', async () => {
		const { findings } = await run('build', {
			'site/web/modules/legacy/legacy.info': 'name = Legacy\ncore = 7.x\n',
			'site/web/modules/legacy/legacy.module':
				'<?php\nfunction legacy_help() {\n\treturn 1;\n}\n'
		});
		expect(Array.isArray(findings)).toBe(true);
		expect(findings.every((f) => f.severity !== 'block')).toBe(true);
	});
});
