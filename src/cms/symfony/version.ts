import type { ParsedLock } from '../../composer/lock';
import { BuildsmithError } from '../../core/errors';

/** The Symfony lines an application can lock to: the 7.4 LTS and every 8.x release. */
const SUPPORTED_LINE = /^(7\.4|8)\.\d+/;

/**
 * The Symfony version the application's composer.lock pins, with the leading `v` removed.
 *
 * @throws {BuildsmithError} `UnsupportedFeature` when the lock names no `symfony/framework-bundle`,
 *   or pins a line other than 7.4 or 8.x.
 */
export function symfonyVersionOf(lock: ParsedLock | undefined): string {
	const pkg = lock?.packages.find((p) => p.name === 'symfony/framework-bundle');
	if (pkg === undefined) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			'composer.lock pins no symfony/framework-bundle',
			{
				stage: 'resolve',
				remedy: 'commit composer.lock so the Symfony version is known'
			}
		);
	}
	const version = pkg.version.replace(/^v/, '');
	if (!SUPPORTED_LINE.test(version)) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`Symfony ${version} is not a supported line`,
			{
				stage: 'resolve',
				remedy: 'lock the app to Symfony 7.4 or 8.x'
			}
		);
	}
	return version;
}
