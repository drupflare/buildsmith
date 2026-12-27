import type { LockedPackage, ParsedLock } from '../../composer/lock';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import { WORDPRESS_CORE, type WordPressCore } from './packages';

/**
 * The Packagist package whose dist is the official wordpress.org zip, so Renovate can bump it like
 * any Composer package.
 */
export const WORDPRESS_CORE_PACKAGE = 'roots/wordpress-full';

/** Other Packagist WordPress cores; a lock that names one is refused. */
const OTHER_CORES = ['johnpbloch/wordpress-core', 'roots/wordpress-core', 'roots/wordpress'];

/**
 * The core a consumer's composer.lock pins, or the built-in {@link WORDPRESS_CORE} when the lock
 * names no WordPress core.
 *
 * The dist's shasum is a sha1 the lock carries, and it is checked against the download. A lock
 * with an empty shasum trusts the zip on first use.
 *
 * @throws {BuildsmithError} `UnsupportedFeature` for another WordPress core package or a dist that
 *   is not a zip, `Unsatisfiable` for a shasum that is not sha1 hex.
 */
export function wordpressCoreOf(lock?: ParsedLock): WordPressCore {
	if (lock === undefined) return WORDPRESS_CORE;
	const other = lock.packages.find((p) => OTHER_CORES.includes(p.name));
	if (other !== undefined) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`${other.name} is not a supported WordPress core`,
			{ stage: 'resolve', remedy: `require ${WORDPRESS_CORE_PACKAGE} instead` }
		);
	}
	const pkg = lock.packages.find((p) => p.name === WORDPRESS_CORE_PACKAGE);
	return pkg === undefined ? WORDPRESS_CORE : coreOf(pkg);
}

function coreOf(pkg: LockedPackage): WordPressCore {
	const dist = pkg.dist;
	if (dist?.type !== 'zip' || !dist.url.startsWith('https://')) {
		throw new BuildsmithError('UnsupportedFeature', `${pkg.name} does not ship an https zip`, {
			stage: 'resolve',
			remedy: 'pin the wordpress.org release zip'
		});
	}
	const shasum = dist.shasum ?? '';
	if (shasum !== '' && !/^[0-9a-f]{40}$/.test(shasum)) {
		throw new BuildsmithError('Unsatisfiable', `${pkg.name} shasum is not a sha1 digest`, {
			stage: 'resolve',
			remedy: 'run composer update so the lock records the dist sha1'
		});
	}
	return {
		version: pkg.version,
		tarball: dist.url,
		...(shasum === '' ? {} : { digest: `sha1:${shasum}` as Digest })
	};
}
