import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	generateInstalled,
	type InstalledPackage,
	type InstalledRoot
} from '../../src/composer/installed';
import { installPath } from '../../src/composer/installers';
import { parseLock, type LockedPackage } from '../../src/composer/lock';
import { isBuildsmithError } from '../../src/core/errors';

const oracle = join(dirname(fileURLToPath(import.meta.url)), '../../../corpus-native/varbase/site');

// The root block of the oracle's installed.php, which the lock does not describe.
const ROOT: InstalledRoot = {
	name: 'drupal/varbase_project',
	prettyVersion: '11.0.x-dev',
	version: '11.0.9999999.9999999-dev',
	reference: null,
	type: 'project',
	installPath: '../../'
};

function firstDifference(expected: string, actual: string): string | null {
	const a = expected.split('\n');
	const b = actual.split('\n');
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] !== b[i])
			return `line ${i + 1}: expected ${JSON.stringify(a[i])}, got ${JSON.stringify(b[i])}`;
	}
	return null;
}

function lockedPackage(overrides: Partial<LockedPackage>): LockedPackage {
	return {
		name: 'acme/thing',
		version: '1.0.0',
		type: 'library',
		require: {},
		autoload: {},
		bin: [],
		extra: {},
		raw: {},
		...overrides
	};
}

describe('installed.json and installed.php against the oracle install', () => {
	it.skipIf(!existsSync(join(oracle, 'vendor/composer/installed.php')))(
		'writes both files byte for byte',
		() => {
			const lock = parseLock(readFileSync(join(oracle, 'composer.lock'), 'utf8'));
			const composer = JSON.parse(readFileSync(join(oracle, 'composer.json'), 'utf8')) as {
				config?: Record<string, unknown>;
				extra?: Record<string, unknown>;
			};
			const root = { config: composer.config, extra: composer.extra };
			const packages: InstalledPackage[] = [...lock.packages, ...lock.packagesDev].map(
				(pkg) => {
					const metapackage = pkg.type === 'metapackage';
					return {
						pkg,
						installPath: metapackage ? null : installPath(pkg, root),
						installationSource: metapackage ? null : 'dist'
					};
				}
			);

			const out = generateInstalled({
				root: ROOT,
				packages,
				devPackageNames: [],
				devMode: true,
				aliases: lock.aliases
			});

			const json = readFileSync(join(oracle, 'vendor/composer/installed.json'), 'utf8');
			const php = readFileSync(join(oracle, 'vendor/composer/installed.php'), 'utf8');
			expect(firstDifference(json, out.json)).toBeNull();
			expect(firstDifference(php, out.php)).toBeNull();
		}
	);
});

describe('generateInstalled', () => {
	it('omits installation-source and writes a null install path for a metapackage', () => {
		const pkg = lockedPackage({ name: 'acme/meta', type: 'metapackage' });
		const out = generateInstalled({
			root: ROOT,
			packages: [{ pkg, installPath: null, installationSource: null }],
			devMode: false
		});
		const entry = (JSON.parse(out.json) as { packages: Record<string, unknown>[] })
			.packages[0]!;
		expect(entry).not.toHaveProperty('installation-source');
		expect(entry['install-path']).toBeNull();
	});

	it('writes version_normalized beside the version as the lock wrote it', () => {
		const pkg = lockedPackage({ version: 'v1.2' });
		const out = generateInstalled({
			root: ROOT,
			packages: [{ pkg, installPath: 'vendor/acme/thing', installationSource: 'dist' }],
			devMode: false
		});
		const entry = (JSON.parse(out.json) as { packages: Record<string, unknown>[] })
			.packages[0]!;
		expect(entry.version).toBe('v1.2');
		expect(entry.version_normalized).toBe('1.2.0.0');
	});

	it('refuses a version it cannot normalize', () => {
		const pkg = lockedPackage({ version: 'latest' });
		let code: string | undefined;
		try {
			generateInstalled({
				root: ROOT,
				packages: [{ pkg, installPath: 'vendor/acme/thing', installationSource: 'dist' }],
				devMode: false
			});
		} catch (error) {
			code = isBuildsmithError(error) ? error.code : undefined;
		}
		expect(code).toBe('UnsupportedFeature');
	});
});
