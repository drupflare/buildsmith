import { guardedFetch } from '../../composer/http';
import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Host } from '../../core/types';
import { publicHttpsRemote } from '../../git/transport/http';
import {
	JOOMLA_RELEASES,
	joomlaPackageName,
	joomlaPackageUrl,
	type JoomlaMajor,
	type JoomlaRelease
} from './releases';

const MAJORS: readonly number[] = [3, 4, 5, 6];
const RELEASES = 'https://api.github.com/repos/joomla/joomla-cms/releases/tags';
const MiB = 1024 * 1024;

export interface JoomlaSourceOptions {
	host: Pick<Host, 'fetch' | 'blobs'>;
	meter: BudgetMeter;
	signal?: AbortSignal;
}

/**
 * The Joomla versions a consumer names under `extra.buildsmith.joomla` in its composer.json, keyed
 * by major. Joomla is not a Composer package, so Renovate bumps these values with a custom regex
 * manager.
 *
 * @throws {BuildsmithError} `UnsupportedFeature` for a major with no release, `Unsatisfiable` for a
 *   value that is not `x.y.z`.
 */
export function joomlaVersionsOf(
	composerJson: Record<string, unknown>
): Partial<Record<JoomlaMajor, string>> {
	const extra = composerJson.extra as { buildsmith?: { joomla?: Record<string, unknown> } };
	const named = extra?.buildsmith?.joomla ?? {};
	const out: Partial<Record<JoomlaMajor, string>> = {};
	for (const [key, version] of Object.entries(named)) {
		const major = Number(key);
		if (!MAJORS.includes(major)) {
			throw new BuildsmithError('UnsupportedFeature', `no Joomla ${key} release is pinned`, {
				stage: 'resolve',
				remedy: 'use Joomla 3, 4, 5 or 6'
			});
		}
		if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
			throw new BuildsmithError(
				'Unsatisfiable',
				`Joomla ${key} version ${String(version)} is not x.y.z`,
				{ stage: 'resolve', remedy: 'name the release by its version, for example 6.2.0' }
			);
		}
		out[major as JoomlaMajor] = version;
	}
	return out;
}

/**
 * The full package of a Joomla major at `version`.
 *
 * The built-in table answers its own version with its digest. Any other version reads the digest
 * GitHub publishes for that release asset, then the download is checked against it. Both come from
 * GitHub, so the check catches a damaged download, not a release GitHub has changed.
 *
 * @throws {BuildsmithError} `Unsatisfiable` when GitHub has no such release, `UnsupportedFeature`
 *   when it publishes no sha256 for the full package.
 */
export async function joomlaReleaseAt(
	major: JoomlaMajor,
	version: string,
	options: JoomlaSourceOptions
): Promise<JoomlaRelease> {
	const pinned = JOOMLA_RELEASES[major];
	if (pinned.version === version) return pinned;

	const format = pinned.format;
	const name = joomlaPackageName(version, format);
	const doc = await guardedFetch(options.host, `${RELEASES}/${version}`, {
		meter: options.meter,
		allowRemote: publicHttpsRemote,
		maxBytes: MiB,
		accept: 'application/vnd.github+json',
		...(options.signal ? { signal: options.signal } : {})
	});
	if (doc === null) {
		throw new BuildsmithError('Unsatisfiable', `Joomla ${version} is not a GitHub release`, {
			stage: 'resolve',
			remedy: 'name a version Joomla publishes'
		});
	}
	const release = JSON.parse(new TextDecoder().decode(doc.bytes)) as {
		assets?: { name: string; digest?: string | null }[];
	};
	const digest = release.assets?.find((a) => a.name === name)?.digest;
	if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
		throw new BuildsmithError('UnsupportedFeature', `GitHub publishes no sha256 for ${name}`, {
			stage: 'resolve',
			remedy: 'use a release whose full package has a published digest'
		});
	}
	return {
		major,
		version,
		format,
		url: joomlaPackageUrl(version, format),
		sha256: digest.slice('sha256:'.length)
	};
}
