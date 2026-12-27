import {
	bakeAssets,
	BROWSER_FILES,
	cacheHeaders,
	entryBytes,
	isRegularFile,
	type AssetRules
} from '../../bake/assets';
import { bakeDriver, type DriverSources } from '../../bake/driver';
import { under } from '../../bake/overlay';
import { perFilePack } from '../../bake/pack';
import { scrubSecrets } from '../../bake/scrub';
import { bakeSql, type SqlReader } from '../../bake/sql';
import { type BakedFile, type BakeInput } from '../../bake/types';
import { BuildsmithError } from '../../core/errors';
import { isPackedFile } from './pack-rules';
import { joomlaSqlRules } from './sql-rules';

/** The media and template files a browser fetches. The pack skips them. */
export const JOOMLA_STATIC_RULES: AssetRules = {
	under: ['media/', 'templates/', 'administrator/templates/'],
	serve: BROWSER_FILES,
	skip: []
};

const SITE_CONFIG = /\bclass\s+JConfig\b/;
const FILLED_SECRET = /\$(?:password|secret|smtppass)\s*=\s*(['"])(?!\1)/;

/** A copy of configuration.php can carry any name, so a filled JConfig class is refused. */
async function refuseSiteConfig(tree: BakeInput): Promise<void> {
	const decoder = new TextDecoder();
	for (const entry of tree.tree.entries) {
		if (!isRegularFile(entry) || !entry.path.endsWith('.php') || !isPackedFile(entry.path))
			continue;
		const text = decoder.decode(await entryBytes(tree, entry));
		if (SITE_CONFIG.test(text) && FILLED_SECRET.test(text)) {
			throw new BuildsmithError('PolicyDenied', `${entry.path} holds site credentials`, {
				stage: 'transform',
				remedy: 'remove the copy of configuration.php from the tree'
			});
		}
	}
}

export interface BakeJoomlaRuntimeOptions {
	/** The Joomla tree. A `configuration.php` in it is left out of the pack. */
	tree: BakeInput;
	/** The three driver source packages, chosen by the caller. */
	driver: DriverSources;
	/** The site database the installer wrote, as SQLite bytes. */
	database: Uint8Array;
	/** Opens the site database for reading; `openSqliteReader` from `hosts/node` does. */
	openDatabase: (bytes: Uint8Array) => Promise<SqlReader & { close?(): void }>;
	/** The table prefix the installer used. Default `jos_`. */
	prefix?: string;
}

/**
 * Builds the files a Joomla worker loads, at the paths a release payload carries them: the driver
 * map, the code pack and the database chunks under `assets/joomla/`. The site directory
 * `assets/joomla-site/` gets the media and template files, a `_headers`, and a copy of the pack.
 * Refuses a set that still carries a site secret.
 */
export async function bakeJoomlaRuntime(options: BakeJoomlaRuntimeOptions): Promise<BakedFile[]> {
	await refuseSiteConfig(options.tree);
	const driver = await bakeDriver(options.driver, { cms: 'joomla' });

	const reader = await options.openDatabase(options.database);
	let chunks: BakedFile[];
	try {
		chunks = await bakeSql(reader, { rules: joomlaSqlRules(options.prefix) });
	} finally {
		reader.close?.();
	}

	const files = [
		...driver,
		...(await perFilePack(options.tree, 'joomla/pf/core', { include: isPackedFile })),
		...under('joomla/sql', chunks)
	];
	const pack = scrubSecrets(files, []).files;
	const browser = await bakeAssets(options.tree, JOOMLA_STATIC_RULES);
	const headers = cacheHeaders(
		browser.map((file) => file.path),
		JOOMLA_STATIC_RULES.under
	);
	const site = [...browser, { path: '_headers', bytes: new TextEncoder().encode(headers) }];
	return [...under('assets', pack), ...under('assets/joomla-site', [...site, ...pack])];
}
