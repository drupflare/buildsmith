import { gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { createMemoryHost } from '../../src/hosts/memory';
import { detect, unrecognizedOf } from '../../src/project/detect';
import { makeTree } from '../utils/tree';

const enc = (text: string) => new TextEncoder().encode(text);

async function detectFiles(files: Record<string, string | Uint8Array>) {
	const host = createMemoryHost();
	const { manifest } = await makeTree(host, files);
	return detect(manifest, host);
}

describe('detect', () => {
	it('finds a Drupal composer project under a wrapper folder', async () => {
		const found = await detectFiles({
			'wrap/composer.json': '{"type":"project"}',
			'wrap/web/core/lib/Drupal.php':
				"<?php\nfinal class Drupal {\n\tconst VERSION = '10.3.1';\n}",
			'wrap/web/sites/default/files/logo.png': 'png',
			'wrap/backup/site.sql': 'CREATE TABLE node (nid int);',
			// larger than the site's dump, and still not the database
			'wrap/web/modules/custom/shop/shop.info.yml': 'type: module',
			'wrap/web/modules/custom/shop/data/seed.sql': `CREATE TABLE seed (a int);${' '.repeat(200)}`
		});
		expect(found).toMatchObject({
			cms: 'drupal',
			version: '10.3.1',
			kind: 'site',
			root: 'wrap',
			webroot: 'web',
			hasLock: false,
			dbDumpPath: 'wrap/backup/site.sql',
			filesPath: 'wrap/web/sites/default/files',
			problems: []
		});
	});

	it('reads the install profile from an exported config directory', async () => {
		const found = await detectFiles({
			'web/core/lib/Drupal.php':
				"<?php\nfinal class Drupal {\n\tconst VERSION = '11.4.0';\n}",
			'config/sync/core.extension.yml': 'module:\n  node: 0\nprofile: umami\n'
		});
		expect(found.profile).toBe('umami');
	});

	it('reads a Drupal 7 tree at the tree root', async () => {
		const found = await detectFiles({
			'includes/bootstrap.inc': "<?php\ndefine('VERSION', '7.94');",
			'sites/default/files/a.txt': 'a',
			'site.sql': 'CREATE TABLE users (uid int);'
		});
		expect(found).toMatchObject({
			cms: 'drupal',
			version: '7.94',
			kind: 'site',
			root: '',
			webroot: '',
			dbDumpPath: 'site.sql',
			filesPath: 'sites/default/files'
		});
	});

	it('keeps a hosting layout and finds the dump beside the webroot', async () => {
		const found = await detectFiles({
			'public_html/wp-includes/version.php': "<?php\n$wp_version = '6.4.2';",
			'public_html/wp-content/uploads/2024/a.jpg': 'jpg',
			'mysql/database.sql': 'CREATE TABLE posts (id int);'
		});
		expect(found).toMatchObject({
			cms: 'wordpress',
			version: '6.4.2',
			kind: 'site',
			root: '',
			webroot: 'public_html',
			dbDumpPath: 'mysql/database.sql',
			filesPath: 'public_html/wp-content/uploads'
		});
	});

	it('reads the Joomla version from its Version class', async () => {
		const found = await detectFiles({
			'libraries/src/Version.php':
				'<?php\nfinal class Version {\n\tpublic const MAJOR_VERSION = 5;\n\tpublic const MINOR_VERSION = 0;\n\tpublic const PATCH_VERSION = 2;\n}',
			'images/logo.png': 'png'
		});
		expect(found).toMatchObject({
			cms: 'joomla',
			version: '5.0.2',
			kind: 'site',
			filesPath: 'images'
		});
	});

	it('takes the shallowest core tree and reports the other', async () => {
		const found = await detectFiles({
			'vendor/acme/core/lib/Drupal.php': "const VERSION = '9.5.0';",
			'web/core/lib/Drupal.php': "const VERSION = '10.3.1';"
		});
		expect(found).toMatchObject({
			cms: 'drupal',
			version: '10.3.1',
			kind: 'site',
			webroot: 'web'
		});
		expect(found.problems).toHaveLength(1);
		expect(found.problems[0]!.message).toContain('vendor/acme');
	});

	it('reads a module repository from its info file and leaves the version unknown', async () => {
		const found = await detectFiles({
			'mymodule-1.0/composer.json': '{"type":"drupal-module"}',
			'mymodule-1.0/mymodule.info.yml':
				'name: My module\ntype: module\ncore_version_requirement: ^10\n',
			'mymodule-1.0/src/Foo.php': '<?php'
		});
		expect(found).toMatchObject({
			cms: 'drupal',
			kind: 'module',
			root: 'mymodule-1.0',
			webroot: ''
		});
		expect(found.version).toBeUndefined();
	});

	it('reads the Drupal version from composer.lock when core is not in the tree', async () => {
		const found = await detectFiles({
			'composer.json': '{"type":"project","require":{"drupal/core-recommended":"^10.3"}}',
			'composer.lock': JSON.stringify({
				packages: [{ name: 'drupal/core', version: 'v10.3.1' }]
			})
		});
		expect(found).toMatchObject({
			cms: 'drupal',
			version: '10.3.1',
			kind: 'project',
			root: '',
			hasLock: true
		});
	});

	it('falls back to the composer.json constraint when there is no lock', async () => {
		const found = await detectFiles({
			'composer.json': '{"type":"project","require":{"drupal/core":"^10.3"}}'
		});
		expect(found).toMatchObject({ cms: 'drupal', kind: 'project', hasLock: false });
		expect(found.version).toBeUndefined();
	});

	it('skips dumps under vendor and in a dump without CREATE TABLE', async () => {
		const error = await detectFiles({
			'vendor/lib/dump.sql': `CREATE TABLE v (x int);${'x'.repeat(500)}`,
			'db/data.sql': `INSERT INTO t VALUES (1);${'y'.repeat(300)}`,
			'db/schema.sql.gz': gzipSync(enc('CREATE TABLE s (id int);'))
		}).catch((e: unknown) => e);
		expect(unrecognizedOf(error)?.detection.dbDumpPath).toBe('db/schema.sql.gz');
	});

	it('reads a WordPress plugin from its main file', async () => {
		const found = await detectFiles({
			'akismet/akismet.php': '<?php\n/**\n * Plugin Name: Akismet\n */',
			'akismet/class.php': '<?php'
		});
		expect(found).toMatchObject({
			cms: 'wordpress',
			kind: 'plugin',
			root: 'akismet',
			webroot: ''
		});
	});

	it('splits a multisite tree into sites and matches each dump by database name', async () => {
		const found = await detectFiles({
			'web/core/lib/Drupal.php': "const VERSION = '10.3.1';",
			'web/sites/sites.php':
				"<?php\n$sites['shop.example.com'] = 'shop';\n$sites['blog.example.com'] = 'blog';",
			'web/sites/default/settings.php':
				"<?php\n$databases['default']['default'] = array('database' => 'main', 'username' => 'u1', 'password' => 'p1', 'host' => 'db1');",
			'web/sites/shop/settings.php':
				"<?php\n$databases['default']['default'] = array('database' => 'shop_db', 'username' => 'u2', 'password' => 'SECRET2', 'host' => 'db2');\n$settings['config_sync_directory'] = '../config/shop';\n$settings['file_private_path'] = '../private/shop';",
			'web/sites/blog/settings.php':
				"<?php\n$databases['default']['default'] = array('database' => 'blog_db', 'username' => 'u3', 'password' => 'p3', 'host' => 'db3');",
			'web/sites/shop/files/a.png': 'a',
			'web/sites/blog/files/b.png': 'b',
			'config/shop/core.extension.yml': 'profile: standard',
			'private/shop/k.txt': 'k',
			'dumps/shop_db.sql': 'USE `shop_db`;\nCREATE TABLE node (nid int);',
			'dumps/blog.sql': '-- Host: db3    Database: blog_db\nCREATE TABLE posts (id int);',
			'dumps/mystery.sql': 'CREATE TABLE x (y int);'
		});
		const byDir = Object.fromEntries(found.sites!.map((site) => [site.siteDir, site]));
		expect(found.sites).toHaveLength(3);
		expect(byDir.shop).toEqual({
			siteDir: 'shop',
			hosts: ['shop.example.com'],
			aliases: [],
			filesPath: 'web/sites/shop/files',
			privatePath: 'private/shop',
			configDir: 'config/shop',
			databaseName: 'shop_db',
			database: { path: 'dumps/shop_db.sql', bytes: expect.any(Number) }
		});
		expect(byDir.blog).toEqual({
			siteDir: 'blog',
			hosts: ['blog.example.com'],
			aliases: [],
			filesPath: 'web/sites/blog/files',
			databaseName: 'blog_db',
			database: { path: 'dumps/blog.sql', bytes: expect.any(Number) }
		});
		expect(byDir.default).toEqual({
			siteDir: 'default',
			hosts: [],
			aliases: [],
			databaseName: 'main'
		});
		expect(found.problems.map((p) => p.code)).toEqual(['dump-without-site']);
		expect(found.problems[0]!.message).toContain('dumps/mystery.sql');
		expect(JSON.stringify(found)).not.toMatch(/SECRET2|db[123]|u[123]|p[13]/);
	});

	it('reports a one-site tree as one site and keeps the top-level fields', async () => {
		const found = await detectFiles({
			'web/core/lib/Drupal.php': "const VERSION = '10.3.1';",
			'web/sites/default/settings.php':
				"<?php\n$databases['default']['default'] = array('database' => 'drupal', 'username' => 'u', 'password' => 'p', 'host' => 'h');",
			'web/sites/default/files/a.png': 'a',
			'backup/site.sql': 'USE drupal;\nCREATE TABLE node (nid int);'
		});
		expect(found).toMatchObject({
			dbDumpPath: 'backup/site.sql',
			filesPath: 'web/sites/default/files',
			problems: []
		});
		expect(found.sites).toEqual([
			{
				siteDir: 'default',
				hosts: [],
				aliases: [],
				filesPath: 'web/sites/default/files',
				databaseName: 'drupal',
				database: { path: 'backup/site.sql', bytes: expect.any(Number) }
			}
		]);
	});

	it('matches a dump by its file name when it has no database header', async () => {
		const found = await detectFiles({
			'web/core/lib/Drupal.php': "const VERSION = '10.3.1';",
			'web/sites/a/settings.php':
				"<?php\n$databases['default']['default'] = array('database' => 'site_a');",
			'web/sites/b/settings.php':
				"<?php\n$databases['default']['default'] = array('database' => 'site_b');",
			'dumps/site_a.sql.gz': gzipSync(enc('CREATE TABLE t (i int);')),
			'dumps/site_b.sql': 'CREATE TABLE t (i int);'
		});
		const byDir = Object.fromEntries(found.sites!.map((site) => [site.siteDir, site]));
		expect(byDir.a!.database?.path).toBe('dumps/site_a.sql.gz');
		expect(byDir.b!.database?.path).toBe('dumps/site_b.sql');
		expect(found.problems).toEqual([]);
	});

	it('throws unrecognized-framework for a tree with no CMS marker', async () => {
		const error = await detectFiles({ 'README.md': 'hello' }).catch((e: unknown) => e);
		expect(error).toMatchObject({ code: 'UnsupportedFeature', stage: 'inspect' });
		expect(unrecognizedOf(error)?.detection).toMatchObject({
			kind: 'unknown',
			root: '',
			webroot: '',
			hasLock: false,
			problems: [expect.objectContaining({ code: 'no-cms' })]
		});
		expect(unrecognizedOf(error)?.detection).not.toHaveProperty('cms');
	});

	it('throws for a composer.json that names no CMS, even with a lock', async () => {
		const error = await detectFiles({
			'site/composer.json': '{"type":"project","require":{"monolog/monolog":"^3"}}',
			'site/composer.lock': '{"packages":[{"name":"monolog/monolog","version":"3.0.0"}]}'
		}).catch((e: unknown) => e);
		expect(unrecognizedOf(error)).toMatchObject({
			detection: { kind: 'project', root: 'site', hasLock: true }
		});
	});

	it('keeps the database dump a tree without a framework still holds', async () => {
		const error = await detectFiles({
			'dump/database.sql': 'CREATE TABLE t (i int);',
			'loose/readme.txt': 'hello'
		}).catch((e: unknown) => e);
		expect(unrecognizedOf(error)?.detection).toMatchObject({
			dbDumpPath: 'dump/database.sql'
		});
	});

	it('returns undefined for an error without the unrecognized reason', () => {
		expect(unrecognizedOf(new Error('boom'))).toBeUndefined();
	});

	it('recognizes a WordPress tree locked to roots/wordpress-full', async () => {
		const found = await detectFiles({
			'site/composer.json': '{"type":"project"}',
			'site/composer.lock': '{"packages":[{"name":"roots/wordpress-full","version":"6.5.2"}]}'
		});
		expect(found).toMatchObject({ cms: 'wordpress', kind: 'project', root: 'site' });
	});
});
