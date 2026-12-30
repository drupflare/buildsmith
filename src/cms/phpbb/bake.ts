import { bakeAssets, BROWSER_FILES, cacheHeaders, type AssetRules } from '../../bake/assets';
import { bakeDriver, type DriverSources } from '../../bake/driver';
import { holdsText, type MysqlDatabase } from '../../bake/mysql';
import { under } from '../../bake/overlay';
import { perFilePack } from '../../bake/pack';
import { scrubSecrets } from '../../bake/scrub';
import { bakeSql, type SqlReader } from '../../bake/sql';
import type { BakedFile, BakeInput } from '../../bake/types';
import { BuildsmithError } from '../../core/errors';
import type { TreeHandle } from '../../core/types';
import { installPhpbb, type InstallPhpbbOptions } from './install';
import { isPackedFile } from './pack-rules';
import { phpbbSqlRules } from './sql-rules';

/** The table prefix the installer writes. */
export const PHPBB_PREFIX = 'phpbb_';

/** The browser files phpBB serves from its own directories. The pack skips them. */
export const PHPBB_STATIC_RULES: AssetRules = {
	under: ['styles/', 'assets/', 'images/'],
	serve: BROWSER_FILES,
	skip: []
};

export interface BakePhpbbSiteOptions extends Omit<InstallPhpbbOptions, 'database'> {
	/** The database the installer's driver reaches through the translator on the same interpreter. */
	translator: MysqlDatabase;
	/** Where the installer is told to connect. The bridge answers for whatever host it names. */
	database: InstallPhpbbOptions['database'];
}

/**
 * Installs phpBB through the consumer's database and returns the installed tree, plus its database
 * as `site.sqlite`. The install passwords must not appear in the database; the leak check refuses a
 * database that holds either.
 *
 * @throws {BuildsmithError} `PolicyDenied` when the database holds a password the install generated
 *   or was given.
 */
export async function bakePhpbbSite(
	options: BakePhpbbSiteOptions
): Promise<{ files: BakedFile[]; tree: TreeHandle; adminPassword: string }> {
	const { translator, ...install } = options;
	const installed = await installPhpbb(install);
	const bytes = translator.export();
	for (const secret of [installed.adminPassword, options.database.password]) {
		if (holdsText(bytes, secret)) {
			throw new BuildsmithError(
				'PolicyDenied',
				'the baked database carries an install password',
				{
					stage: 'transform',
					remedy: 'scrub the row that holds it before the bake ships'
				}
			);
		}
	}
	return {
		files: [{ path: 'site.sqlite', bytes }],
		tree: installed.tree,
		adminPassword: installed.adminPassword
	};
}

export interface BakePhpbbRuntimeOptions {
	/** The installed tree: the rewritten code, without config.php or install/. */
	tree: BakeInput;
	/** The three driver source packages, chosen by the caller. */
	driver: DriverSources;
	/** The site database the installer wrote, as SQLite bytes. */
	database: Uint8Array;
	/** Opens the site database for reading; `openSqliteReader` from `hosts/node` does. */
	openDatabase: (bytes: Uint8Array) => Promise<SqlReader & { close?(): void }>;
	/** The table prefix the installer used. */
	prefix?: string;
}

/**
 * Builds the files a phpBB worker loads, under `assets/phpbb/` for the code pack, the driver map and
 * the database chunks. The site directory `assets/phpbb-site/` gets the static files, a `_headers`,
 * and a copy of the pack.
 */
export async function bakePhpbbRuntime(options: BakePhpbbRuntimeOptions): Promise<BakedFile[]> {
	const driver = await bakeDriver(options.driver, { cms: 'phpbb' });
	const reader = await options.openDatabase(options.database);
	let chunks: BakedFile[];
	try {
		chunks = await bakeSql(reader, { rules: phpbbSqlRules(options.prefix) });
	} finally {
		reader.close?.();
	}
	const files = [
		...driver,
		...(await perFilePack(options.tree, 'phpbb/pf/core', { include: isPackedFile })),
		...under('phpbb/sql', chunks)
	];
	const pack = scrubSecrets(files, []).files;
	const browser = await bakeAssets(options.tree, PHPBB_STATIC_RULES);
	const headers = cacheHeaders(
		browser.map((file) => file.path),
		PHPBB_STATIC_RULES.under
	);
	const site = [...browser, { path: '_headers', bytes: new TextEncoder().encode(headers) }];
	return [...under('assets', pack), ...under('assets/phpbb-site', [...site, ...pack])];
}
