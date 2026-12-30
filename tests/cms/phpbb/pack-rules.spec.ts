import { describe, expect, it } from 'vitest';
import { isPackedFile, packedPaths } from '../../../src/cms/phpbb/pack-rules';

describe('isPackedFile', () => {
	it('carries the code, the templates and the vendor metadata', () => {
		for (const path of [
			'index.php',
			'phpbb/config/config.php',
			'includes/functions.php',
			'styles/prosilver/template/index_body.html',
			'vendor/composer/installed.json',
			'composer.json'
		]) {
			expect(isPackedFile(path), path).toBe(true);
		}
	});

	it('leaves out the root config.php, the installer and the runtime directories', () => {
		for (const path of [
			'config.php',
			'install/phpbbcli.php',
			'install/index.php',
			'cache/production/container.php',
			'store/a.txt',
			'files/upload.bin',
			'images/avatars/upload/1.png'
		]) {
			expect(isPackedFile(path), path).toBe(false);
		}
	});

	it('leaves out test and docs directories wherever they sit', () => {
		expect(isPackedFile('vendor/symfony/x/Tests/FooTest.php')).toBe(false);
		expect(isPackedFile('vendor/x/docs/readme.php')).toBe(false);
	});

	it('leaves static browser files out of the pack', () => {
		expect(isPackedFile('styles/prosilver/theme/common.css')).toBe(false);
		expect(isPackedFile('assets/javascript/core.js')).toBe(false);
	});
});

describe('packedPaths', () => {
	it('filters and sorts the tree', () => {
		expect(packedPaths(['b.php', 'config.php', 'a.php', 'install/x.php'])).toEqual([
			'a.php',
			'b.php'
		]);
	});
});
