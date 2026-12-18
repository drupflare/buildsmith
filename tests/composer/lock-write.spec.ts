import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contentHash } from '../../src/composer/content-hash';
import { parseLock } from '../../src/composer/lock';
import { writeBuildsmithLock, writeLock } from '../../src/composer/lock-write';
import type { Candidate } from '../../src/composer/repository';
import { candidateOfLocked, solve, type SolveRequest } from '../../src/composer/solver';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';

const VARBASE = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site';

function repoOf(packages: Candidate[]) {
	return {
		name: 't',
		versions: async (name: string) => {
			const list = packages.filter((c) => c.name === name);
			return list.length > 0 ? list : null;
		}
	};
}

function candidate(raw: Record<string, unknown>): Candidate {
	const lock = parseLock({ 'content-hash': 'x', packages: [raw], 'packages-dev': [] });
	return candidateOfLocked(lock.packages[0] as never);
}

function solveFor(packages: Candidate[], over: Partial<SolveRequest>) {
	return solve({
		require: {},
		dev: false,
		repositories: [repoOf(packages)],
		platform: { php: '8.3.0', 'ext-json': '1.0.0' },
		meter: new BudgetMeter(defaultBudget()),
		...over
	});
}

const OPTIONS = { pluginApiVersion: '2.9.0' };

describe('writeLock', () => {
	const composer = {
		name: 'app/root',
		require: { php: '^8.1', 'ext-json': '*', 'a/a': '^1.0', 'b/b': 'dev-main as 1.0.0' },
		'require-dev': { 'ext-gd': '*', 'd/d': '*' },
		'minimum-stability': 'dev'
	};
	const packages = [
		candidate({
			name: 'a/a',
			version: '1.0.0',
			version_normalized: '1.0.0.0',
			uid: 123,
			type: 'library',
			require: {},
			description: 'caf\u00e9 \u2028 path/with/slash',
			time: '2024-01-01T00:00:00+00:00',
			dist: { type: 'zip', url: 'https://example.test/a.zip' },
			source: { type: 'git', url: 'https://example.test/a.git', reference: 'abc' }
		}),
		candidate({ name: 'b/b', version: 'dev-main', type: 'library', require: {} }),
		candidate({ name: 'd/d', version: '1.0.0', type: 'library', require: {} })
	];

	async function lockText() {
		const result = await solveFor(packages, {
			require: composer.require,
			requireDev: composer['require-dev'],
			dev: true,
			platform: { php: '8.3.0', 'ext-json': '1.0.0', 'ext-gd': '1.0.0' },
			minimumStability: 'dev'
		});
		return { result, text: writeLock(result, composer, OPTIONS) };
	}

	it('writes the fields Composer writes, in its order, with four-space JSON', async () => {
		const { text } = await lockText();
		const lock = JSON.parse(text);
		expect(Object.keys(lock)).toEqual([
			'_readme',
			'content-hash',
			'packages',
			'packages-dev',
			'aliases',
			'minimum-stability',
			'stability-flags',
			'prefer-stable',
			'prefer-lowest',
			'platform',
			'platform-dev',
			'plugin-api-version'
		]);
		expect(lock['content-hash']).toBe(contentHash(composer));
		expect(lock.platform).toEqual({ php: '^8.1', 'ext-json': '*' });
		expect(lock['platform-dev']).toEqual({ 'ext-gd': '*' });
		expect(lock['stability-flags']).toEqual({ 'b/b': 20 });
		expect(lock.aliases).toEqual([
			{ package: 'b/b', version: 'dev-main', alias: '1.0.0', alias_normalized: '1.0.0.0' }
		]);
		expect(lock.packages.map((p: { name: string }) => p.name)).toEqual(['a/a', 'b/b']);
		expect(lock['packages-dev'].map((p: { name: string }) => p.name)).toEqual(['d/d']);
		expect(text).toContain(
			'\n        {\n            "name": "a/a",\n            "version": "1.0.0",'
		);
		expect(text.endsWith('}\n')).toBe(true);
	});

	it('drops registry-only fields, orders package keys, and prints strings as PHP does', async () => {
		const { text } = await lockText();
		const a = JSON.parse(text).packages[0];
		expect(Object.keys(a)).toEqual([
			'name',
			'version',
			'source',
			'dist',
			'require',
			'type',
			'description',
			'time'
		]);
		expect(text).toContain('"description": "caf\u00e9 \\u2028 path/with/slash"');
	});

	it('writes empty maps as objects and an empty list as an array', async () => {
		const result = await solveFor(packages, { require: { 'a/a': '*' } });
		const text = writeLock(result, { require: { 'a/a': '*' } }, OPTIONS);
		expect(text).toContain('"stability-flags": {}');
		expect(text).toContain('"platform": {}');
		expect(text).toContain('"platform-dev": {}');
		expect(text).toContain('"packages-dev": []');
		expect(text).toContain('"aliases": []');
	});

	it('records config.platform as platform-overrides', async () => {
		const result = await solveFor(packages, { require: { 'a/a': '*' } });
		const text = writeLock(
			result,
			{ require: { 'a/a': '*' }, config: { platform: { php: '8.1.0' } } },
			OPTIONS
		);
		const keys = Object.keys(JSON.parse(text));
		expect(keys.slice(-2)).toEqual(['platform-overrides', 'plugin-api-version']);
	});

	it('writes a relaxed result as a composer.lock and records the relaxations in the sidecar', async () => {
		const old = [
			candidate({
				name: 'm/m',
				version: '1.0.0',
				type: 'library',
				require: { 'drupal/core': '^8.0' }
			}),
			candidate({ name: 'drupal/core', version: '10.5.0', type: 'library', require: {} })
		];
		const result = await solveFor(old, { require: { 'm/m': '*' } });
		expect(result.derived).toBe(true);
		const plain = JSON.parse(writeLock(result, { require: { 'm/m': '*' } }, OPTIONS));
		expect(plain.packages.map((p: { name: string }) => p.name)).toEqual(['drupal/core', 'm/m']);
		const sidecar = JSON.parse(
			writeBuildsmithLock(result, { require: { 'm/m': '*' } }, OPTIONS)
		);
		expect(sidecar.derived).toBe(true);
		expect(sidecar.relaxations[0]).toMatchObject({
			ruleId: 'relax:core-gate',
			package: 'drupal/core'
		});
		expect(sidecar.lock.packages.map((p: { name: string }) => p.name)).toEqual([
			'drupal/core',
			'm/m'
		]);
	});
});

describe.skipIf(!existsSync(`${VARBASE}/composer.lock`))('Varbase oracle', () => {
	it('rewrites the 460-package lock byte for byte', async () => {
		const original = readFileSync(`${VARBASE}/composer.lock`, 'utf8');
		const composerText = readFileSync(`${VARBASE}/composer.json`, 'utf8');
		const composer = JSON.parse(composerText);
		const lock = parseLock(original);
		const platform: Record<string, string> = {
			php: '8.5.0',
			'php-64bit': '8.5.0',
			'composer-plugin-api': '2.9.0',
			'composer-runtime-api': '2.2.0'
		};
		for (const p of lock.packages) {
			for (const name of Object.keys(p.require)) {
				if (/^(ext|lib)-/.test(name)) platform[name] = '99.0.0';
			}
		}
		const result = await solveFor([...lock.packages].map(candidateOfLocked), {
			require: composer.require,
			requireDev: composer['require-dev'],
			dev: true,
			platform,
			minimumStability: composer['minimum-stability'],
			preferStable: composer['prefer-stable'] === true
		});
		const written = writeLock(result, composerText, {
			pluginApiVersion: lock.pluginApiVersion as string
		});
		if (written !== original) {
			const a = written.split('\n');
			const b = original.split('\n');
			const at = a.findIndex((line, i) => line !== b[i]);
			throw new Error(`first difference at line ${at + 1}: ${a[at]} <> ${b[at]}`);
		}
		expect(written).toBe(original);
	});
});
