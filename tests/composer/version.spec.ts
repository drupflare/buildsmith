import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	compareNormalized,
	isBranch,
	normalizeVersion,
	stabilityOf
} from '../../src/composer/version';
import { isBuildsmithError } from '../../src/core/errors';

const oracle = join(dirname(fileURLToPath(import.meta.url)), '../../../corpus-native/varbase/site');
const installedJson = join(oracle, 'vendor/composer/installed.json');

function thrownCode(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : undefined;
	}
	return undefined;
}

describe('normalizeVersion', () => {
	it.skipIf(!existsSync(installedJson))(
		'reproduces version_normalized for every package in the oracle install',
		() => {
			const installed = JSON.parse(readFileSync(installedJson, 'utf8')) as {
				packages: { name: string; version: string; version_normalized: string }[];
			};
			expect(installed.packages.length).toBeGreaterThan(0);
			const mismatches = installed.packages
				.filter((pkg) => normalizeVersion(pkg.version) !== pkg.version_normalized)
				.map((pkg) => `${pkg.name} ${pkg.version} -> ${pkg.version_normalized}`);
			expect(mismatches).toEqual([]);
		}
	);

	it.each([
		['v1.3.3', '1.3.3.0'],
		['1.2', '1.2.0.0'],
		['dev-main', 'dev-main'],
		['dev-feature/foo', 'dev-feature/foo'],
		['1.x-dev', '1.9999999.9999999.9999999-dev'],
		['1.2.3-RC1', '1.2.3.0-RC1'],
		['1.2.3-p1', '1.2.3.0-patch1'],
		['1.2.3-STABLE', '1.2.3.0-stable'],
		['1.0.0-b.3', '1.0.0.0-beta3'],
		['1.0.0-patch', '1.0.0.0-patch'],
		['2024-01-01', '2024.01.01']
	])('normalizes %s to %s', (raw, normalized) => {
		expect(normalizeVersion(raw)).toBe(normalized);
	});

	it.each(['latest', '', '1.0.0.0.0'])('refuses %j as UnsupportedFeature', (raw) => {
		expect(thrownCode(() => normalizeVersion(raw))).toBe('UnsupportedFeature');
	});
});

describe('stabilityOf', () => {
	it.each([
		['dev-main', 'dev'],
		['1.0.0.0-alpha1', 'alpha'],
		['1.0.0.0-beta9', 'beta'],
		['1.0.0.0-RC1', 'RC'],
		['1.0.0.0-p1', 'stable'],
		['1.0.0.0', 'stable']
	])('reads %s as %s', (version, stability) => {
		expect(stabilityOf(version)).toBe(stability);
	});
});

describe('compareNormalized', () => {
	it.each([
		['dev-main', '1.0.0.0', -1],
		['1.0.0.0-RC1', '1.0.0.0-beta9', 1],
		['1.0.0.0-patch1', '1.0.0.0', 1],
		['1.2.0.0', '1.10.0.0', -1]
	])('compares %s with %s as %i', (a, b, order) => {
		expect(compareNormalized(a, b)).toBe(order);
	});
});

describe('isBranch', () => {
	it('tells a dev branch from a numbered version', () => {
		expect(isBranch('dev-main')).toBe(true);
		expect(isBranch('1.0.0.0')).toBe(false);
	});
});
