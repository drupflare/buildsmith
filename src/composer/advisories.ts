import type { Host } from '../core/types';
import { satisfies } from './constraint';
import { parseLock } from './lock';

/** Packagist's security advisory endpoint. It takes `packages[]` query parameters. */
export const PACKAGIST_ADVISORIES = 'https://packagist.org/api/security-advisories/';

/** drupal.org's endpoint, the `security-advisories` API its Composer repository declares. */
export const DRUPAL_ADVISORIES = 'https://packages.drupal.org/8/security-advisories';

const BATCH = 50;

/** An advisory that covers a locked version. */
export interface Advisory {
	id: string;
	package: string;
	version: string;
	title: string | null;
	link: string | null;
	cve: string | null;
	severity: string | null;
}

/** Advisories for one lock. `null` from {@link packagistAdvisories} means the feed was not read. */
export interface AdvisoryReport {
	advisories: Advisory[];
}

interface RawAdvisory {
	advisoryId: string;
	title?: string | null;
	link?: string | null;
	cve?: string | null;
	severity?: string | null;
	affectedVersions: string;
}

/**
 * Checks each locked package against Packagist's advisories, and each `drupal/*` package against
 * drupal.org's too. A version is listed unless its affected constraint is known not to match it, so
 * an unparseable constraint is reported. Returns `null` when any request fails: an unread feed is
 * unknown, not clean.
 */
export async function packagistAdvisories(
	lockText: string,
	host: Pick<Host, 'fetch'>
): Promise<AdvisoryReport | null> {
	const lock = parseLock(lockText);
	const packages = [...lock.packages, ...lock.packagesDev];
	const feeds = [
		{ url: PACKAGIST_ADVISORIES, packages },
		{ url: DRUPAL_ADVISORIES, packages: packages.filter((p) => p.name.startsWith('drupal/')) }
	];
	const found = new Map<string, Advisory>();
	for (const feed of feeds) {
		for (let i = 0; i < feed.packages.length; i += BATCH) {
			const batch = feed.packages.slice(i, i + BATCH);
			const query = batch.map((p) => `packages[]=${encodeURIComponent(p.name)}`).join('&');
			let response: Response;
			try {
				response = await host.fetch(`${feed.url}?${query}`, {
					headers: { accept: 'application/json' }
				});
			} catch {
				return null;
			}
			if (!response.ok) return null;
			const body = (await response.json()) as {
				advisories?: Record<string, RawAdvisory[]>;
			};
			for (const pkg of batch) {
				for (const advisory of body.advisories?.[pkg.name] ?? []) {
					if (satisfies(pkg.version, advisory.affectedVersions) === 'no') continue;
					found.set(`${pkg.name}:${advisory.advisoryId}`, {
						id: advisory.advisoryId,
						package: pkg.name,
						version: pkg.version,
						title: advisory.title ?? null,
						link: advisory.link ?? null,
						cve: advisory.cve ?? null,
						severity: advisory.severity ?? null
					});
				}
			}
		}
	}
	return { advisories: [...found.values()] };
}
