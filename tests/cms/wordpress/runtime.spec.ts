import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { packMember } from '../../../src/bake/pack';
import type { BakeInput } from '../../../src/bake/types';
import {
	bakeWordPressRuntime,
	packsPath,
	scrubWordPressSalts,
	WORDPRESS_SALT_NAMES
} from '../../../src/cms/wordpress/runtime';
import { isBuildsmithError } from '../../../src/core/errors';
import type { TreeEntry } from '../../../src/core/types';
import { openSqliteReader } from '../../../src/hosts/node/sqlite-reader';
import { createMemoryBlobStore, putBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';

const enc = new TextEncoder();
const dec = new TextDecoder();
const SAMPLE = "define( 'AUTH_KEY', 'put your unique phrase here' );";

async function inputOf(files: Record<string, string>): Promise<BakeInput> {
	const blobs = createMemoryBlobStore();
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		const bytes = enc.encode(text);
		const digest = await putBytes(blobs, bytes);
		entries.push({ path, mode: '100644', size: bytes.byteLength, digest });
	}
	return { tree: await buildManifest(entries), blobs };
}

async function siteDatabase(): Promise<Uint8Array> {
	const dir = await mkdtemp(join(tmpdir(), 'buildsmith-wp-runtime-'));
	const path = join(dir, 'site.sqlite');
	const db = new DatabaseSync(path);
	db.exec(
		'CREATE TABLE wp_options (option_id INTEGER PRIMARY KEY, option_name TEXT, option_value TEXT, autoload TEXT)'
	);
	db.close();
	const bytes = new Uint8Array(await readFile(path));
	await rm(dir, { recursive: true });
	return bytes;
}

const CONFIG = [
	'<?php',
	...WORDPRESS_SALT_NAMES.map((name) => `define( '${name}', 'planted-${name.toLowerCase()}' );`),
	"require_once ABSPATH . 'wp-settings.php';",
	''
].join('\n');

const DRIVER: Record<string, Record<string, string>> = {
	drupflare: {
		'src/Wp/db.php': '<?php // driver drop-in',
		'src/Wp/Bridge.php': '<?php class Bridge {}',
		'src/Wp/mu/guard.php': '<?php // must-use',
		'js/owner-panel.js': '// owner panel',
		'src/Degradation.php': '<?php class Degradation {}'
	}
};

async function build(files: Record<string, string>): Promise<Map<string, Uint8Array>> {
	const tree = await inputOf(files);
	const out = await bakeWordPressRuntime({
		tree,
		driver: {
			drupflare: await inputOf(DRIVER.drupflare!),
			rom: await inputOf({}),
			streamHttp: await inputOf({})
		},
		site: [{ path: 'site.sqlite', bytes: await siteDatabase() }],
		openDatabase: openSqliteReader
	});
	return new Map(out.map((file) => [file.path, file.bytes] as const));
}

const CORE = {
	'wp-load.php': '<?php // load',
	'wp-includes/version.php': "<?php $wp_version = '6.9';",
	'wp-includes/css/dist/block.css': 'body {}',
	'wp-includes/images/logo.png': 'png',
	'wp-content/themes/twentytwentyfive/style.css': '/* Theme Name: Twenty */',
	'wp-content/plugins/sqlite-database-integration/load.php': '<?php // plugin',
	'wp-content/db.php': '<?php // the plugin copy of the drop-in'
};

async function packed(files: Map<string, Uint8Array>, path: string): Promise<string | null> {
	const index = JSON.parse(dec.decode(files.get('assets/wordpress/pf/core.pf.json')));
	const bytes = await packMember(index, files.get('assets/wordpress/pf/core.pf.bin')!, path);
	return bytes ? dec.decode(bytes) : null;
}

describe('packsPath', () => {
	const driverPaths = new Set(['wp-content/db.php']);

	it('packs what PHP and the browser loader read from core', () => {
		expect(packsPath('wp-load.php', driverPaths)).toBe(true);
		expect(packsPath('wp-includes/css/dist/block.css', driverPaths)).toBe(true);
		expect(packsPath('wp-content/themes/twentytwentyfive/style.css', driverPaths)).toBe(true);
	});

	it('leaves out the config, the driver files, the drop-in plugin and browser images', () => {
		expect(packsPath('wp-config.php', driverPaths)).toBe(false);
		expect(packsPath('wp-content/db.php', driverPaths)).toBe(false);
		expect(
			packsPath('wp-content/plugins/sqlite-database-integration/load.php', driverPaths)
		).toBe(false);
		expect(packsPath('wp-includes/images/logo.png', driverPaths)).toBe(false);
	});
});

const BEDROCK_LAYOUT = {
	web: 'web',
	core: 'web/wp',
	content: 'web/app'
};

const PROJECT = {
	'web/wp/wp-load.php': '<?php // load',
	'web/wp/wp-includes/version.php': "<?php $wp_version = '6.9';",
	'web/wp/wp-includes/css/dist/block.css': 'body {}',
	'web/wp/wp-config.php': '<?php // config reads the environment',
	'web/app/themes/twentytwentyfive/style.css': '/* Theme Name: Twenty */',
	'web/app/plugins/own/own.php': '<?php // own plugin',
	'web/app/plugins/own/assets/app.css': '.own {}',
	'web/app/db.php': '<?php // the drop-in'
};

async function buildProject(): Promise<Map<string, Uint8Array>> {
	const out = await bakeWordPressRuntime({
		tree: await inputOf(PROJECT),
		driver: {
			drupflare: await inputOf(DRIVER.drupflare!),
			rom: await inputOf({}),
			streamHttp: await inputOf({})
		},
		site: [{ path: 'site.sqlite', bytes: await siteDatabase() }],
		openDatabase: openSqliteReader,
		layout: BEDROCK_LAYOUT
	});
	return new Map(out.map((file) => [file.path, file.bytes] as const));
}

describe('bakeWordPressRuntime for a project layout', () => {
	it('publishes browser files at their path under the web root', async () => {
		const files = await buildProject();
		const site = [...files.keys()].filter((p) => p.startsWith('assets/wordpress-site/'));

		expect(site).toContain('assets/wordpress-site/wp/wp-includes/css/dist/block.css');
		expect(site).toContain('assets/wordpress-site/app/themes/twentytwentyfive/style.css');
		expect(site).toContain('assets/wordpress-site/app/plugins/own/assets/app.css');
		expect(site.some((p) => p.includes('/web/'))).toBe(false);
	});

	it('writes cache headers under the project core and content directories', async () => {
		const headers = dec.decode((await buildProject()).get('assets/wordpress-site/_headers')!);

		expect(headers).toContain('/wp/wp-includes/*.css');
		expect(headers).toContain('/app/themes/*.css');
	});

	it('packs core and the own plugin, and no config or drop-in', async () => {
		const files = await buildProject();

		expect(await packed(files, 'web/wp/wp-load.php')).not.toBeNull();
		expect(await packed(files, 'web/app/plugins/own/own.php')).not.toBeNull();
		expect(await packed(files, 'web/wp/wp-config.php')).toBeNull();
		expect(await packed(files, 'web/app/db.php')).toBeNull();
	});
});

describe('refuses a live salt in a packed file', () => {
	it('refuses a define split over several lines', async () => {
		const leak = "<?php\ndefine(\n\t'AUTH_KEY',\n\t'real-secret-value'\n);\n";

		const error = await build({ ...CORE, 'wp-includes/leak.php': leak }).catch((e) => e);

		expect(isBuildsmithError(error, 'PolicyDenied')).toBe(true);
	});

	it('refuses a define that follows an inline block comment on its line', async () => {
		const leak = "<?php\n/* note */ define( 'AUTH_KEY', 'real-secret-value' );\n";

		const error = await build({ ...CORE, 'wp-includes/leak.php': leak }).catch((e) => e);

		expect(isBuildsmithError(error, 'PolicyDenied')).toBe(true);
	});

	it.each([
		"define( 'AUTH_KEY', getenv('AUTH_KEY') ?: 'real-secret-value' );",
		"define( 'AUTH_KEY', $_ENV['AUTH_KEY'] ?? 'real-secret-value' );",
		"define( /* key */ 'AUTH_KEY', /* value */ 'real-secret-value' );",
		"const DB_PASSWORD = 'real-secret-value';",
		"define( 'AUTH_KEY', 'real-' . 'secret-value' );",
		"$_ENV['AUTH_KEY'] = 'real-secret-value';",
		"$_SERVER['DB_PASSWORD'] ??= 'real-secret-value';",
		"$config = array( 'DB_PASSWORD' => 'real-secret-value' );",
		"return [ 'AUTH_KEY' => 'real-secret-value', ];",
		"putenv( 'DB_PASSWORD=real-secret-value' );",
		"putenv( 'DB_PASSWORD=' . 'real-secret-value' );",
		"define( 'AUTH_KEY', <<<KEY\nreal-secret-value\nKEY\n);"
	])('refuses %s', async (line) => {
		const error = await build({ ...CORE, 'wp-includes/leak.php': `<?php\n${line}\n` }).catch(
			(e) => e
		);

		expect(isBuildsmithError(error, 'PolicyDenied')).toBe(true);
	});

	it.each([
		"define( 'AUTH_KEY', getenv('AUTH_KEY') );",
		"define( 'DB_PASSWORD', $_SERVER['DB_PASSWORD'] );",
		"define( 'AUTH_KEY', $generated );",
		"$_ENV['AUTH_KEY'] = getenv('AUTH_KEY');",
		"if ( $_ENV['AUTH_KEY'] === 'x' ) {}",
		"$keys = array( 'AUTH_KEY' => $generated, 'label' => 'not-a-secret' );",
		"switch ( $c ) { case 'DB_PASSWORD': $v = 'x'; }",
		"$keys = array( 'AUTH_KEY', 'AUTH_SALT' );",
		"putenv( 'DB_PASSWORD=' . $password );"
	])('accepts %s', async (line) => {
		await expect(
			build({ ...CORE, 'wp-includes/env.php': `<?php\n${line}\n` })
		).resolves.toBeDefined();
	});

	it('still accepts an example salt that a docblock quotes', async () => {
		const docblock = "<?php\n/**\n * define( 'AUTH_KEY', 'real-looking-example' );\n */\n";

		await expect(build({ ...CORE, 'wp-includes/doc.php': docblock })).resolves.toBeDefined();
	});
});

describe('WORDPRESS_SCRUB_RULES', () => {
	it.each(WORDPRESS_SALT_NAMES)('blanks a planted %s', (name) => {
		const planted = `planted-${name.toLowerCase()}`;
		const bytes = enc.encode(`<?php\ndefine( '${name}', '${planted}' );\n`);

		const text = dec.decode(scrubWordPressSalts({ path: 'wp-config.php', bytes }).bytes);

		expect(text).toContain(`define( '${name}', '' );`);
		expect(text).not.toContain(planted);
	});
});

describe('bakeWordPressRuntime', () => {
	it('writes each part where a release payload carries it', async () => {
		const files = await build({ ...CORE, 'wp-config.php': CONFIG });

		for (const path of [
			'assets/wordpress/driver.json',
			'assets/wordpress/pf/core.pf.bin',
			'assets/wordpress/pf/core.pf.json',
			'assets/wordpress/sql/manifest.json'
		]) {
			expect([...files.keys()]).toContain(path);
		}
	});

	it('packs core files and no config, driver file or drop-in plugin', async () => {
		const files = await build({ ...CORE, 'wp-config.php': CONFIG });

		// the pack strips comments, as the worker's perfile step does
		expect((await packed(files, 'wp-load.php'))?.trim()).toBe('<?php');
		expect(await packed(files, 'wp-config.php')).toBeNull();
		expect(await packed(files, 'wp-content/db.php')).toBeNull();
		expect(
			await packed(files, 'wp-content/plugins/sqlite-database-integration/load.php')
		).toBeNull();
	});

	it('serves core and theme static files at their tree paths under the site directory', async () => {
		const files = await build({ ...CORE, 'wp-config.php': CONFIG });

		expect(dec.decode(files.get('assets/wordpress-site/wp-includes/css/dist/block.css')!)).toBe(
			'body {}'
		);
		expect(files.has('assets/wordpress-site/wp-includes/images/logo.png')).toBe(true);
		expect(
			files.has('assets/wordpress-site/wp-content/themes/twentytwentyfive/style.css')
		).toBe(true);
		expect(files.has('assets/wordpress-site/wp-includes/version.php')).toBe(false);
		expect(files.has('assets/wordpress-site/wp-config.php')).toBe(false);
		expect(files.has('assets/wp-includes/css/dist/block.css')).toBe(false);
	});

	it('writes a site _headers and a copy of the pack the object reads', async () => {
		const files = await build({ ...CORE, 'wp-config.php': CONFIG });

		expect(dec.decode(files.get('assets/wordpress-site/_headers')!)).toContain(
			'/wp-includes/*.css\n  Cache-Control: public, max-age=31536000, immutable\n'
		);
		expect(files.has('assets/wordpress-site/wordpress/driver.json')).toBe(true);
		expect(files.has('assets/wordpress-site/wordpress/pf/core.pf.bin')).toBe(true);
	});

	it('leaves out a plain script that has a .min twin, unless core names it', async () => {
		const files = await build({
			...CORE,
			'wp-config.php': CONFIG,
			'wp-includes/js/wp-util.js': 'plain',
			'wp-includes/js/wp-util.min.js': 'min',
			'wp-includes/js/wp-tooltip.js': 'plain',
			'wp-includes/js/wp-tooltip.min.js': 'min',
			'wp-includes/js/load.php': "<?php wp_enqueue('wp-includes/js/wp-tooltip.js');",
			'wp-admin/css/colors-rtl.css': 'rtl',
			'wp-admin/css/colors.css': 'css',
			'wp-content/themes/twentytwentyfive-child/style.css': 'other theme'
		});

		expect(files.has('assets/wordpress-site/wp-includes/js/wp-util.js')).toBe(false);
		expect(files.has('assets/wordpress-site/wp-includes/js/wp-util.min.js')).toBe(true);
		expect(files.has('assets/wordpress-site/wp-includes/js/wp-tooltip.js')).toBe(true);
		expect(files.has('assets/wordpress-site/wp-admin/css/colors-rtl.css')).toBe(false);
		expect(files.has('assets/wordpress-site/wp-admin/css/colors.css')).toBe(true);
		const child = 'assets/wordpress-site/wp-content/themes/twentytwentyfive-child/style.css';
		expect(files.has(child)).toBe(false);
	});

	it('mounts the driver map from driver.json, not from the pack', async () => {
		const files = await build({ ...CORE, 'wp-config.php': CONFIG });

		const driver = JSON.parse(dec.decode(files.get('assets/wordpress/driver.json')!));

		expect(driver['wp-content/db.php']?.trim()).toBe('<?php');
		expect(driver['wp-content/mu-plugins/guard.php']?.trim()).toBe('<?php');
		expect(await packed(files, 'wp-content/mu-plugins/guard.php')).toBeNull();
	});

	it('refuses a packed file that carries a live salt', async () => {
		await expect(
			build({
				...CORE,
				'wp-config.php': CONFIG,
				'wp-includes/leak.php': SAMPLE.replace(
					'put your unique phrase here',
					'live-value-123'
				)
			})
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('leaves config copies out and refuses a database password in either quote style', async () => {
		const files = await build({
			...CORE,
			'wp-config.php': CONFIG,
			'wp-config-local.php': "<?php define( 'DB_PASSWORD', 'live' );",
			'local-config.php': '<?php define("DB_PASSWORD", "live");'
		});
		expect(await packed(files, 'wp-config-local.php')).toBeNull();
		expect(await packed(files, 'local-config.php')).toBeNull();
		await expect(
			build({
				...CORE,
				'wp-config.php': CONFIG,
				'wp-content/mu-plugins/db.php': '<?php define("DB_PASSWORD", "live");'
			})
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('accepts a salt quoted in a core docblock, which is a comment and not code', async () => {
		const files = await build({
			...CORE,
			'wp-config.php': CONFIG,
			'wp-includes/pluggable.php': `<?php\n/**\n *     define('AUTH_KEY', 'live-value-123');\n */\n`
		});

		expect(await packed(files, 'wp-includes/pluggable.php')).not.toContain('live-value-123');
	});

	it('accepts the sample salt that wp-config-sample.php ships', async () => {
		const files = await build({
			...CORE,
			'wp-config.php': CONFIG,
			'wp-config-sample.php': `<?php\n${SAMPLE}\n`
		});

		expect(await packed(files, 'wp-config-sample.php')).toBe(`<?php\n${SAMPLE}\n`);
	});
});
