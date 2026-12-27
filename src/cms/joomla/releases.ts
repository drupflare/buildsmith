import { BuildsmithError } from '../../core/errors';

/** A Joomla major version this module knows how to read. */
export type JoomlaMajor = 3 | 4 | 5 | 6;

/** One official full package, pinned by version, archive format and SHA-256. */
export interface JoomlaRelease {
	major: JoomlaMajor;
	version: string;
	format: 'zip' | 'tar.gz';
	url: string;
	sha256: string;
}

/**
 * The pinned full package of each major. Joomla 6 is the 6.2.0 tarball the worker's lock pins;
 * Joomla 3 to 5 are the latest ZIP releases. Digests for the ZIP assets are the ones GitHub publishes
 * for each asset, except Joomla 3, which GitHub publishes none for and which was computed from the
 * downloaded asset.
 */
export const JOOMLA_RELEASES: Readonly<Record<JoomlaMajor, JoomlaRelease>> = {
	3: release(
		3,
		'3.10.12',
		'zip',
		'f1d070e1057abd16d31c2e0417119a0a6612d24ea290824cb1f1c392176f383e'
	),
	4: release(
		4,
		'4.4.14',
		'zip',
		'a1877816e070fa087529afcd73f214b7d5d76964d3ede0c3e6dfd354baad27b8'
	),
	5: release(
		5,
		'5.4.12',
		'zip',
		'd810c9f98449517d0cd6ffc377fe844a63951fdeea3204686e3430cec3968432'
	),
	6: release(
		6,
		'6.2.0',
		'tar.gz',
		'f7a4c3962c4a8682f5847ea9d47d2848f6eb475109805935c9e19a5c6511829d'
	)
};

/** The file name GitHub gives a Joomla full package. */
export function joomlaPackageName(version: string, format: 'zip' | 'tar.gz'): string {
	return `Joomla_${version}-Stable-Full_Package.${format}`;
}

/** The download URL of a Joomla full package on its GitHub release. */
export function joomlaPackageUrl(version: string, format: 'zip' | 'tar.gz'): string {
	const name = joomlaPackageName(version, format);
	return `https://github.com/joomla/joomla-cms/releases/download/${version}/${name}`;
}

function release(
	major: JoomlaMajor,
	version: string,
	format: 'zip' | 'tar.gz',
	sha256: string
): JoomlaRelease {
	return { major, version, format, url: joomlaPackageUrl(version, format), sha256 };
}

/**
 * The pinned release for a major version.
 *
 * @throws {BuildsmithError} `UnsupportedFeature` when the major is not one of 3 to 6.
 */
export function joomlaRelease(major: number): JoomlaRelease {
	if (major !== 3 && major !== 4 && major !== 5 && major !== 6) {
		throw new BuildsmithError('UnsupportedFeature', `no Joomla ${major} release is pinned`, {
			stage: 'resolve',
			remedy: 'use Joomla 3, 4, 5 or 6'
		});
	}
	return JOOMLA_RELEASES[major];
}
