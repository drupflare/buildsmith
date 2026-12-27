import { describe, expect, it } from 'vitest';
import { phpOnlyTree, servedTree, webrootOf } from '../../scripts/wasm-drupal';
import { createMemoryHost } from '../../src/hosts/memory';
import { readBytes } from '../../src/storage/cas';
import { makeTree } from '../utils/tree';

const decoder = new TextDecoder();

describe('servedTree', () => {
	it('serves the installed settings as the site settings, with the extra php last', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'docroot/index.php': '<?php',
			'installed-settings.php': '<?php $databases = [];\n'
		});
		const out = await servedTree(handle, 'docroot', "$settings['x'] = 1;\n", host);
		const manifest = await host.trees.get(out.digest);
		const entry = manifest!.entries.find(
			(e) => e.path === 'docroot/sites/default/settings.php'
		);
		const text = decoder.decode((await readBytes(host.blobs, entry!.digest!))!);
		expect(text.startsWith('<?php $databases = [];')).toBe(true);
		expect(text).toContain("$settings['hash_salt']");
		expect(text.endsWith("$settings['x'] = 1;\n")).toBe(true);
	});

	it('finds the web root by its index.php', async () => {
		const host = createMemoryHost();
		const { manifest } = await makeTree(host, { 'docroot/index.php': '<?php' });
		expect(webrootOf(manifest)).toBe('docroot');
	});

	it('returns the same tree when there is no platform check to write', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, { 'composer.json': '{}' });
		expect(await phpOnlyTree(handle, host)).toEqual(handle);
	});
});
