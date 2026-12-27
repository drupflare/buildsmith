import type { LockedPackage, ParsedLock } from '../../composer/lock';
import { BuildsmithError } from '../../core/errors';
import { STOCK_VERSION } from './project/stock';

/** The core package a Drupal consumer's composer.lock carries. */
export const DRUPAL_CORE_PACKAGE = 'drupal/core';

/**
 * The drupal/core entry the consumer's lock pins. Renovate bumps it through composer.json and
 * composer.lock; the tree comes from installing that lock.
 *
 * @throws {BuildsmithError} `Unsatisfiable` when the lock names no drupal/core.
 */
export function drupalCorePackage(lock: ParsedLock): LockedPackage {
	const pkg = [...lock.packages, ...lock.packagesDev].find((p) => p.name === DRUPAL_CORE_PACKAGE);
	if (pkg === undefined) {
		throw new BuildsmithError('Unsatisfiable', `the lock names no ${DRUPAL_CORE_PACKAGE}`, {
			stage: 'resolve',
			remedy: 'require drupal/core-recommended in composer.json and run composer update'
		});
	}
	return pkg;
}

/** The Drupal core version a lock pins, or the stock version when no lock is given. */
export function drupalCoreVersionOf(lock?: ParsedLock): string {
	return lock === undefined ? STOCK_VERSION : drupalCorePackage(lock).version;
}
