import { describe, expect, it } from 'vitest';
import { CMS_MODULES } from '../../src/bake/driver';
import { PAYLOAD_PLANS, payloadPlanFor } from '../../src/bake/payload';
import type { SqlRules } from '../../src/bake/sql';
import { drupalSqlRules } from '../../src/cms/drupal/sql-rules';
import { joomlaSqlRules } from '../../src/cms/joomla/sql-rules';
import { wordpressSqlRules } from '../../src/cms/wordpress/sql-rules';
import { FRAMEWORKS, requireFramework, type Framework } from '../../src/frameworks/index';
import { createMemoryHost } from '../../src/hosts/memory';
import { detect, unrecognizedOf } from '../../src/project/detect';
import { makeTree } from '../utils/tree';

const SHIPPING: readonly Framework[] = ['drupal', 'wordpress', 'joomla'];

const COMPOSER = (name: string, version: string) => ({
	'site/composer.json': JSON.stringify({ type: 'project', require: { [name]: '^1.0' } }),
	'site/composer.lock': JSON.stringify({ packages: [{ name, version }] })
});

const FIXTURES: Record<Framework, Record<string, string>> = {
	drupal: {
		'site/web/core/lib/Drupal.php':
			"<?php\nfinal class Drupal {\n\tconst VERSION = '10.3.1';\n}"
	},
	wordpress: { 'site/wp-includes/version.php': "<?php\n$wp_version = '6.4.2';" },
	joomla: {
		'site/libraries/src/Version.php':
			'<?php\nfinal class Version {\n\tpublic const MAJOR_VERSION = 5;\n\tpublic const MINOR_VERSION = 0;\n\tpublic const PATCH_VERSION = 2;\n}'
	},
	laravel: {
		'site/artisan': '#!/usr/bin/env php\n<?php',
		...COMPOSER('laravel/framework', 'v13.1.0')
	},
	symfony: {
		'site/bin/console': '#!/usr/bin/env php\n<?php',
		...COMPOSER('symfony/framework-bundle', 'v8.0.0')
	},
	phpbb: {
		'site/phpBB/includes/constants.php': "<?php\n@define('PHPBB_VERSION', '3.3.21');",
		'site/phpBB/phpbb/di/container_builder.php': '<?php'
	}
};

const VERSIONS: Partial<Record<Framework, string>> = {
	laravel: '13.1.0',
	symfony: '8.0.0',
	phpbb: '3.3.21'
};

const SQL_RULES: Record<Framework, () => SqlRules> = {
	drupal: () => drupalSqlRules({ driverDigest: '', installSource: '' }),
	wordpress: () => wordpressSqlRules(),
	joomla: () => joomlaSqlRules(),
	laravel: () => ({}),
	symfony: () => ({}),
	phpbb: () => ({})
};

function thrownBy(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return undefined;
}

async function detectFiles(files: Record<string, string>) {
	const host = createMemoryHost();
	const { manifest } = await makeTree(host, files);
	return detect(manifest, host);
}

describe('frameworks', () => {
	it.each(FRAMEWORKS)('detects a %s tree as that framework', async (cms) => {
		const found = await detectFiles(FIXTURES[cms]);
		expect(found).toMatchObject({ cms });
		if (VERSIONS[cms] !== undefined) expect(found.version).toBe(VERSIONS[cms]);
	});

	it.each(['laravel', 'symfony', 'phpbb'] as const)(
		'detects a %s tree at the upload root',
		async (cms) => {
			const files = Object.fromEntries(
				Object.entries(FIXTURES[cms]).map(([path, text]) => [
					path.replace(/^site\//, ''),
					text
				])
			);
			expect(await detectFiles(files)).toMatchObject({ cms });
		}
	);

	it.each([
		['laravel', COMPOSER('laravel/framework', 'v13.1.0')],
		['symfony', COMPOSER('symfony/framework-bundle', 'v8.0.0')],
		[
			'phpbb',
			{ 'site/phpBB/includes/constants.php': "<?php\n@define('PHPBB_VERSION', '3.3.21');" }
		]
	])('does not call a %s tree without its marker files a framework', async (_cms, files) => {
		const error = await detectFiles(files).catch((e: unknown) => e);
		expect(unrecognizedOf(error)).toBeDefined();
	});

	it('throws unrecognized-framework for a tree with no framework', async () => {
		const error = await detectFiles({ 'loose/readme.txt': 'hello' }).catch((e: unknown) => e);
		expect(error).toMatchObject({
			code: 'UnsupportedFeature',
			detail: { reason: 'unrecognized-framework' }
		});
		expect(unrecognizedOf(error)?.detection).toMatchObject({ kind: 'unknown', root: '' });
	});

	it('refuses an unknown or empty framework name', () => {
		expect(requireFramework('laravel')).toBe('laravel');
		for (const value of ['', 'unknown', undefined, 'Drupal']) {
			expect(thrownBy(() => requireFramework(value))).toMatchObject({
				code: 'UnsupportedFeature'
			});
		}
	});

	it.each(SHIPPING)('%s has driver rows, a payload plan and sql rules', (cms) => {
		expect(CMS_MODULES[cms].length).toBeGreaterThan(0);
		expect(payloadPlanFor(cms).length).toBeGreaterThan(0);
		expect(SQL_RULES[cms]()).toBeTypeOf('object');
	});

	it.each(FRAMEWORKS)('%s has a row in every table, empty while its lane is open', (cms) => {
		expect(CMS_MODULES[cms]).toBeInstanceOf(Array);
		expect(PAYLOAD_PLANS[cms]).toBeInstanceOf(Array);
		expect(SQL_RULES[cms]()).toBeTypeOf('object');
	});
});
