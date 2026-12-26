import { parseLock, type ParsedLock } from '../../../composer/lock';
import lock from './data/recommended-project.lock.json';
// drupal/recommended-project's own composer.json at STOCK_COMMIT, unedited
import template from './data/recommended-project.json';

/** The Composer project every stock profile starts from. */
export const STOCK_PACKAGE = 'drupal/recommended-project';

/** The core release the shipped lock holds. */
export const STOCK_VERSION = '11.4.15';

/** The source commit of {@link STOCK_PACKAGE} at {@link STOCK_VERSION}. */
export const STOCK_COMMIT = 'eb18806e0043dda75ffd467edd09659ce8e0e548';

export const STOCK_PROFILES = ['standard', 'minimal', 'demo_umami'] as const;

export type StockProfile = (typeof STOCK_PROFILES)[number];

/**
 * The core constraint a stock build pins for a requested release: an exact `x.y.z` as given, the
 * shipped release for a prefix of it such as `11.4`, and otherwise a caret range.
 */
export function stockCore(version: string = STOCK_VERSION): string {
	if (/^\d+\.\d+\.\d+$/.test(version)) return version;
	return STOCK_VERSION.startsWith(`${version}.`) ? STOCK_VERSION : `^${version}`;
}

/**
 * The composer.json a stock build installs: the recommended project with its core packages pinned.
 * At {@link STOCK_VERSION} its lock is {@link stockLockText}.
 */
export function stockComposerJson(version?: string): Record<string, unknown> {
	const root = structuredClone(template) as Record<string, unknown>;
	const require = root.require as Record<string, string>;
	for (const name of Object.keys(require)) {
		if (name.startsWith('drupal/core-')) require[name] = stockCore(version);
	}
	return root;
}

/** The entry id a stock profile's bundle carries, for example `stock-standard`. */
export function stockEntryId(profile: StockProfile): string {
	return `stock-${profile.replace(/_/g, '-')}`;
}

/** The composer.lock text shipped for the stock project. Every stock profile installs from it. */
export function stockLockText(): string {
	return `${JSON.stringify(lock, null, 4)}\n`;
}

/** The parsed stock lock. */
export function stockLock(): ParsedLock {
	return parseLock(lock as Record<string, unknown>);
}
