// Regenerates src/cms/drupal/project/data/recommended-project.lock.json for the stock profiles.
// Run with bun from the repo root: bun scripts/gen-stock-lock.ts
import { writeFileSync } from 'node:fs';
import { stockComposerJson } from '../src/cms/drupal/project/stock';
import { writeLock } from '../src/composer/lock-write';
import { repositoriesFromComposerJson } from '../src/composer/registry';
import { solve } from '../src/composer/solver';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import { publicHttpsRemote } from '../src/git/transport/http';
import { createMemoryHost } from '../src/hosts/memory';

// the Drupflare platform, as the worker reports it (worker/src/ops/composer/packagist.ts)
const PLATFORM: Record<string, string> = {
	php: '8.5.12',
	'composer-runtime-api': '2.2.2',
	'composer-plugin-api': '2.9.0',
	...Object.fromEntries(
		[
			'json',
			'pcre',
			'spl',
			'tokenizer',
			'xml',
			'dom',
			'simplexml',
			'zlib',
			'mbstring',
			'core',
			'standard',
			'ctype',
			'date',
			'filter',
			'hash',
			'libxml',
			'pdo',
			'random',
			'reflection',
			'session',
			'uri',
			'yaml',
			'iconv',
			'curl',
			'openssl',
			'zip',
			'exif',
			'fileinfo',
			'xmlwriter',
			'sodium',
			'mysqli',
			'gd'
		].map((ext) => [`ext-${ext}`, '8.5.12'])
	)
};

const root = stockComposerJson();
const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));
const repositories = repositoriesFromComposerJson(root, {
	host,
	meter,
	allowRemote: publicHttpsRemote
}).map((entry) => entry.repository);

const result = await solve({
	require: root.require as Record<string, string>,
	dev: false,
	repositories,
	platform: PLATFORM,
	meter
});
if (result.derived) {
	throw new Error(`the stock solve relaxed a constraint: ${result.warnings.join('; ')}`);
}
const text = writeLock(result, root, { pluginApiVersion: '2.9.0' });
writeFileSync(
	new URL('../src/cms/drupal/project/data/recommended-project.lock.json', import.meta.url),
	text
);

const plugins = result.packages
	.filter((pkg) => pkg.type === 'composer-plugin')
	.map((pkg) => pkg.name);
console.log(`composer-plugin packages: ${plugins.join(', ') || 'none'}`);
console.log(`lock packages: ${result.packages.length}, dev: ${result.packagesDev.length}`);
