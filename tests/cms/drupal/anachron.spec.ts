import { describe, expect, it } from 'vitest';
import type { BakeInput } from '../../../src/bake/types';
import {
	type AnachronPackage,
	anachronLoadPhp,
	anachronMount
} from '../../../src/cms/drupal/anachron-asset';
import { anachronNeed } from '../../../src/cms/drupal/anachron-need';
import type { TreeEntry } from '../../../src/core/types';
import { createMemoryBlobStore, putBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';

const enc = new TextEncoder();
const dec = new TextDecoder();

async function inputOf(files: Record<string, string | null>): Promise<BakeInput> {
	const blobs = createMemoryBlobStore();
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		if (text === null) {
			entries.push({ path, mode: '100644', size: 0 });
			continue;
		}
		const bytes = enc.encode(text);
		const digest = await putBytes(blobs, bytes);
		entries.push({ path, mode: '100644', size: bytes.byteLength, digest });
	}
	return { tree: await buildManifest(entries), blobs };
}

const CORE = {
	'core/lib/Drupal.php': "<?php\nfinal class Drupal {\n\tconst VERSION = '11.2.0';\n}\n",
	'core/includes/bootstrap.inc': '<?php\nfunction t($string) {}\n'
};

const PACKAGE: AnachronPackage = {
	version: '1.0.0',
	autoload: {
		'psr-4': { 'Drupflare\\Anachron\\': 'src/' },
		files: ['drupflare-settings.php', 'src/Php/polyfills.php', 'src/Drupal/bootstrap.php']
	},
	sources: [
		{
			path: 'src/Php/polyfills.php',
			source: "<?php\nif (!function_exists('variable_get')) {\n\tfunction variable_get($n, $d = null) {}\n}\nfunction t($s) {}\n"
		}
	]
};

describe('anachronNeed', () => {
	it('leaves a core-only tree alone, including its own calls to t()', async () => {
		const tree = await inputOf({
			...CORE,
			'modules/custom/shop/shop.module': "<?php\nfunction shop_x() { return t('x'); }\n",
			'modules/custom/shop/shop.info.yml': 'name: Shop\ncore_version_requirement: ^11\n'
		});

		expect(await anachronNeed(tree, PACKAGE)).toEqual({
			needed: false,
			legacyFields: false,
			reasons: []
		});
	});

	it('needs anachron, with the legacy switch, for a Drupal 7 info file', async () => {
		const tree = await inputOf({ ...CORE, 'sites/all/modules/old/old.info': 'name = Old' });

		const need = await anachronNeed(tree, PACKAGE);

		expect(need.needed).toBe(true);
		expect(need.legacyFields).toBe(true);
		expect(need.reasons).toEqual(['Drupal 7 info file sites/all/modules/old/old.info']);
	});

	it('needs anachron when a requirement does not admit the tree core', async () => {
		const tree = await inputOf({
			...CORE,
			'modules/contrib/pathauto/pathauto.info.yml':
				'name: Pathauto\ncore_version_requirement: ^10.3\n'
		});

		const need = await anachronNeed(tree, PACKAGE);

		expect(need.needed).toBe(true);
		expect(need.legacyFields).toBe(false);
		expect(need.reasons).toEqual([
			'modules/contrib/pathauto/pathauto.info.yml needs core ^10.3, not 11.2.0'
		]);
	});

	it('needs anachron when an info.yml names no core requirement', async () => {
		const tree = await inputOf({
			...CORE,
			'modules/custom/shop/shop.info.yml': 'name: Shop\n'
		});

		expect((await anachronNeed(tree, PACKAGE)).reasons).toEqual([
			'modules/custom/shop/shop.info.yml names no core_version_requirement'
		]);
	});

	it('counts an unreadable info.yml and an unknown core version as needed', async () => {
		const unreadable = await anachronNeed(
			await inputOf({ ...CORE, 'modules/custom/shop/shop.info.yml': null }),
			PACKAGE
		);
		const noCore = await anachronNeed(
			await inputOf({
				'modules/custom/shop/shop.info.yml': 'name: Shop\ncore_version_requirement: ^11\n'
			}),
			PACKAGE
		);

		expect(unreadable.needed).toBe(true);
		expect(unreadable.reasons).toEqual(['modules/custom/shop/shop.info.yml cannot be read']);
		expect(noCore.needed).toBe(true);
		expect(noCore.reasons[0]).toContain('the core version is unknown');
	});

	it('needs anachron when a custom file calls a function only anachron defines', async () => {
		const tree = await inputOf({
			...CORE,
			'modules/custom/shop/shop.module':
				"<?php\nfunction shop_x() { return variable_get('a'); }\n",
			'modules/custom/shop/shop.info.yml': 'name: Shop\ncore_version_requirement: ^11\n'
		});

		const need = await anachronNeed(tree, PACKAGE);

		expect(need.needed).toBe(true);
		expect(need.reasons).toEqual(['modules/custom/shop/shop.module calls variable_get()']);
	});

	it('ignores test fixtures, which a site never runs', async () => {
		const tree = await inputOf({
			...CORE,
			'modules/contrib/ctools/modules/block/tests/modules/fixture/fixture.info.yml':
				'name: F\n',
			'modules/contrib/ctools/modules/block/tests/src/Test.php':
				"<?php\nvariable_get('a');\n",
			'modules/contrib/ctools/ctools.info.yml': 'name: C\ncore_version_requirement: ^11\n'
		});

		expect((await anachronNeed(tree, PACKAGE)).needed).toBe(false);
	});

	it('ignores a call inside a method or after an arrow', async () => {
		const tree = await inputOf({
			...CORE,
			'modules/custom/shop/src/Shop.php':
				'<?php\nclass Shop {\n\tpublic function variable_get() {}\n\tfunction run() { $this->variable_get(); }\n}\n',
			'modules/custom/shop/shop.info.yml': 'name: Shop\ncore_version_requirement: ^11\n'
		});

		expect((await anachronNeed(tree, PACKAGE)).needed).toBe(false);
	});

	it('ignores calls named in comments and in api.php documentation', async () => {
		const tree = await inputOf({
			...CORE,
			'modules/contrib/shop/shop.module':
				"<?php\n// variable_get('a') is gone\n/** @see variable_get() */\n# variable_get()\n",
			'modules/contrib/shop/shop.api.php': "<?php\nvariable_get('a');\n",
			'modules/contrib/shop/shop.info.yml': 'name: Shop\ncore_version_requirement: ^11\n'
		});

		expect((await anachronNeed(tree, PACKAGE)).reasons).toEqual([]);
	});
});

describe('anachron mount and load', () => {
	it('leaves the legacy field switch out of the settings when the tree has no Drupal 7 code', () => {
		const withLegacy = anachronMount(PACKAGE, true);
		const without = anachronMount(PACKAGE, false);
		const settings = (files: typeof withLegacy) =>
			dec.decode(files.find((file) => file.path.endsWith('/drupflare-settings.php'))!.bytes);

		expect(settings(withLegacy)).toContain('anachron_legacy_field_access');
		expect(settings(without)).not.toContain('anachron_legacy_field_access');
		expect(settings(without)).toContain('anachron_ignore_core_requirement');
	});

	it('mounts the package sources under vendor/drupflare/anachron', () => {
		const paths = anachronMount(PACKAGE, false).map((file) => file.path);

		expect(paths).toEqual([
			'vendor/drupflare/anachron/drupflare-settings.php',
			'vendor/drupflare/anachron/src/Php/polyfills.php'
		]);
	});

	it('loads the PSR-4 root, then each autoload file in composer order', () => {
		expect(anachronLoadPhp(PACKAGE)).toBe(
			[
				'$class_loader->addPsr4("Drupflare\\\\Anachron\\\\", $app_root . "/vendor/drupflare/anachron/src/");',
				'foreach (["drupflare-settings.php", "src/Php/polyfills.php", "src/Drupal/bootstrap.php"] as $file) {',
				'\trequire_once $app_root . "/vendor/drupflare/anachron/" . $file;',
				'}',
				''
			].join('\n')
		);
	});
});
