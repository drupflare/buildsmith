import { gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { createMemoryHost } from '../../src/hosts/memory';
import { detect } from '../../src/project/detect';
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
			'wrap/backup/site.sql': 'CREATE TABLE node (nid int);'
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
		const found = await detectFiles({
			'vendor/lib/dump.sql': `CREATE TABLE v (x int);${'x'.repeat(500)}`,
			'db/data.sql': `INSERT INTO t VALUES (1);${'y'.repeat(300)}`,
			'db/schema.sql.gz': gzipSync(enc('CREATE TABLE s (id int);'))
		});
		expect(found.dbDumpPath).toBe('db/schema.sql.gz');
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

	it('reports a tree with no CMS marker as unknown', async () => {
		const found = await detectFiles({ 'README.md': 'hello' });
		expect(found).toMatchObject({ cms: 'unknown', kind: 'unknown', root: '', webroot: '' });
		expect(found.problems).toEqual([expect.objectContaining({ code: 'no-cms' })]);
	});
});
