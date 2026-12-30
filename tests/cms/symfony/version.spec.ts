import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { symfonyVersionOf } from '../../../src/cms/symfony/version';
import { parseLock } from '../../../src/composer/lock';

const lockOf = (version: string) =>
	parseLock({
		'content-hash': 'abc',
		packages: [
			{
				name: 'symfony/framework-bundle',
				version,
				type: 'symfony-bundle',
				require: {},
				autoload: {}
			}
		]
	});

describe('symfonyVersionOf', () => {
	it.each([
		['v7.4.3', '7.4.3'],
		['v8.2.0', '8.2.0'],
		['8.0.1', '8.0.1']
	])('reads %s from the lock as %s', (locked, expected) => {
		expect(symfonyVersionOf(lockOf(locked))).toBe(expected);
	});

	it.each(['v6.4.20', 'v7.3.0', 'v9.0.0', 'v5.4.1'])('refuses %s', (locked) => {
		expect(() => symfonyVersionOf(lockOf(locked))).toThrow(/is not a supported line/);
	});

	it('refuses a lock with no symfony/framework-bundle', () => {
		const lock = parseLock({ 'content-hash': 'abc', packages: [] });
		expect(() => symfonyVersionOf(lock)).toThrow(/no symfony\/framework-bundle/);
	});

	it('refuses a tree with no lock', () => {
		expect(() => symfonyVersionOf(undefined)).toThrow(/no symfony\/framework-bundle/);
	});

	it('reads the fixture application lock as the 8.2 line the skeleton pins', () => {
		const text = readFileSync(
			resolve(import.meta.dirname, '../../fixtures/symfony-app/composer.lock'),
			'utf8'
		);
		expect(symfonyVersionOf(parseLock(text))).toBe('8.2.2');
	});
});
