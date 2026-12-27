import { entryBytes } from '../../bake/assets';
import { holdsText, requireOk, type MysqlDatabase } from '../../bake/mysql';
import type { BakedFile } from '../../bake/types';
import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Host, Runner, TreeEntry, TreeHandle, TreeManifest } from '../../core/types';
import { overlayOutputs, randomSecret, runPhp, storedTree, type PhpRun } from '../../php/job';
import { putBytes, readBytes } from '../../storage/cas';
import { installWordPress } from './install';
import { isProject, STOCK_LAYOUT, type WordPressLayout } from './layout';
import { WORDPRESS_SALT_NAMES } from './runtime';
import { UNUSABLE_PASSWORD, WORDPRESS_PREFIX } from './sql-rules';
import { installStatistics, modelStatistics, type StatsHost } from './statistics';

/** The origin every baked row names; provisioning replaces `siteurl` and `home` with the real one. */
export const PLACEHOLDER_ORIGIN = 'http://wordpress.invalid';

/** The one time every baked row and cron event carries: 2026-01-01 00:00:00 UTC, so two bakes agree. */
export const STAMP = { text: '2026-01-01 00:00:00', epoch: 1_767_225_600 } as const;

/** `admin_email_lifespan` is the install time plus six 30-day months. */
const ADMIN_EMAIL_LIFESPAN = 6 * 30 * 86_400;

export const BAKED_TITLE = 'WordPress Site';
export const BAKED_EMAIL = 'admin@wordpress.invalid';

/** The directory the installer writes the database into; the database file sits under it. */
function databaseDir(layout: WordPressLayout): string {
	return layout.content === '' ? 'database/' : `${layout.content}/database/`;
}

/**
 * Fails WordPress's loopback requests at once. `wp_install` asks its own site whether pretty
 * permalinks work, and a bake has no server to answer; the permalink job sets the structure after.
 */
function noLoopbackPath(layout: WordPressLayout): string {
	return `${layout.content === '' ? '' : `${layout.content}/`}mu-plugins/buildsmith-bake.php`;
}
const NO_LOOPBACK = `<?php
add_filter('pre_http_request', static fn() => new WP_Error('buildsmith_bake', 'no loopback during a bake'));
`;

export const PERMALINK_OPERATION = 'bake-wordpress-permalinks';
export const RULES_OPERATION = 'bake-wordpress-rules';
export const SCRUB_OPERATION = 'bake-wordpress-scrub';

/**
 * Loads core in a job, with the environment a project's config reads (`env` names, values under
 * `secrets`). `core` is the directory core sits in, empty for the stock layout.
 */
const LOAD_CORE = String.raw`foreach ($input['env'] ?? [] as $name) {
	$value = $input['secrets'][$name];
	putenv("$name=$value");
	$_ENV[$name] = $value;
	$_SERVER[$name] = $value;
}
require_once getcwd() . '/' . ($input['core'] === '' ? '' : $input['core'] . '/') . 'wp-load.php';
`;

/**
 * Sets the permalink structure in a process of its own. Core writes the option; the rules job then
 * runs in a fresh process, because a taxonomy registers its permastruct at init only when this
 * option is already set.
 */
const PERMALINK_SCRIPT = String.raw`<?php
$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
${LOAD_CORE}if (!is_blog_installed()) {
	fwrite(STDERR, "not installed\n");
	exit(3);
}
global $wp_rewrite;
$wp_rewrite->set_permalink_structure('/%year%/%monthnum%/%day%/%postname%/');
`;

/**
 * Flushes the rewrite rules and stamps every cron event to the bake's one time, so two bakes agree.
 * This is the last process to schedule events.
 */
const RULES_SCRIPT = String.raw`<?php
$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
${LOAD_CORE}if (!is_blog_installed()) {
	fwrite(STDERR, "not installed\n");
	exit(3);
}
flush_rewrite_rules(false);
$cron = get_option('cron');
if (is_array($cron)) {
	$events = [];
	foreach ($cron as $hooks) {
		if (is_array($hooks)) {
			foreach ($hooks as $hook => $entries) {
				$events[$hook] = $entries;
			}
		}
	}
	ksort($events);
	$stamped = [];
	foreach ($events as $hook => $entries) {
		$stamped[(int) $input['stampEpoch']][$hook] = $entries;
	}
	$stamped['version'] = $cron['version'] ?? 2;
	update_option('cron', $stamped);
}
`;

/**
 * Runs the scrub statements straight on the database file, through PDO, so no WordPress code
 * rewrites the rows it is cleaning.
 */
const SCRUB_SCRIPT = String.raw`<?php
$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['database'], $input['statements'])) {
	fwrite(STDERR, "the job input is not a scrub request\n");
	exit(2);
}
$db = new PDO('sqlite:' . getcwd() . '/' . $input['database']);
$db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
foreach ($input['statements'] as $sql) {
	$db->exec($sql);
}
$db = null;
`;

/** The statements that make a baked database independent of the minute it was baked in and of its password. */
export function scrubStatements(prefix = WORDPRESS_PREFIX): string[] {
	const t = (name: string) => `${prefix}${name}`;
	const at = `'${STAMP.text}'`;
	return [
		`UPDATE ${t('posts')} SET post_date = ${at}, post_date_gmt = ${at}, post_modified = ${at}, post_modified_gmt = ${at}`,
		`UPDATE ${t('comments')} SET comment_date = ${at}, comment_date_gmt = ${at}`,
		`UPDATE ${t('users')} SET user_registered = ${at}, user_pass = '${UNUSABLE_PASSWORD}', user_activation_key = ''`,
		`UPDATE ${t('options')} SET option_value = '${STAMP.epoch + ADMIN_EMAIL_LIFESPAN}' WHERE option_name = 'admin_email_lifespan'`,
		`DELETE FROM ${t('options')} WHERE SUBSTR(option_name, 1, 11) = '_transient_' OR SUBSTR(option_name, 1, 16) = '_site_transient_'`
	];
}

export interface BakeWordPressSiteOptions {
	/** The prepared tree: core, packages, the drop-in and `wp-config.php`. */
	tree: TreeHandle;
	/** The origin the tree was prepared for. Default: the placeholder. */
	origin?: string;
	/** Plugin main files to activate, in order. */
	activate?: readonly string[];
	/** Theme slug to switch to after the plugins. */
	theme?: string;
	runner: Runner;
	host: Pick<Host, 'blobs' | 'trees'>;
	meter: BudgetMeter;
	limits?: PhpRun['limits'];
	/** Most runner calls per job before giving up. Default 100000. */
	maxCalls?: number;
	signal?: AbortSignal;
	/** Where core and content sit. Default: the stock layout. */
	layout?: WordPressLayout;
	/**
	 * The environment every job sets before core loads, for a project whose config reads it. Its
	 * salts are the ones the database must not hold. A secret: it is never in the tree or the output.
	 */
	env?: Readonly<Record<string, string>>;
	/**
	 * Installs through the consumer's MySQL database instead of the SQLite drop-in. `files` replace
	 * the drop-in at `<content>/db.php` and place the bridge beside it. The runner must reach
	 * `database` through `mysqlSetup` on the same interpreter.
	 */
	mysql?: { database: MysqlDatabase; files: readonly BakedFile[]; statistics: StatsHost };
}

/**
 * Installs WordPress into a prepared tree and returns its database as `site.sqlite`, scrubbed and
 * with no secret in it. Core's installer, the permalink structure, the rewrite rules and the cron
 * stamp each run as a PHP job. The scrub runs last: as a PDO job over the SQLite file, or, with
 * `mysql`, as statements on the consumer's database.
 *
 * Throws `PolicyDenied` when the database holds the admin password or one of the salts the tree
 * was prepared with. The message names the kind of secret, never the value.
 */
export async function bakeWordPressSite(options: BakeWordPressSiteOptions): Promise<BakedFile[]> {
	const { host, runner, meter, limits, maxCalls, signal } = options;
	const run: PhpRun = { runner, host, meter, limits, maxCalls, signal };
	const layout = options.layout ?? STOCK_LAYOUT;
	const dir = databaseDir(layout);
	const env = options.env ?? {};
	const envNames = Object.keys(env);
	const salts = isProject(layout) ? envSalts(env) : await preparedSalts(options.tree, host);
	const adminPassword = randomSecret(24);
	const tree = options.mysql
		? await withFiles(host, options.tree, [
				...bridgeFiles(options.mysql.files, layout),
				{
					path: noLoopbackPath(layout),
					bytes: new TextEncoder().encode(NO_LOOPBACK)
				}
			])
		: options.tree;

	const installed = await installWordPress({
		tree,
		activate: [...(options.activate ?? [])],
		theme: options.theme,
		site: {
			name: BAKED_TITLE,
			origin: options.origin ?? PLACEHOLDER_ORIGIN,
			adminName: 'admin',
			adminMail: BAKED_EMAIL,
			adminPassword
		},
		layout,
		env,
		runner,
		host,
		meter,
		limits,
		maxCalls,
		signal
	});

	const loadInput = { core: layout.core, env: envNames, secrets: env };
	const permalinks = await step(run, installed.tree, {
		operation: PERMALINK_OPERATION,
		script: PERMALINK_SCRIPT,
		input: loadInput,
		secrets: envNames,
		outputs: [dir],
		label: 'the WordPress permalink structure'
	});
	const rules = await step(run, permalinks, {
		operation: RULES_OPERATION,
		script: RULES_SCRIPT,
		input: { ...loadInput, stampEpoch: STAMP.epoch },
		secrets: envNames,
		outputs: [dir],
		label: 'the WordPress rewrite rules'
	});

	let bytes: Uint8Array;
	if (options.mysql) {
		const { database } = options.mysql;
		for (const sql of scrubStatements())
			requireOk(database.run({ sql }), 'the WordPress scrub');
		bytes = withStatistics(database.export(), options.mysql.statistics);
	} else {
		const database = await databasePath(host, rules, dir);
		const scrubbed = await step(run, rules, {
			operation: SCRUB_OPERATION,
			script: SCRUB_SCRIPT,
			input: { database, statements: scrubStatements() },
			outputs: [dir],
			label: 'the WordPress scrub'
		});
		bytes = await databaseBytes(host, scrubbed, database);
	}
	const secrets = [{ kind: 'admin password', value: adminPassword }, ...salts];
	for (const secret of secrets) {
		if (holdsText(bytes, secret.value)) {
			throw new BuildsmithError(
				'PolicyDenied',
				`the baked database carries a ${secret.kind}`,
				{
					stage: 'transform',
					remedy: 'scrub the row that holds it before the bake ships'
				}
			);
		}
	}
	return [{ path: 'site.sqlite', bytes }];
}

/** Refuses bridge files without the drop-in, since WordPress loads its driver from `db.php` alone. */
function bridgeFiles(files: readonly BakedFile[], layout: WordPressLayout): BakedFile[] {
	const dropIn = `${layout.content === '' ? '' : `${layout.content}/`}db.php`;
	if (!files.some((file) => file.path === dropIn)) {
		throw new BuildsmithError('Unsatisfiable', `the bridge files carry no ${dropIn}`, {
			stage: 'plan',
			remedy: 'pass the drop-in from drupflare src/Wp with the bridge beside it'
		});
	}
	return [...files];
}

/** The tree with `files` written over it, each replacing the entry at its path. */
async function withFiles(
	host: Pick<Host, 'blobs' | 'trees'>,
	tree: TreeHandle,
	files: readonly BakedFile[]
): Promise<TreeHandle> {
	const replaced = new Set(files.map((file) => file.path));
	const entries: TreeEntry[] = (await storedTree(host, tree)).entries.filter(
		(entry) => !replaced.has(entry.path)
	);
	for (const file of files) {
		entries.push({
			path: file.path,
			mode: '100644',
			size: file.bytes.byteLength,
			digest: await putBytes(host.blobs, file.bytes)
		});
	}
	return { digest: (await host.trees.put(entries)).digest };
}

/** Runs one PHP job and returns the tree with its outputs written over the input tree. */
async function step(
	run: PhpRun,
	tree: TreeHandle,
	job: {
		operation: string;
		script: string;
		input?: unknown;
		secrets?: readonly string[];
		outputs: readonly string[];
		label: string;
	}
): Promise<TreeHandle> {
	const outcome = await runPhp(run, {
		...job,
		tree,
		remedy: 'read the stderr tail and the WordPress error it names'
	});
	const next = await overlayOutputs(
		run.host,
		await storedTree(run.host, tree),
		outcome.result.outputs
	);
	return { digest: next.digest };
}

/** The one `.sqlite` file under the database directory of a tree. */
async function databasePath(
	host: Pick<Host, 'trees'>,
	tree: TreeHandle,
	dir: string
): Promise<string> {
	const found = (await storedTree(host, tree)).entries
		.map((entry) => entry.path)
		.filter((path) => path.startsWith(dir) && path.endsWith('.sqlite'));
	if (found.length !== 1) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`expected one database under ${dir}, found ${found.length}`,
			{ stage: 'execute', remedy: 'check the install wrote its database' }
		);
	}
	return found[0]!;
}

async function databaseBytes(
	host: Pick<Host, 'blobs' | 'trees'>,
	tree: TreeHandle,
	path: string
): Promise<Uint8Array> {
	const manifest = await storedTree(host, tree);
	const entry = manifest.entries.find((e) => e.path === path);
	const bytes = entry?.digest === undefined ? null : await readBytes(host.blobs, entry.digest);
	if (bytes === null) {
		throw new BuildsmithError('IntegrityMismatch', `${path} is not in the store`, {
			stage: 'execute'
		});
	}
	return bytes;
}

/** The salts `wp-config.php` was prepared with, which the baked database must not hold. */
async function preparedSalts(
	tree: TreeHandle,
	host: Pick<Host, 'blobs' | 'trees'>
): Promise<{ kind: string; value: string }[]> {
	const manifest: TreeManifest = await storedTree(host, tree);
	const entry = manifest.entries.find((e) => e.path === 'wp-config.php');
	if (!entry) {
		throw new BuildsmithError('IntegrityMismatch', 'the prepared tree has no wp-config.php', {
			stage: 'plan'
		});
	}
	const text = new TextDecoder().decode(
		await entryBytes({ tree: manifest, blobs: host.blobs }, entry)
	);
	const salts: { kind: string; value: string }[] = [];
	for (const match of text.matchAll(/define\( '(\w+)', '([^']+)' \);/g)) {
		if ((WORDPRESS_SALT_NAMES as readonly string[]).includes(match[1]!)) {
			salts.push({ kind: 'salt', value: match[2]! });
		}
	}
	if (salts.length !== WORDPRESS_SALT_NAMES.length) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`wp-config.php carries ${salts.length} of ${WORDPRESS_SALT_NAMES.length} salts`,
			{ stage: 'plan' }
		);
	}
	return salts;
}

/**
 * The salts a project's environment carries. A project's config reads them from the environment, so
 * the tree holds none; the database must not hold these.
 */
function envSalts(env: Readonly<Record<string, string>>): { kind: string; value: string }[] {
	const salts = WORDPRESS_SALT_NAMES.flatMap((name) =>
		env[name] === undefined ? [] : [{ kind: 'salt', value: env[name] }]
	);
	if (salts.length !== WORDPRESS_SALT_NAMES.length) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`the project environment carries ${salts.length} of ${WORDPRESS_SALT_NAMES.length} salts`,
			{ stage: 'plan', remedy: 'pass the eight salts in env, as projectEnvironment does' }
		);
	}
	return salts;
}

/** The export with the planner's statistics installed, as the worker's bake does before it packs. */
function withStatistics(bytes: Uint8Array, host: StatsHost): Uint8Array {
	const file = host.open(bytes);
	installStatistics(
		file,
		modelStatistics(file, () => host.openModel())
	);
	return file.bytes();
}
