import { tokenize } from '@drupflare/anachron';
import { BROWSER_FILES, cacheHeaders, entryBytes, isRegularFile } from '../../bake/assets';
import { bakeDriver, type DriverSources } from '../../bake/driver';
import { overlayFiles, under } from '../../bake/overlay';
import { perFilePack } from '../../bake/pack';
import { scrubSecrets, type ScrubRule } from '../../bake/scrub';
import { bakeSql, type SqlReader } from '../../bake/sql';
import type { BakedFile, BakeInput } from '../../bake/types';
import { BuildsmithError } from '../../core/errors';
import { isProject, STOCK_LAYOUT, stockPath, webPath, type WordPressLayout } from './layout';
import { isPackedFile } from './pack-rules';
import { wordpressSqlRules } from './sql-rules';

/** The themes whose browser files ship: the one a stock site activates. */
export const WORDPRESS_THEMES: readonly string[] = ['twentytwentyfive'];

const CORE_PREFIXES = ['wp-includes/', 'wp-admin/'];
const THEME_DIR = /^wp-content\/themes\/([^/]+)\//;
const LITERAL_ASSET = /['"]\/?((?:wp-includes|wp-admin)\/[A-Za-z0-9_./-]+\.(?:js|css))['"]/g;

/**
 * The browser files of a WordPress tree, at their paths under the web root, as the site directory
 * lists them. Each file is judged by its stock name. Core drops a plain script or stylesheet that
 * has a `.min` twin, unless core PHP names it, since WordPress loads the plain file only under
 * `SCRIPT_DEBUG`. Right-to-left sheets are out too. A project publishes every theme and the browser
 * files of its own plugins and mu-plugins.
 */
export async function wordpressBrowserFiles(
	tree: BakeInput,
	layout: WordPressLayout = STOCK_LAYOUT
): Promise<BakedFile[]> {
	const entries = tree.tree.entries.filter(isRegularFile);
	const stock = new Map(entries.map((entry) => [stockPath(entry.path, layout), entry] as const));
	const paths = new Set(stock.keys());
	const named = new Set<string>();
	for (const [name, entry] of stock) {
		if (!name.endsWith('.php') || !CORE_PREFIXES.some((p) => name.startsWith(p))) continue;
		const text = new TextDecoder().decode(await entryBytes(tree, entry));
		for (const match of text.matchAll(LITERAL_ASSET)) named.add(match[1]!);
	}
	const out: BakedFile[] = [];
	for (const [name, entry] of stock) {
		if (!isBrowserFile(name, paths, named, isProject(layout))) continue;
		const url = webPath(entry.path, layout);
		if (url === undefined) continue;
		out.push({ path: url, bytes: await entryBytes(tree, entry) });
	}
	return out;
}

const OWN_PLUGIN = /^wp-content\/(mu-)?plugins\//;

function isBrowserFile(
	path: string,
	paths: ReadonlySet<string>,
	named: ReadonlySet<string>,
	project: boolean
) {
	const core = CORE_PREFIXES.some((p) => path.startsWith(p));
	const theme = THEME_DIR.exec(path)?.[1];
	const own = project && OWN_PLUGIN.test(path);
	const themed = theme !== undefined && (project || WORDPRESS_THEMES.includes(theme));
	if (!core && !own && !themed) return false;
	if (!BROWSER_FILES.test(path)) return false;
	if (own) return true;
	if (!core) return true;
	if (/-rtl(\.min)?\.css$/.test(path)) return false;
	const plain = /^(.*)\.(js|css)$/.exec(path);
	if (plain === null || /\.min$/.test(plain[1]!) || named.has(path)) return true;
	return !paths.has(`${plain[1]}.min.${plain[2]}`);
}

/** The eight constants WordPress reads its keys and salts from. */
export const WORDPRESS_SALT_NAMES = [
	'AUTH_KEY',
	'SECURE_AUTH_KEY',
	'LOGGED_IN_KEY',
	'NONCE_KEY',
	'AUTH_SALT',
	'SECURE_AUTH_SALT',
	'LOGGED_IN_SALT',
	'NONCE_SALT'
] as const;

const CONFIG = 'wp-config.php';

/** The placeholder `wp-config-sample.php` ships. It is not a secret. */
const SAMPLE_SALT = 'put your unique phrase here';

/** The drop-in's plugin tree. The driver's `db.php` replaces the drop-in, so the tree is never loaded. */
const DROPIN_PLUGIN = 'wp-content/plugins/sqlite-database-integration/';

const SECRET_NAMES = `DB_PASSWORD|${WORDPRESS_SALT_NAMES.join('|')}`;
const NAMES_A_SECRET = new RegExp(SECRET_NAMES);
// define, const, an array write, an array entry and putenv
const SALT_ASSIGN = new RegExp(
	[
		`\\bdefine\\s*\\(\\s*(['"])(?:${SECRET_NAMES})\\1\\s*,`,
		`\\bconst\\s+(?:${SECRET_NAMES})\\s*=`,
		`\\[\\s*(['"])(?:${SECRET_NAMES})\\2\\s*\\]\\s*(?:\\?\\?|\\.)?=(?![=>])`,
		`(['"])(?:${SECRET_NAMES})\\3\\s*=>`,
		`\\bputenv\\s*\\(\\s*(?=['"](?:${SECRET_NAMES})=)`
	].join('|'),
	'gi'
);
const PUTENV_NAME = new RegExp(`(['"])(?:${SECRET_NAMES})=`, 'g');
// reading a variable out of the environment names it, and the name is no secret
const ENV_READ = /(?:\b(?:getenv|env)\s*\(\s*|\$_(?:ENV|SERVER)\s*\[\s*)(['"])\w+\1\s*[)\]]/g;
const STRING_LITERAL = /(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
// what wp-config-sample.php holds, which is packed and is no secret
const PLACEHOLDERS = new Set(['', SAMPLE_SALT, 'password_here']);

// local, backup and environment variants hold the same credentials as wp-config.php
const CONFIG_FILE =
	/(?:^|\/)(?:wp-config(?!-sample\.php$)[^/]*|local-config[^/]*|\.env[^/]*|[^/]*\.env\.php)$/i;

/** Blanks one salt line in `wp-config.php`. One rule per name, because a rule matches one line. */
export const WORDPRESS_SCRUB_RULES: readonly ScrubRule[] = WORDPRESS_SALT_NAMES.map((name) => ({
	path: CONFIG,
	kind: 'wordpress-salt',
	find: new RegExp(`^define\\( '${name}', '[^']+' \\);$`, 'm'),
	replace: `define( '${name}', '' );`
}));

/**
 * Blanks every salt line in one file. `scrubSecrets` applies the first rule that names a path, so
 * each name takes its own pass. Returns the input object when nothing changed.
 */
export function scrubWordPressSalts(file: BakedFile): BakedFile {
	let current = file;
	for (const rule of WORDPRESS_SCRUB_RULES) {
		current = scrubSecrets([current], [rule]).files[0]!;
	}
	return current;
}

/**
 * Whether the WordPress pack carries a tree path. The pack holds what PHP and the browser loader
 * read from the core tree. Driver files come from `driver.json`, `wp-config.php` is written at boot
 * with the site's own salts, and the drop-in's plugin tree is never loaded.
 */
export function packsPath(path: string, driverPaths: ReadonlySet<string>): boolean {
	return (
		isPackedFile(path) &&
		!driverPaths.has(path) &&
		!CONFIG_FILE.test(path) &&
		!path.startsWith(DROPIN_PLUGIN)
	);
}

export interface BakeWordPressRuntimeOptions {
	/** The WordPress tree with its `wp-config.php`, without the driver modules. */
	tree: BakeInput;
	driver: DriverSources;
	/** What `bakeWordPressSite` returned: `site.sqlite`. */
	site: readonly BakedFile[];
	/** Opens the site database for reading; `openSqliteReader` from `hosts/node` does. */
	openDatabase: (bytes: Uint8Array) => Promise<SqlReader & { close?(): void }>;
	/** Where core and content sit. Default: the stock layout. */
	layout?: WordPressLayout;
}

/**
 * Builds the files a WordPress worker loads, at the paths a release payload carries them: the
 * driver map, the code pack, and the database chunks, under `assets/wordpress/`. The site directory
 * `assets/wordpress-site/` gets the browser files, a `_headers`, and a copy of the pack, which the
 * object reads through its asset binding. Refuses a pack that still carries a live salt.
 *
 * Pack members keep their tree paths, and the browser files and headers are relative to the web root.
 */
export async function bakeWordPressRuntime(
	options: BakeWordPressRuntimeOptions
): Promise<BakedFile[]> {
	const database = options.site.find((file) => file.path === 'site.sqlite');
	if (!database) {
		throw new BuildsmithError('Unsatisfiable', 'the site bake has no site.sqlite', {
			stage: 'plan',
			remedy: 'pass what bakeWordPressSite returned'
		});
	}

	const driver = await bakeDriver(options.driver, { cms: 'wordpress' });
	const driverMap = JSON.parse(new TextDecoder().decode(driver[0]!.bytes)) as Record<
		string,
		string
	>;
	const driverPaths = new Set(Object.keys(driverMap));
	const layout = options.layout ?? STOCK_LAYOUT;
	const included = (path: string) => packsPath(stockPath(path, layout), driverPaths);

	const byPath = new Map(options.tree.tree.entries.map((entry) => [entry.path, entry] as const));
	const blanked: BakedFile[] = [];
	for (const entry of options.tree.tree.entries) {
		if (!isRegularFile(entry) || !included(entry.path)) continue;
		const bytes = await entryBytes(options.tree, byPath.get(entry.path)!);
		const clean = scrubWordPressSalts({ path: entry.path, bytes });
		if (clean.bytes !== bytes) blanked.push(clean);
		refuseSalt(entry.path, clean.bytes);
	}
	const shipped = await overlayFiles(options.tree, blanked);

	const packed = await perFilePack(shipped, 'pf/core', { include: included });

	const reader = await options.openDatabase(database.bytes);
	let chunks: BakedFile[];
	try {
		chunks = await bakeSql(reader, { rules: wordpressSqlRules() });
	} finally {
		reader.close?.();
	}

	const pack = scrubSecrets([
		...driver,
		...under('wordpress', packed),
		...under('wordpress/sql', chunks)
	]).files;
	const browser = await wordpressBrowserFiles(options.tree, layout);
	const headers = cacheHeaders(
		browser.map((file) => file.path),
		headerPrefixes(layout)
	);
	const site = [...browser, { path: '_headers', bytes: new TextEncoder().encode(headers) }];
	return [...under('assets', pack), ...under('assets/wordpress-site', [...site, ...pack])];
}

/** The directories whose browser files get a cache header, relative to the web root. */
function headerPrefixes(layout: WordPressLayout): string[] {
	if (!isProject(layout)) return [...CORE_PREFIXES, 'wp-content/themes/'];
	const under = (dir: string) => webPath(dir, layout) ?? dir;
	const core = under(layout.core);
	const content = under(layout.content);
	return [
		`${core}/wp-includes/`,
		`${core}/wp-admin/`,
		`${content}/themes/`,
		`${content}/plugins/`,
		`${content}/mu-plugins/`
	];
}

/**
 * Refuses a file that sets a secret to anything holding a string other than a placeholder or an
 * environment variable's name. Comments do not count: core's `wp_salt()` docblock quotes example
 * salts that are not secrets.
 */
function refuseSalt(path: string, bytes: Uint8Array): void {
	const source = new TextDecoder().decode(bytes);
	if (!NAMES_A_SECRET.test(source)) return;
	const code = tokenize(source)
		.filter((t) => t.t !== 'T_COMMENT' && t.t !== 'T_DOC_COMMENT')
		.map((t) => t.s)
		.join('');
	for (const match of code.matchAll(SALT_ASSIGN)) {
		const value = assigned(code, match.index + match[0].length)
			.replace(ENV_READ, '')
			.replace(PUTENV_NAME, '$1');
		const literal = [...value.matchAll(STRING_LITERAL)].find((s) => !PLACEHOLDERS.has(s[2]!));
		if (literal || value.includes('<<<')) {
			throw new BuildsmithError('PolicyDenied', `${path} still carries a WordPress secret`, {
				stage: 'transform',
				remedy: 'remove the file from the pack, or blank its assignment'
			});
		}
	}
}

/** The expression from `start` to the `,`, `)`, `]` or `;` that ends the assignment. */
function assigned(code: string, start: number): string {
	let depth = 0;
	let quote = '';
	for (let i = start; i < code.length; i++) {
		const c = code[i]!;
		if (quote) {
			if (c === '\\') i++;
			else if (c === quote) quote = '';
		} else if (c === "'" || c === '"') quote = c;
		else if (c === '(' || c === '[') depth++;
		else if ((c === ')' || c === ']') && depth-- === 0) return code.slice(start, i);
		else if ((c === ';' || c === ',') && depth === 0) return code.slice(start, i);
	}
	return code.slice(start);
}
