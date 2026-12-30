import { holdsText, requireOk, type MysqlDatabase, type MysqlReply } from '../../bake/mysql';
import { overlayFiles } from '../../bake/overlay';
import { UNUSABLE_PASSWORD } from '../../bake/sql';
import type { BakedFile } from '../../bake/types';
import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Host, Runner, TreeHandle } from '../../core/types';
import { storedTree } from '../../php/job';
import { Vfs } from '../../storage/vfs';
import type { ExtensionPackage } from './extension';
import { installJoomla, type JoomlaDatabase, type JoomlaSite } from './install';

/** The installer SQL files a bake edits, relative to the Joomla root. */
export const INSTALLER_SQL = {
	base: 'installation/sql/mysql/base.sql',
	supports: 'installation/sql/mysql/supports.sql',
	extensions: 'installation/sql/mysql/extensions.sql'
} as const;

export type InstallerFile = keyof typeof INSTALLER_SQL;

/** One edit to one installer file. `count` is how many places it must change. */
export interface InstallerRewrite {
	id: string;
	file: InstallerFile;
	find: RegExp;
	replace: string | ((match: string, ...groups: string[]) => string);
	count: number;
	/** release lines (`MAJOR.MINOR`) whose installer carries no match, so the rewrite is skipped */
	absent?: readonly string[];
}

/** The time every seeded scheduler row is computed from: 2026-01-01 00:00:00 UTC. */
export const BAKE_STAMP = '2026-01-01 00:00:00';

const addDays = (days: number, hours: number): string => {
	const start = Date.parse(`${BAKE_STAMP.replace(' ', 'T')}Z`);
	const t = start + days * 86_400_000 + hours * 3_600_000;
	return new Date(t).toISOString().slice(0, 19).replace('T', ' ');
};

/**
 * The constructs the translator refuses in Joomla 6.2's installer SQL. A release that moves one of
 * them fails {@link rewriteInstaller} instead of changing the schema silently.
 */
export const INSTALLER_REWRITES: readonly InstallerRewrite[] = [
	{
		id: 'menu-unique-prefix',
		file: 'base',
		find: /(UNIQUE KEY `idx_client_id_parent_id_alias_language` \(`client_id`,`parent_id`,`alias`)\(100\)/g,
		replace: '$1',
		count: 1
	},
	{
		id: 'tag-date-on-update',
		file: 'supports',
		find: / ON UPDATE CURRENT_TIMESTAMP( COMMENT 'Date of most recent save for this tag-item')/g,
		replace: '$1',
		count: 1
	},
	{
		id: 'webauthn-primary-prefix',
		file: 'supports',
		find: /PRIMARY KEY \(`id`\(100\)\)/g,
		replace: 'PRIMARY KEY (`id`)',
		count: 1
	},
	{
		id: 'scheduler-default-false',
		file: 'extensions',
		find: /(`state` tinyint NOT NULL DEFAULT )FALSE/g,
		replace: '$10',
		count: 1
	},
	{
		id: 'scheduler-seed-times',
		file: 'extensions',
		find: /DATE_FORMAT\(NOW\(\) \+ INTERVAL (\d+) (DAY|HOUR), '%Y-%m-%d %H:00:00'\)|DATE_FORMAT\(NOW\(\), '%e'\)|TIME_FORMAT\(NOW\(\), '%H:00'\)/g,
		replace: (match, n, unit) => {
			if (match.startsWith('TIME_FORMAT')) return `'00:00'`;
			if (match.includes("'%e'")) return `'1'`;
			const when = unit === 'DAY' ? addDays(Number(n), 0) : addDays(0, Number(n));
			return `'${when.slice(0, 13)}:00:00'`;
		},
		count: 7,
		absent: ['4.4']
	}
];

/**
 * The text of one installer file after its rewrites. Throws when a rewrite changes a different
 * number of places than it names.
 *
 * @throws {BuildsmithError} `UnsupportedFeature` when a rewrite's count moved.
 */
export function rewriteInstaller(
	file: InstallerFile,
	text: string,
	rewrites: readonly InstallerRewrite[] = INSTALLER_REWRITES,
	release?: string
): string {
	let out = text;
	for (const r of rewrites.filter(
		(x) => x.file === file && !(release !== undefined && x.absent?.includes(release))
	)) {
		let seen = 0;
		out = out.replace(r.find, (...args: string[]) => {
			seen++;
			return typeof r.replace === 'function'
				? r.replace(args[0] as string, ...args.slice(1, -2))
				: (args[0] as string).replace(new RegExp(r.find.source), r.replace);
		});
		if (seen !== r.count) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${r.id} changed ${seen} places in ${INSTALLER_SQL[file]}, expected ${r.count}`,
				{
					stage: 'plan',
					remedy: 'the installer SQL moved; update the rewrite for this Joomla release'
				}
			);
		}
	}
	return out;
}

/** The administrator id every baked row names; the installer draws a random one. */
export const ADMIN_ID = 42;

/** Column types whose values the bake moves to the stamp when they fall in the install window. */
const TIME_TYPE = /CHAR|TEXT|DATE|TIME|CLOB/i;

/** Columns that name a user; the administrator's id is renumbered in each one. */
const USER_COLUMN =
	/(^|_)(user_?id|created_by|created_user_id|modified_by|modified_user_id|checked_out|author)$/;

interface Column {
	name: string;
	type: string;
}

/** What {@link scrubJoomla} changed, for the report. */
export interface JoomlaScrub {
	adminId: number;
	stamped: Record<string, number>;
	renumbered: Record<string, number>;
	sessions: number;
}

const stampText = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

function rowsOf(database: MysqlDatabase, sql: string, what: string): unknown[][] {
	const reply: MysqlReply = requireOk(database.run({ sql }), what);
	if (!reply.ok || reply.kind !== 'rows') {
		throw new BuildsmithError('IntegrityMismatch', `${what} returned no rows`, {
			stage: 'execute'
		});
	}
	return reply.rows;
}

function affectedOf(database: MysqlDatabase, sql: string, params: unknown[], what: string): number {
	const reply: MysqlReply = requireOk(database.run({ sql, params }), what);
	if (!reply.ok || reply.kind !== 'write') {
		throw new BuildsmithError('IntegrityMismatch', `${what} changed no rows count`, {
			stage: 'execute'
		});
	}
	return reply.affected;
}

/** The columns of a table, from `SHOW COLUMNS`, by name and declared type. */
function columnsOf(database: MysqlDatabase, table: string): Column[] {
	const rows = rowsOf(database, `SHOW COLUMNS FROM \`${table}\``, 'the column listing');
	return rows.map((row) => ({ name: String(row[0]), type: String(row[1]) }));
}

/**
 * Makes a baked Joomla database independent of the minute it was baked in, of its password and of
 * the random administrator id. The datetime columns are found by value rather than by a list, so a
 * column a new release adds is covered too.
 */
export function scrubJoomla(
	database: MysqlDatabase,
	window: { from: number; to: number },
	prefix = 'jos_'
): JoomlaScrub {
	const users = `${prefix}users`;
	const tables = rowsOf(database, 'SHOW TABLES', 'the table listing')
		.map((row) => String(row[0]))
		.filter((name) => name.startsWith(prefix));
	const columns = new Map(tables.map((table) => [table, columnsOf(database, table)]));
	const first = rowsOf(
		database,
		`SELECT \`id\` FROM \`${users}\` ORDER BY \`id\` LIMIT 1`,
		'the administrator lookup'
	)[0]?.[0];
	const adminId = Number(first);
	if (!Number.isInteger(adminId)) {
		throw new BuildsmithError('IntegrityMismatch', 'the baked site has no administrator', {
			stage: 'execute'
		});
	}
	const from = stampText(window.from);
	const to = stampText(window.to);
	const stamped: Record<string, number> = {};
	for (const table of tables) {
		for (const c of columns.get(table)!) {
			if (!TIME_TYPE.test(c.type)) continue;
			const changes = affectedOf(
				database,
				`UPDATE \`${table}\` SET \`${c.name}\` = ? WHERE LENGTH(\`${c.name}\`) = 19 AND \`${c.name}\` BETWEEN ? AND ?`,
				[BAKE_STAMP, from, to],
				'the datetime stamp'
			);
			if (changes > 0) stamped[`${table}.${c.name}`] = changes;
		}
	}
	affectedOf(
		database,
		`UPDATE \`${users}\` SET \`password\` = ?, \`activation\` = ''`,
		[UNUSABLE_PASSWORD],
		'the password reset'
	);
	const renumbered: Record<string, number> = {};
	for (const table of tables) {
		for (const c of columns.get(table)!) {
			const onUsers = table === users && c.name === 'id';
			const named = table !== users && c.name !== 'id' && USER_COLUMN.test(c.name);
			if (!onUsers && !named) continue;
			if (!/INT/i.test(c.type)) continue;
			const changes = affectedOf(
				database,
				`UPDATE \`${table}\` SET \`${c.name}\` = ? WHERE \`${c.name}\` = ?`,
				[ADMIN_ID, adminId],
				'the administrator renumbering'
			);
			if (changes > 0) renumbered[`${table}.${c.name}`] = changes;
		}
	}
	const sessions = affectedOf(
		database,
		`DELETE FROM \`${prefix}session\``,
		[],
		'the session clear'
	);
	return { adminId, stamped, renumbered, sessions };
}

export interface BakeJoomlaSiteOptions {
	/** The Joomla distribution tree. */
	tree: TreeHandle;
	host: Pick<Host, 'blobs' | 'trees'>;
	runner: Runner;
	meter: BudgetMeter;
	site: JoomlaSite;
	/** The database the installer's driver reaches through `mysqlSetup` on the same interpreter. */
	database: MysqlDatabase;
	/** Where the installer is told to connect. The bridge answers for whatever host it names. */
	connection: JoomlaDatabase;
	/**
	 * Packages to install on the site, in order. The tree must hold anachron at
	 * `vendor/drupflare/anachron`.
	 */
	extensions?: readonly ExtensionPackage[];
	/** Receives the installed tree, with the files the packages wrote, to pack and serve. */
	onInstalled?: (tree: TreeHandle) => unknown;
	limits?: { memoryBytes?: number; cpuMs?: number; deadlineMs?: number };
	maxCalls?: number;
	signal?: AbortSignal;
}

/**
 * Installs Joomla through the consumer's database, scrubs the result and returns its database as
 * `site.sqlite`. The installer SQL is rewritten for the translator first. The install job refuses
 * to finish when a table holds the site secret; the leak scan here refuses a database that holds
 * the administrator password.
 *
 * @throws {BuildsmithError} `PolicyDenied` when the database holds the administrator password, and
 * `Unsatisfiable` when a package does not install, so a site never ships without it.
 */
export async function bakeJoomlaSite(options: BakeJoomlaSiteOptions): Promise<BakedFile[]> {
	const { host, database } = options;
	const started = Date.now();
	const installed = await installJoomla({
		tree: await withInstallerRewrites(options.tree, host),
		host,
		runner: options.runner,
		meter: options.meter,
		site: options.site,
		database: options.connection,
		extensions: options.extensions,
		limits: options.limits,
		maxCalls: options.maxCalls,
		signal: options.signal
	});
	const failed = installed.report.extensions?.filter((e) => !e.installed) ?? [];
	if (failed.length > 0) {
		throw new BuildsmithError(
			'Unsatisfiable',
			failed.map((e) => `${e.path} did not install: ${e.messages.join('; ')}`).join('\n'),
			{ stage: 'execute', remedy: 'fix or drop the package the message names' }
		);
	}
	await options.onInstalled?.(installed.tree);
	scrubJoomla(database, { from: started - 3_600_000, to: Date.now() + 3_600_000 });
	const bytes = database.export();
	if (holdsText(bytes, installed.adminPassword)) {
		throw new BuildsmithError(
			'PolicyDenied',
			'the baked database carries the administrator password',
			{
				stage: 'transform',
				remedy: 'scrub the row that holds it before the bake ships'
			}
		);
	}
	return [{ path: 'site.sqlite', bytes }];
}

export async function withInstallerRewrites(
	tree: TreeHandle,
	host: Pick<Host, 'blobs' | 'trees'>
): Promise<TreeHandle> {
	const manifest = await storedTree(host, tree);
	const vfs = new Vfs(manifest, host.blobs);
	const files: BakedFile[] = [];
	const version = await vfs.read('libraries/src/Version.php');
	const found = /MAJOR_VERSION = (\d+);[\s\S]*?MINOR_VERSION = (\d+);/.exec(
		new TextDecoder().decode(version ?? new Uint8Array())
	);
	const release = found ? `${found[1]}.${found[2]}` : undefined;
	for (const [file, path] of Object.entries(INSTALLER_SQL) as [InstallerFile, string][]) {
		const bytes = await vfs.read(path);
		if (bytes === null) {
			throw new BuildsmithError('Unsatisfiable', `the tree has no ${path}`, {
				stage: 'plan',
				remedy: 'use the full Joomla package, which carries its installer SQL'
			});
		}
		const text = rewriteInstaller(
			file,
			new TextDecoder().decode(bytes),
			INSTALLER_REWRITES,
			release
		);
		files.push({ path, bytes: new TextEncoder().encode(text) });
	}
	const rewritten = await overlayFiles({ tree: manifest, blobs: host.blobs }, files);
	return { digest: (await host.trees.put(rewritten.tree.entries)).digest };
}
