import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	describeSkips,
	lockedPackages,
	lockIndex,
	parseLock,
	type LockedPackage
} from '../../src/composer/lock';
import { isBuildsmithError } from '../../src/core/errors';

const here = dirname(fileURLToPath(import.meta.url));
const ORACLE_LOCK = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site/composer.lock';
const oracleText = (() => {
	try {
		return readFileSync(ORACLE_LOCK, 'utf8');
	} catch {
		return undefined;
	}
})();

const small = readFileSync(join(here, 'fixtures/small.lock.json'), 'utf8');

function lockWith(extra: Record<string, unknown>) {
	return { 'content-hash': 'abc', packages: [], ...extra };
}

function packageNamed(name: string, fields: Record<string, unknown> = {}) {
	return {
		name,
		version: '1.0.0',
		type: 'library',
		dist: { type: 'zip', url: 'https://example.test/x.zip' },
		...fields
	};
}

/** The Buildsmith error code a call throws, or undefined when it does not throw. */
function codeOf(call: () => unknown): string | undefined {
	try {
		call();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'not-a-BuildsmithError';
	}
	return undefined;
}

describe.skipIf(oracleText === undefined)(
	'oracle composer.lock (Varbase, Composer 2.9.8; skipped when the corpus is missing)',
	() => {
		if (oracleText === undefined) return;
		const json = JSON.parse(oracleText) as {
			packages: { name: string; type?: string }[];
			'packages-dev': unknown[] | null;
			'content-hash': string;
		};
		const lock = parseLock(oracleText);

		it('keeps every package in the list, counted from the file', () => {
			expect(lock.packages).toHaveLength(json.packages.length);
			expect(lock.packagesDev).toHaveLength(json['packages-dev']?.length ?? 0);
		});

		it('reads the content-hash as written', () => {
			expect(lock.contentHash).toBe(json['content-hash']);
		});

		it('indexes every package by name', () => {
			const index = lockIndex(lock);
			expect(index.size).toBe(json.packages.length);
			expect(index.get('vardot/varbase')?.dist?.type).toBe('path');
		});

		it('reports the path-dist profile, the metapackages and the composer plugins as skips', () => {
			const byName = new Map(describeSkips(lock).map((skip) => [skip.name, skip]));
			expect(byName.get('vardot/varbase')?.reason).toBe('path dist needs a host path');
			expect(byName.get('drupal/core-recommended')?.reason).toBe('metapackage has no files');
			expect(byName.get('drupal/ai-ai_search')?.reason).toBe('metapackage has no files');
			expect(byName.get('drupal/core-composer-scaffold')?.handled).toBe('declarative');
			expect(byName.get('composer/installers')?.handled).toBe('declarative');
			expect(byName.get('drupal/core-project-message')?.handled).toBeUndefined();
		});

		it('reports every composer-plugin in the lock as a skip', () => {
			const plugins = json.packages.filter((pkg) => pkg.type === 'composer-plugin');
			const skipped = describeSkips(lock).filter((skip) => skip.type === 'composer-plugin');
			expect(skipped).toHaveLength(plugins.length);
		});
	}
);

describe('parseLock on the small hand-made fixture', () => {
	const lock = parseLock(small);

	it('reads the packages and the dev list', () => {
		expect(lockedPackages(lock).map((pkg) => pkg.name)).toContain('drupal/token');
		expect(lockedPackages(lock, { dev: true }).map((pkg) => pkg.name)).toEqual(['dev/tool']);
	});

	it('takes an empty PHP array as an empty map', () => {
		const core = lockIndex(lock).get('drupal/core') as LockedPackage;
		expect(core.autoload).toEqual({});
		expect(core.extra).toEqual({});
		expect(lock.platform).toEqual({});
	});

	it('keeps fields it does not name in raw', () => {
		const token = lockIndex(lock).get('drupal/token') as LockedPackage;
		expect(token.raw['future-field']).toEqual({ kept: true });
	});

	it('reads installer-name from extra', () => {
		expect(lockIndex(lock).get('drupal/token')?.installerName).toBe('token_renamed');
	});

	it('defaults a missing type to library', () => {
		const pkg = parseLock(lockWith({ packages: [packageNamed('a/b', { type: undefined })] }))
			.packages[0];
		expect(pkg?.type).toBe('library');
	});

	it('reads bin entries as paths', () => {
		expect(lockIndex(lock).get('example/lib')?.bin).toEqual(['bin/lib-tool']);
	});

	it('takes a null packages-dev as an empty list', () => {
		expect(parseLock(lockWith({ 'packages-dev': null })).packagesDev).toEqual([]);
	});

	it('defaults stability fields when the lock omits them', () => {
		const parsed = parseLock(lockWith({}));
		expect(parsed.minimumStability).toBe('stable');
		expect(parsed.preferStable).toBe(false);
		expect(parsed.pluginApiVersion).toBeUndefined();
	});

	it('accepts the double hyphen that npm-asset names carry', () => {
		const lock = parseLock(lockWith({ packages: [packageNamed('npm-asset/yaireo--tagify')] }));
		expect(lockedPackages(lock).map((pkg) => pkg.name)).toEqual(['npm-asset/yaireo--tagify']);
	});

	it('parses more than 400 packages, with no cap', () => {
		const many = Array.from({ length: 1200 }, (_, i) => packageNamed(`vendor/pkg-${i}`));
		expect(parseLock(lockWith({ packages: many })).packages).toHaveLength(1200);
	});
});

describe('describeSkips', () => {
	it('names each package that replay cannot install as files, with its reason', () => {
		const byName = new Map(describeSkips(parseLock(small)).map((skip) => [skip.name, skip]));
		expect(byName.get('example/meta')?.reason).toBe('metapackage has no files');
		expect(byName.get('example/local')?.reason).toBe('path dist needs a host path');
		expect(byName.get('example/needs-php')?.reason).toBe(
			'composer-plugin needs PHP at install time'
		);
		expect(byName.get('example/needs-php')?.handled).toBeUndefined();
	});

	it('marks the declarative plugins as handled, and leaves installable packages out', () => {
		const skips = describeSkips(parseLock(small));
		expect(skips.find((skip) => skip.name === 'composer/installers')?.handled).toBe(
			'declarative'
		);
		expect(skips.find((skip) => skip.name === 'drupal/core')).toBeUndefined();
		expect(skips.find((skip) => skip.name === 'example/lib')).toBeUndefined();
	});

	it('records whether a skip comes from packages-dev', () => {
		const skips = describeSkips(
			parseLock(
				lockWith({ 'packages-dev': [packageNamed('a/meta', { type: 'metapackage' })] })
			)
		);
		expect(skips).toEqual([
			expect.objectContaining({
				name: 'a/meta',
				dev: true,
				reason: 'metapackage has no files'
			})
		]);
	});

	it('flags a package with neither dist nor source', () => {
		const skips = describeSkips(
			parseLock(lockWith({ packages: [packageNamed('a/b', { dist: undefined })] }))
		);
		expect(skips[0]?.reason).toBe('no dist and no source');
	});
});

describe('parseLock refusals', () => {
	it('refuses text that is not JSON', () => {
		expect(codeOf(() => parseLock('{"packages": ['))).toBe('LockMismatch');
	});

	it('refuses a top level that is not an object', () => {
		expect(codeOf(() => parseLock('[]'))).toBe('LockMismatch');
	});

	it('refuses a lock with no content-hash', () => {
		expect(codeOf(() => parseLock({ packages: [] }))).toBe('LockMismatch');
	});

	it('refuses packages that are not a list', () => {
		expect(codeOf(() => parseLock(lockWith({ packages: {} })))).toBe('LockMismatch');
	});

	it('refuses a package name without vendor/name', () => {
		expect(codeOf(() => parseLock(lockWith({ packages: [packageNamed('drupal')] })))).toBe(
			'LockMismatch'
		);
	});

	it('refuses a package with no version', () => {
		const bad = packageNamed('a/b', { version: undefined });
		expect(codeOf(() => parseLock(lockWith({ packages: [bad] })))).toBe('LockMismatch');
	});

	it('refuses a dist with no url', () => {
		const bad = packageNamed('a/b', { dist: { type: 'zip' } });
		expect(codeOf(() => parseLock(lockWith({ packages: [bad] })))).toBe('LockMismatch');
	});

	it('refuses a source with no reference', () => {
		const bad = packageNamed('a/b', {
			source: { type: 'git', url: 'https://example.test/x.git' }
		});
		expect(codeOf(() => parseLock(lockWith({ packages: [bad] })))).toBe('LockMismatch');
	});

	it('refuses a name listed in both packages and packages-dev', () => {
		const dup = lockWith({
			packages: [packageNamed('a/b')],
			'packages-dev': [packageNamed('a/b')]
		});
		expect(codeOf(() => parseLock(dup))).toBe('LockMismatch');
	});

	it('refuses a require value that is not a string', () => {
		const bad = packageNamed('a/b', { require: { 'a/c': 1 } });
		expect(codeOf(() => parseLock(lockWith({ packages: [bad] })))).toBe('LockMismatch');
	});

	it('refuses a Composer 1 lock as unsupported', () => {
		const old = lockWith({ 'plugin-api-version': '1.1.0' });
		expect(codeOf(() => parseLock(old))).toBe('UnsupportedFeature');
	});
});
