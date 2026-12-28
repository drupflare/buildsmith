import { describe, expect, it, vi } from 'vitest';
import { PATCHED_CORE_FILES, patchDrupalCore } from '../../../src/cms/drupal/core-patches';
import { digestOf } from '../../../src/core/hash';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes } from '../../../src/storage/cas';

const RENDERER = 'core/lib/Drupal/Core/Render/Renderer.php';
const BATCH = 'core/includes/batch.inc';
const GUZZLE = 'vendor/guzzlehttp/guzzle/src/Utils.php';
const INPUT = 'core/modules/views/src/Plugin/views/exposed_form/InputRequired.php';
const PAGE = 'core/modules/navigation/src/Plugin/TopBarItem/PageContext.php';

async function patched(sources: Record<string, string>) {
	const host = createMemoryHost();
	const entries = [];
	for (const [path, text] of Object.entries(sources)) {
		const bytes = new TextEncoder().encode(text);
		const digest = await putBytes(host.blobs, bytes);
		entries.push({ path, mode: '100644' as const, size: bytes.byteLength, digest });
	}
	const handle = await host.trees.put(entries);
	const tree = (await host.trees.get(handle.digest))!;
	const result = await patchDrupalCore({ tree, blobs: host.blobs });
	const text = Object.fromEntries(
		result.files.map((file) => [file.path, new TextDecoder().decode(file.bytes)])
	);
	return { ...result, text };
}

describe('wasm core patches', () => {
	it('names the core files it edits, and no vendor file', () => {
		expect(PATCHED_CORE_FILES).toEqual(expect.arrayContaining([RENDERER, BATCH, INPUT, PAGE]));
		expect(PATCHED_CORE_FILES).not.toContain(GUZZLE);
		expect(PATCHED_CORE_FILES.every((path) => path.startsWith('core/'))).toBe(true);
	});

	it('swaps the fiber class only in the files that start one', async () => {
		const source =
			'<?php\nnamespace A;\n$f = new \\Fiber(fn() => 1);\nif (\\Fiber::getCurrent()) { \\Fiber::suspend(); }\n';
		const result = await patched({ [RENDERER]: source, 'core/lib/Other.php': source });
		expect(result.applied).toEqual([RENDERER]);
		expect(result.text[RENDERER]).toContain('new \\PhpWasmSyncFiber(');
		expect(result.text[RENDERER]).not.toContain('\\Fiber::');
	});

	it('swaps every fiber outside core, and leaves tests and other files alone', async () => {
		const module =
			'<?php\nuse Fiber;\n$f = new Fiber(fn() => 1);\n$g = new \\Fiber(fn() => 2);\n';
		const canvas =
			'<?php\n$fiber = new \\Fiber(fn() => $component_tree->toRenderable($entity, $is_preview));\nwhile ($x) {}\nreturn $fiber->getReturn();\n';
		const at = 'web/modules/contrib';
		const result = await patched({
			'web/core/lib/Drupal.php': '<?php\n',
			[`${at}/x/src/A.php`]: module,
			[`${at}/x/tests/src/B.php`]: module,
			[`${at}/x/README.md`]: module,
			[`${at}/canvas/src/Plugin/DisplayVariant/CanvasPageVariant.php`]: canvas,
			'vendor/mcp/sdk/src/C.php': module
		});
		expect(result.applied.sort()).toEqual([
			'vendor/mcp/sdk/src/C.php',
			`${at}/canvas/src/Plugin/DisplayVariant/CanvasPageVariant.php`,
			`${at}/x/src/A.php`
		]);
		expect(result.text[`${at}/x/src/A.php`]).toContain('use PhpWasmSyncFiber as Fiber;');
		expect(result.text[`${at}/x/src/A.php`]).toContain('new \\PhpWasmSyncFiber(fn() => 2)');
		const page = result.text[`${at}/canvas/src/Plugin/DisplayVariant/CanvasPageVariant.php`]!;
		expect(page).toContain('\\PhpWasmSyncFiber::$handler = function ($instance)');
		expect(page).toContain('return $component_tree->toRenderable($entity, $is_preview);');
		expect(page).not.toContain('getReturn');
	});

	it('patches core under a composer project webroot', async () => {
		const result = await patched({
			'docroot/core/lib/Drupal.php': '<?php\nclass Drupal {}\n',
			[`docroot/${RENDERER}`]: '<?php\nnamespace A;\n$f = new \\Fiber(fn() => 1);\n'
		});
		expect(result.applied).toEqual([`docroot/${RENDERER}`]);
		expect(result.text[`docroot/${RENDERER}`]).toContain('new \\PhpWasmSyncFiber(');
	});

	it('keeps php variables in the text it inserts', async () => {
		const result = await patched({
			[BATCH]:
				"<?php\n    Timer::start('batch_processing');\n    if ($batch['progressive'] && Timer::read('batch_processing') > 1000) {\n",
			[GUZZLE]:
				'<?php\nclass U {\n    public static function chooseHandler(): callable\n    {\n',
			[INPUT]: '<?php\n    static $cache = NULL;\n',
			[PAGE]: '<?php\n    if (!$entity = $this->entityRouteHelper->getContentEntityFromRoute()) {\n      return $build;\n    }\n'
		});
		expect(result.text[BATCH]).toContain('    $cfw_batch_ops = 0;');
		expect(result.text[BATCH]).toContain('cfw_batch_yield(++$cfw_batch_ops)');
		expect(result.text[GUZZLE]).toContain('($cfw = \\cfw_guzzle_handler()) !== null');
		expect(result.text[INPUT]).toBe('<?php\n    $cache = NULL;\n');
		expect(result.text[PAGE]).toContain("$build['#cache']['tags'] = $entity->getCacheTags();");
	});

	it('qualifies bare calls in namespaced core code and leaves comments and methods', async () => {
		const path = 'core/lib/Call.php';
		const result = await patched({
			[path]: '<?php\nnamespace A;\n// call_user_func($a)\n$x = call_user_func_array($a, []);\n$o->call_user_func($a);\n'
		});
		expect(result.text[path]).toBe(
			'<?php\nnamespace A;\n// call_user_func($a)\n$x = \\call_user_func_array($a, []);\n$o->call_user_func($a);\n'
		);
	});

	it('changes nothing the second time', async () => {
		const first = await patched({
			[INPUT]: '<?php\n    static $cache = NULL;\n',
			[RENDERER]: '<?php\nnew \\Fiber(1);\n'
		});
		const second = await patched(first.text);
		expect(second.applied).toEqual([]);
	});

	it('fails the build when a release moved the code it edits', async () => {
		await expect(patched({ [BATCH]: '<?php\n// reshaped\n' })).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
	});

	it('keeps the patched files in tree order when many are read at once', async () => {
		const sources: Record<string, string> = { 'web/core/lib/Drupal.php': '<?php\n' };
		for (let i = 0; i < 60; i++) {
			const path = `web/modules/contrib/m/src/F${String(i).padStart(2, '0')}.php`;
			sources[path] = i % 7 === 0 ? `<?php\n$f = new \\Fiber(${i});\n` : `<?php\n// ${i}\n`;
		}
		const result = await patched(sources);
		expect(result.applied).toEqual(
			Object.keys(sources).filter((path) => sources[path]!.includes('Fiber'))
		);
	});

	it('names the first missing blob in tree order', async () => {
		const host = createMemoryHost();
		const missing = digestOf('sha256', new Uint8Array([1]));
		const paths = ['web/modules/contrib/a/src/A.php', 'web/modules/contrib/a/src/B.php'];
		const handle = await host.trees.put(
			paths.map((path) => ({ path, mode: '100644' as const, size: 1, digest: missing }))
		);
		const tree = (await host.trees.get(handle.digest))!;
		await expect(patchDrupalCore({ tree, blobs: host.blobs })).rejects.toThrow(
			`${paths[0]} is not in the store`
		);
	});

	it('decodes only the php files a patch can change', async () => {
		const host = createMemoryHost();
		const sources: Record<string, string> = {
			'core/lib/Drupal.php': '<?php\n',
			'web/modules/contrib/a/src/Plain.php': `<?php\n${'x'.repeat(4096)}\n`,
			'web/modules/contrib/a/src/Fiber.php': '<?php\n$f = new \\Fiber(1);\n',
			'web/modules/contrib/a/README.md': 'Fiber\n'
		};
		const entries = [];
		for (const [path, text] of Object.entries(sources)) {
			const bytes = new TextEncoder().encode(text);
			const digest = await putBytes(host.blobs, bytes);
			entries.push({ path, mode: '100644' as const, size: bytes.byteLength, digest });
		}
		const handle = await host.trees.put(entries);
		const tree = (await host.trees.get(handle.digest))!;
		const decode = vi.spyOn(TextDecoder.prototype, 'decode');
		try {
			const result = await patchDrupalCore({ tree, blobs: host.blobs });
			expect(result.applied).toEqual(['web/modules/contrib/a/src/Fiber.php']);
			expect(decode).toHaveBeenCalledTimes(2);
		} finally {
			decode.mockRestore();
		}
	});
});
