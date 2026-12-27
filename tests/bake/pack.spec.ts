import { inflateSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { ASSET_BYTES_LIMIT, packMember, perFilePack } from '../../src/bake/pack';
import {
	composerAutoloadFiles,
	drupalFullSet,
	drupalTraceSet,
	versionsHash
} from '../../src/cms/drupal/pack-rules';
import {
	isPackedFile as isJoomlaFile,
	packedPaths as joomlaPaths
} from '../../src/cms/joomla/pack-rules';
import { isPackedFile as isWordPressFile } from '../../src/cms/wordpress/pack-rules';
import { createMemoryHost } from '../../src/hosts/memory';
import { makeTree } from '../utils/tree';

type Entry = { p: string; o: number; c: number; l: number; s?: 1 };

/** The reader from the worker's `src/lazy-fs.ts`: a stored member is raw, the rest raw deflate. */
function readerOf(index: Entry[], blob: Uint8Array) {
	return (path: string) => {
		const e = index.find((x) => x.p === path);
		if (!e) return undefined;
		const member = blob.subarray(e.o, e.o + e.c);
		return e.s === 1 ? member : inflateSync(member, { out: new Uint8Array(e.l) });
	};
}

const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

describe('perFilePack', () => {
	it('writes an index the reader opens, with mtimes from the caller', async () => {
		const host = createMemoryHost();
		const code = '<?php\n'.padEnd(3000, 'return 1;\n');
		const { manifest } = await makeTree(host, {
			'core/a.php': code,
			'core/b.bin': 'xy',
			'x.txt': 'no'
		});
		const files = await perFilePack({ tree: manifest, blobs: host.blobs }, 'core', {
			include: (p) => !p.endsWith('.txt'),
			mtime: (p) => (p === 'core/a.php' ? 1798216053095 : 0)
		});
		expect(files.map((f) => f.path)).toEqual(['core.pf.bin', 'core.pf.json']);
		const [bin, json] = files.map((f) => f.bytes);
		const index = JSON.parse(text(json));
		expect(index.map((e: { p: string }) => e.p)).toEqual(['core/a.php', 'core/b.bin']);
		expect(index[0]).toMatchObject({ p: 'core/a.php', m: 1798216053095, l: code.length });
		expect(index[1]).toMatchObject({ s: 1, c: 2, l: 2 });
		expect(readerOf(index, bin!)('core/a.php')).toEqual(new TextEncoder().encode(code));
		expect(text(readerOf(index, bin!)('core/b.bin'))).toBe('xy');
	});

	it('strips comments from PHP members unless told not to', async () => {
		const host = createMemoryHost();
		const { manifest } = await makeTree(host, {
			'core/a.php': '<?php\n// drop\n$x = 1;\n',
			'core/b.yml': '# keep',
			'core/c.php': '<?php\n/** Plain. */\n'
		});
		const pack = async (stripComments?: boolean) => {
			const [bin, json] = await perFilePack({ tree: manifest, blobs: host.blobs }, 'core', {
				include: () => true,
				stripComments
			}).then((f) => f.map((x) => x.bytes));
			const index = JSON.parse(text(json));
			const read = readerOf(index, bin!);
			return {
				a: text(read('core/a.php')),
				b: text(read('core/b.yml')),
				c: text(read('core/c.php'))
			};
		};
		expect(await pack()).toEqual({
			a: '<?php\n \n$x = 1;\n',
			b: '# keep',
			c: '<?php\n \n'
		});
		expect(await pack(false)).toEqual({
			a: '<?php\n// drop\n$x = 1;\n',
			b: '# keep',
			c: '<?php\n/** Plain. */\n'
		});
	});

	it('refuses a cloud key under any file name, and packs other json', async () => {
		const host = createMemoryHost();
		const pack = async (body: object, path = 'data/billing.json') => {
			const { manifest } = await makeTree(host, { [path]: JSON.stringify(body) });
			return perFilePack({ tree: manifest, blobs: host.blobs }, 'core', {
				include: () => true
			});
		};
		const key = { type: 'service_account', private_key: 'x' };
		for (const path of ['data/billing.json', 'data/billing.json.bak', 'data/billing']) {
			await expect(pack(key, path)).rejects.toMatchObject({ code: 'PolicyDenied' });
		}
		await expect(pack({ type: 'service_account' })).resolves.toHaveLength(2);
	});

	it('refuses a pack over the asset limit', async () => {
		const host = createMemoryHost();
		const { manifest } = await makeTree(host, {
			'a.bin': crypto.getRandomValues(new Uint8Array(4096))
		});
		await expect(
			perFilePack({ tree: manifest, blobs: host.blobs }, 'core', {
				include: () => true,
				limit: 1024
			})
		).rejects.toMatchObject({ code: 'BudgetExhausted' });
		expect(ASSET_BYTES_LIMIT).toBe(25 * 1024 * 1024);
	});

	it('reads a member by path and returns null for one the index lacks', async () => {
		const host = createMemoryHost();
		const { manifest } = await makeTree(host, { 'a.php': '<?php echo 1;' });
		const [bin, json] = await perFilePack({ tree: manifest, blobs: host.blobs }, 'core', {
			include: () => true
		}).then((f) => f.map((x) => x.bytes));
		const index = JSON.parse(text(json));
		expect(text((await packMember(index, bin!, 'a.php'))!)).toBe('<?php echo 1;');
		expect(await packMember(index, bin!, 'missing.php')).toBeNull();
	});
});

describe('drupal pack rules', () => {
	it('keeps credentials, databases and uploads out of both sets', () => {
		const secret = [
			'.env',
			'auth.json',
			'sites/default/settings.local.php',
			'sites/default/settings.php.bak',
			'sites/other.example/settings.php',
			'sites/default/settings/local.settings.php',
			'sites/default/local.settings.php',
			'sites/default/secrets.php',
			'local.settings.php',
			'data/service-account.json',
			'sites/default/files/.ht.sqlite',
			'sites/default/files/private/report.pdf',
			'keys/deploy.pem',
			'backup/site.sql.gz',
			'config/sync/system.site.yml',
			'config/system.site.yml',
			'config/default/smtp.settings.yml',
			'private/report.pdf'
		];
		const needed = [
			'sites/default/settings.php',
			'sites/default/files/php/twig/abc',
			'core/modules/settings_tray/settings_tray.api.php',
			// a module's own defaults are not the site's export
			'core/modules/system/config/install/system.site.yml',
			'sites/default/default.settings.php',
			'sites/default/services.yml',
			'sites/all/modules/custom/shop/shop.module'
		];
		const all = [...secret, ...needed];

		for (const set of [drupalFullSet(all), drupalTraceSet(all, all)]) {
			expect(set).toEqual(expect.arrayContaining(needed));
			expect(set.filter((path) => secret.includes(path))).toEqual([]);
		}
	});

	const tree = [
		'core/lib/Drupal.php',
		'core/lib/Drupal/Foo.php',
		'core/lib/Drupal/Exception/BarException.php',
		'core/lib/Drupal/Hello.php',
		'core/modules/ckeditor5/ckeditor5.info.yml',
		'core/modules/ckeditor5/ckeditor5.js',
		'core/modules/foo/components/card/card.component.yml',
		'core/modules/foo/components/card/card.css',
		'core/modules/foo/components/card/card.js',
		'extra/x.php',
		'core/assets/vendor/ckeditor5/ckeditor5-dll/translations/fr.js',
		'core/modules/foo/tests/FooTest.php',
		'core/modules/foo/logo.png',
		'core/modules/foo/foo.module',
		'modules/contrib/pathauto/pathauto.module',
		'modules/contrib/pathauto/logo.png',
		'vendor/symfony/polyfill-mbstring/Mbstring.php',
		'vendor/doctrine/lexer/src/Lexer.php',
		'vendor/doctrine/lexer/tests/LexerTest.php',
		'vendor/league/csv/shim.php',
		'vendor/league/csv/src/Reader.php',
		'vendor/composer/autoload_files.php',
		'sites/default/files/php/twig/x.php',
		'core/includes/install.inc',
		'core/misc/x.svg',
		'composer.json'
	];

	it('full set drops tests and browser files and keeps svg', () => {
		const full = drupalFullSet([...tree, 'tests/root.php', 'core/x/.git/y.php']);
		expect(full).not.toContain('core/modules/foo/tests/FooTest.php');
		expect(full).not.toContain('core/modules/foo/logo.png');
		expect(full).not.toContain('tests/root.php');
		expect(full).not.toContain('core/x/.git/y.php');
		expect(full).toContain('core/misc/x.svg');
		expect(full).toContain('core/modules/foo/foo.module');
		// php stats a component's assets and lists the translations, so both ship without a trace
		expect(full).toContain('core/modules/foo/components/card/card.css');
		expect(full).toContain('core/assets/vendor/ckeditor5/ckeditor5-dll/translations/fr.js');
		expect(full).not.toContain('core/modules/ckeditor5/ckeditor5.js');
	});

	it('trace set completes the packages and kinds of file a trace cannot see', () => {
		const autoload = "<?php $vendorDir = 'x'; $b = $baseDir . '/extra/x.php';";
		const out = drupalTraceSet(
			tree,
			[
				'core/lib/Drupal.php',
				'vendor/doctrine/lexer/src/Lexer.php',
				'sites/default/files/a.php',
				'/abs.php'
			],
			autoload
		);
		expect(out).toContain('vendor/doctrine/lexer/src/Lexer.php');
		expect(out).not.toContain('vendor/doctrine/lexer/tests/LexerTest.php');
		expect(out).toContain('core/lib/Drupal/Exception/BarException.php');
		expect(out).toContain('core/modules/ckeditor5/ckeditor5.info.yml');
		expect(out).toContain('modules/contrib/pathauto/pathauto.module');
		expect(out).not.toContain('modules/contrib/pathauto/logo.png');
		expect(out).toContain('vendor/symfony/polyfill-mbstring/Mbstring.php');
		expect(out).toContain('core/includes/install.inc');
		expect(out).toContain('core/modules/foo/components/card/card.css');
		expect(out).toContain('core/modules/foo/components/card/card.js');
		expect(out).toContain('core/assets/vendor/ckeditor5/ckeditor5-dll/translations/fr.js');
		expect(out).toContain('extra/x.php');
		expect(out).not.toContain('core/lib/Drupal/Foo.php');
		expect(out).not.toContain('core/modules/foo/foo.module');
		expect(out.some((p) => p.startsWith('sites/default/files/'))).toBe(false);
		expect(out).toEqual([...out].sort());
	});

	it('finds composer autoload entries and reads their vendor path', () => {
		expect(
			composerAutoloadFiles(
				"$vendorDir . '/a/b.php', $baseDir . '/c.php', $vendorDir . '/a/b.php'"
			)
		).toEqual(['c.php', 'vendor/a/b.php']);
	});

	it('reads VERSIONS_HASH from the packed DrupalInstalled.php', async () => {
		const host = createMemoryHost();
		const { manifest } = await makeTree(host, {
			'vendor/drupal/DrupalInstalled.php': "<?php class D { const VERSIONS_HASH = 'abc123'; }"
		});
		const [bin, json] = await perFilePack({ tree: manifest, blobs: host.blobs }, 'core', {
			include: () => true
		}).then((f) => f.map((x) => x.bytes));
		expect(await versionsHash(JSON.parse(text(json)), bin!)).toBe('abc123');
	});
});

describe('wordpress and joomla pack rules', () => {
	it('wordpress keeps php and the files PHP opens, and drops browser files', () => {
		expect(isWordPressFile('wp-includes/class-wp.php')).toBe(true);
		expect(isWordPressFile('wp-content/themes/t/style.css')).toBe(true);
		expect(isWordPressFile('wp-content/themes/t/style.min.css')).toBe(true);
		expect(isWordPressFile('wp-content/themes/t/theme.json')).toBe(true);
		expect(isWordPressFile('wp-includes/js/wp-emoji-loader.min.js')).toBe(true);
		expect(isWordPressFile('wp-includes/js/jquery.js')).toBe(false);
		expect(isWordPressFile('wp-includes/js/x.json')).toBe(false);
		expect(isWordPressFile('wp-content/themes/t/index.html')).toBe(true);
		expect(isWordPressFile('wp-includes/images/x.png')).toBe(false);
		expect(isWordPressFile('wp-admin/css/colors.css')).toBe(false);
	});

	it('joomla skips installation and test trees and keeps its parsed files', () => {
		expect(isJoomlaFile('libraries/src/Foo.php')).toBe(true);
		expect(isJoomlaFile('installation/index.php')).toBe(false);
		expect(isJoomlaFile('libraries/vendor/x/tests/T.php')).toBe(false);
		expect(isJoomlaFile('media/system/js/a.js')).toBe(false);
		expect(isJoomlaFile('libraries/vendor/composer/installed.json')).toBe(true);
		expect(isJoomlaFile('joomla.asset.json')).toBe(true);
		expect(isJoomlaFile('media/x/joomla.asset.json')).toBe(true);
		expect(isJoomlaFile('composer.lock')).toBe(false);
		expect(joomlaPaths(['b.php', 'a.xml', 'installation/x.php'])).toEqual(['a.xml', 'b.php']);
	});
});
