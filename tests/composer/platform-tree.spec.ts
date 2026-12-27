import { describe, expect, it } from 'vitest';
import { phpOnlyTree } from '../../src/composer/platform-tree';
import { createMemoryHost } from '../../src/hosts/memory';
import { readBytes } from '../../src/storage/cas';
import { makeTree } from '../utils/tree';

const decoder = new TextDecoder();

describe('phpOnlyTree', () => {
	it('rewrites the platform check to php alone when a package names an extension', async () => {
		const host = createMemoryHost();
		const composer = JSON.stringify({ require: { php: '^8.3', 'ext-curl': '*' } });
		const installed = JSON.stringify({
			packages: [{ name: 'vendor/lib', require: { 'ext-xmlwriter': '*' } }]
		});
		const { handle, manifest } = await makeTree(host, {
			'composer.json': composer,
			'vendor/composer/installed.json': installed,
			'vendor/composer/platform_check.php': '<?php // the full check\n'
		});
		const out = await phpOnlyTree(handle, host);
		expect(out.digest).not.toBe(manifest.digest);
		const entry = (await host.trees.get(out.digest))!.entries.find(
			(e) => e.path === 'vendor/composer/platform_check.php'
		);
		const check = decoder.decode((await readBytes(host.blobs, entry!.digest!))!);
		expect(check).toContain('PHP_VERSION');
		expect(check).not.toMatch(/curl|xmlwriter/);
	});
});
