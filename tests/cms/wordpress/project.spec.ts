import { describe, expect, it } from 'vitest';
import { STOCK_LAYOUT } from '../../../src/cms/wordpress/layout';
import {
	projectConfig,
	projectDriver,
	projectEnvironment
} from '../../../src/cms/wordpress/project';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import { prepareWordPressProject } from '../../../src/engine/cms/wordpress';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';

const SALTS = [
	'AUTH_KEY',
	'SECURE_AUTH_KEY',
	'LOGGED_IN_KEY',
	'NONCE_KEY',
	'AUTH_SALT',
	'SECURE_AUTH_SALT',
	'LOGGED_IN_SALT',
	'NONCE_SALT'
];

describe('projectDriver', () => {
	const driver = {
		'wp-content/db.php': '<?php // bridge',
		'wp-content/mu-plugins/shim.php': '<?php // shim'
	};

	it('lays the driver under the project content directory', () => {
		expect(projectDriver(driver, { web: 'web', core: 'web/wp', content: 'web/app' })).toEqual({
			'web/app/db.php': '<?php // bridge',
			'web/app/mu-plugins/shim.php': '<?php // shim'
		});
	});

	it('keeps the stock paths', () => {
		expect(projectDriver(driver, STOCK_LAYOUT)).toEqual(driver);
	});
});

describe('projectConfig', () => {
	it('writes a config at the root that reads the environment when the tree ships none', () => {
		const config = projectConfig(STOCK_LAYOUT, []);
		expect(config?.path).toBe('wp-config.php');
		for (const name of SALTS) expect(config?.text).toContain(`getenv('${name}')`);
		expect(config?.text).toContain("getenv('DB_NAME')");
		expect(config?.text).toContain("getenv('WP_HOME')");
		expect(config?.text).toContain("require_once ABSPATH . 'wp-settings.php';");
	});

	it('keeps every salt and database value out of the config text', () => {
		expect(projectConfig(STOCK_LAYOUT, [])?.text).not.toMatch(/'[A-Za-z0-9_-]{24,}'/);
	});

	it('writes beside core when core sits in a subdirectory', () => {
		expect(projectConfig({ web: 'web', core: 'web/wp', content: 'web/app' }, [])?.path).toBe(
			'web/wp/wp-config.php'
		);
	});

	it('leaves a shipped config alone, beside core or one level above it', () => {
		const layout = { web: 'web', core: 'web/wp', content: 'web/app' };
		expect(projectConfig(layout, ['web/wp/wp-config.php'])).toBeUndefined();
		expect(projectConfig(layout, ['web/wp-config.php'])).toBeUndefined();
		expect(projectConfig(STOCK_LAYOUT, ['wp-config.php'])).toBeUndefined();
	});
});

describe('prepareWordPressProject', () => {
	it('lays the composer project and the driver, with no runner and no site install', async () => {
		const host = createMemoryHost({ clock: () => 0 });
		const json = await putBytes(host.blobs, new TextEncoder().encode('{"require":{}}'));
		const tree = await buildManifest([
			{ path: 'composer.json', mode: '100644', size: 14, digest: json }
		]);
		const prepared = await prepareWordPressProject({
			tree,
			driver: { 'wp-content/db.php': '<?php // bridge' },
			host,
			target: { os: 'linux', arch: 'x64', runtime: { name: 'php', version: '8.5.0' } },
			policy: {
				lock: 'prefer',
				objective: 'latency',
				compression: { mode: 'none' },
				trustScope: 'wordpress-project-test',
				budget: defaultBudget('latency')
			},
			meter: new BudgetMeter(defaultBudget('latency'))
		});
		const paths = prepared.entries.map((e) => e.path);
		expect(paths).toContain('composer.json');
		expect(paths).toContain('wp-content/db.php');
	});
});

describe('projectEnvironment', () => {
	it('points the site at the origin and the database at the bridge', () => {
		const env = projectEnvironment('https://s.example.test');
		expect(env.WP_HOME).toBe('https://s.example.test');
		expect(env.WP_SITEURL).toBe('https://s.example.test');
		expect(env.DB_HOST).toBe('bridge');
	});

	it('names the network domain as the origin host, the same one the install falls back to', () => {
		expect(projectEnvironment('https://s.example.test').DOMAIN_CURRENT_SITE).toBe(
			's.example.test'
		);
		expect(projectEnvironment('http://localhost:8799').DOMAIN_CURRENT_SITE).toBe('localhost');
	});

	it('gives every salt a fresh 64-character value', () => {
		const env = projectEnvironment('https://s.example.test');
		for (const name of SALTS) expect(env[name]).toMatch(/^[A-Za-z0-9_-]{64}$/);
		expect(projectEnvironment('https://s.example.test').AUTH_KEY).not.toBe(env.AUTH_KEY);
	});
});
