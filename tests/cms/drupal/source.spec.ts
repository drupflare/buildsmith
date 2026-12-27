import { describe, expect, it } from 'vitest';
import { STOCK_VERSION, stockLock } from '../../../src/cms/drupal/project/stock';
import { drupalCorePackage, drupalCoreVersionOf } from '../../../src/cms/drupal/source';
import { parseLock, type ParsedLock } from '../../../src/composer/lock';
import { isBuildsmithError } from '../../../src/core/errors';

/** A composer.lock holding the given packages, in the shape Composer writes them. */
function lockOf(packages: Record<string, unknown>[]): ParsedLock {
	return parseLock({ 'content-hash': 'test', packages, 'packages-dev': [] });
}

describe('drupal source', () => {
	it('falls back to the stock core version without a lock', () => {
		expect(drupalCoreVersionOf()).toBe(STOCK_VERSION);
	});

	it('reads the drupal/core version from the stock lock', () => {
		expect(drupalCoreVersionOf(stockLock())).toBe('11.4.15');
		expect(drupalCorePackage(stockLock()).name).toBe('drupal/core');
	});

	it('refuses a lock with no drupal/core', () => {
		try {
			drupalCorePackage(lockOf([]));
			expect.unreachable();
		} catch (error) {
			expect(isBuildsmithError(error) && error.code).toBe('Unsatisfiable');
		}
	});
});
