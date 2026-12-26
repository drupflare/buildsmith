import { readOnlyTransport, settingsCommands } from './copy';
import { discoverLayout, discoverSites, type SourceLayout } from './discover';
import { migrateError } from './errors';
import { readSourceIdentity } from './read-identity';
import {
	assertUniqueDestinations,
	destinationKey,
	workerName,
	type DestinationKey
} from './source-identity';
import type { Transport } from './transport';

export interface PlannedSite {
	siteDir: string;
	host: string | null;
	/** other names `sites.php` maps to this site; they get no destination of their own */
	aliases: string[];
	/** the short id of this site's layout */
	id: string;
	uuid: string;
	/** the full source digest, which a deployment receipt carries */
	digest: string;
	worker: string;
}

export interface SitePlan {
	version: 1;
	host: string;
	docroot: string;
	sites: PlannedSite[];
}

/** who the destinations belong to; part of each destination key, so of each worker name */
export interface Destination {
	organisation: string;
	plane: string;
	account: string;
	environment: string;
	/** the readable half of the worker name */
	label: string;
}

export interface SitePlanOptions {
	/** the source as the caller reaches it, such as `deploy@old.example` */
	host: string;
	/** a docroot given by hand; vhost scanning is skipped when it is */
	root?: string | undefined;
	destination: Destination;
}

/** drush as the site's own user, against the site's own uri */
function drush(layout: SourceLayout): string {
	if (layout.drush === null) return `cd ${layout.docroot} && drush`;
	const as = layout.drush.user === null ? '' : `runuser -u ${layout.drush.user} -- `;
	const uri = layout.uri === null ? '' : ` --uri=${layout.uri}`;
	return `${as}${layout.drush.bin} --root=${layout.docroot}${uri}`;
}

/**
 * Splits a docroot into one destination per site: the sites under it, each one's identity and the
 * name its copy takes.
 *
 * Reads the source only, through the read-only allow-list. A host name `sites.php` maps to a site
 * already listed is an alias of it, and two sites that resolve to one destination are refused.
 */
export async function planSites(
	source: Transport,
	opts: SitePlanOptions
): Promise<{ plan: SitePlan; layouts: Map<string, SourceLayout> }> {
	const transport = readOnlyTransport(source);
	const base = await discoverLayout(transport, { root: opts.root, host: opts.host });
	const groups = await discoverSites(transport, base.docroot);
	if (groups.length === 0) {
		throw migrateError(
			'finding',
			`${base.docroot} on ${opts.host} holds no site with a readable settings.php`,
			null,
			'no-sites'
		);
	}
	const sites: PlannedSite[] = [];
	const layouts = new Map<string, SourceLayout>();
	const keys: DestinationKey[] = [];
	const { label, ...owner } = opts.destination;
	for (const group of groups) {
		// the same discovery a single-site run does, so both name the site by the same uri
		const layout = await discoverLayout(
			transport,
			group.host === null
				? { root: base.docroot, host: opts.host }
				: { root: opts.root, host: opts.host, site: group.host }
		);
		const settings = (await transport.exec(settingsCommands(base.docroot, group.siteDir)[0]!))
			.stdout;
		const identity = await readSourceIdentity(transport, {
			host: opts.host,
			docroot: layout.docroot,
			siteDir: group.siteDir,
			uri: layout.uri,
			driver: null,
			drush: drush(layout),
			settings,
			aliases: group.aliases
		});
		const key = destinationKey({ ...owner, source: identity.id });
		keys.push(key);
		const site: PlannedSite = {
			siteDir: group.siteDir,
			host: group.host,
			aliases: group.aliases,
			id: layout.id,
			uuid: identity.input.siteUuid,
			digest: identity.digest,
			worker: workerName(label, key)
		};
		sites.push(site);
		layouts.set(site.worker, layout);
	}
	assertUniqueDestinations(keys);
	return { plan: { version: 1, host: opts.host, docroot: base.docroot, sites }, layouts };
}
