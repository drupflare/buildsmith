import {
	base64,
	type PackedParam,
	type SchemaObject,
	type SqlReader,
	type SqlRules,
	type SqlValue
} from '../../bake/sql';

/** `node_field_data` indexes no default workload reads, so the pack leaves them out. */
export const UNREAD_NODE_INDEXES: readonly string[] = [
	'node_field_data_node__vid',
	'node_field_data_node_field__uid__target_id',
	'node_field_data_node_field__created'
];

/** The side table the bake writes its container variants to; the chunks leave it out. */
export const PACKED_CONTAINER_TABLE = 'cfw_packed_container';

const SHIPPED_NEVER: readonly string[] = [
	'install_time',
	'system.cron_last',
	'system.cron_key',
	'system.private_key'
];

/** Core post-updates that change nothing on a new site, recorded as run. */
const NOOP_POST_UPDATES = ['system_post_update_mark_installation_finished'];

const SESSIONS_DDL =
	"CREATE TABLE sessions (uid INTEGER NOT NULL DEFAULT 0, sid VARCHAR(128) NOT NULL PRIMARY KEY, hostname VARCHAR(128) NOT NULL DEFAULT '', timestamp INTEGER NOT NULL DEFAULT 0, session BLOB)";

export interface DrupalSqlOptions {
	/** The driver digest the packed containers were baked with. */
	driverDigest: string;
	/** The text of the drupflare module's install file from the driver tree; '' when there is none. */
	installSource: string;
}

/**
 * The rules that turn a Drupal site database into a replayable pack: the bake's own history and
 * clock come out, the module's own updates count as applied, and the compiled container travels
 * beside the chunks as `container.json`.
 */
export function drupalSqlRules(options: DrupalSqlOptions): SqlRules {
	const latest = Math.max(
		0,
		...[...options.installSource.matchAll(/function drupflare_update_(\d+)\(/g)].map((m) =>
			Number(m[1])
		)
	);

	let collationsRewritten = 0;
	let sessionsSynthesised = false;
	return {
		// the pack ships no statistics; replaying them would change measured plans
		statistics: false,
		notes: () => ({ collationsRewritten, sessionsSynthesised }),
		schema(object) {
			if (object.tbl_name === PACKED_CONTAINER_TABLE) return null;
			if (object.type === 'index' && UNREAD_NODE_INDEXES.includes(object.name)) return null;
			if (object.sql.includes('NOCASE_UTF8')) collationsRewritten++;
			const sql = object.sql.replaceAll('NOCASE_UTF8', 'NOCASE');
			return object.type === 'table' && wantsWithoutRowid(object.name, sql)
				? `${sql} WITHOUT ROWID`
				: sql;
		},
		row(table, columns, values) {
			if (table === 'watchdog') return null;
			// the state cache holds a second copy of every state value, keys included
			if (table === 'cache_bootstrap' && values[columns.indexOf('cid')] === 'state')
				return null;
			if (table !== 'key_value') return values;
			const at = (name: string) => {
				const i = columns.indexOf(name);
				return i < 0 ? undefined : values[i];
			};
			const collection = at('collection');
			const name = at('name');
			// the cron key would be the same on every site and readable by anyone before its claim
			if (collection === 'state' && SHIPPED_NEVER.includes(name as string)) return null;
			const i = columns.indexOf('value');
			const value = at('value');
			if (i < 0 || typeof value !== 'string') return values;
			if (collection === 'system.schema' && name === 'drupflare') {
				// cast(substr(value, 3) as integer): a non-numeric tail reads as 0
				const held = Number.parseInt(value.slice(2), 10) || 0;
				if (!(held < latest)) return values;
				return withValue(values, i, `i:${latest};`);
			}
			if (collection === 'post_update' && name === 'existing_updates') {
				return withValue(values, i, withNoopPostUpdates(value));
			}
			return values;
		},
		missing(tables) {
			if (tables.includes('sessions')) return [];
			sessionsSynthesised = true;
			const objects: SchemaObject[] = [
				{ type: 'table', name: 'sessions', tbl_name: 'sessions', sql: SESSIONS_DDL },
				{
					type: 'index',
					name: 'sessions_timestamp',
					tbl_name: 'sessions',
					sql: 'CREATE INDEX sessions_timestamp ON sessions (timestamp)'
				},
				{
					type: 'index',
					name: 'sessions_uid',
					tbl_name: 'sessions',
					sql: 'CREATE INDEX sessions_uid ON sessions (uid)'
				}
			];
			return objects;
		},
		files(read) {
			return [{ path: 'container.json', bytes: containerJson(read, options.driverDigest) }];
		}
	};
}

/**
 * Whether a cache bin should be stored as its primary-key B-tree rather than a rowid table. A rowid
 * table charges a TEXT primary key twice, once for the row and once for its unique index.
 */
export function wantsWithoutRowid(name: string, ddl: string): boolean {
	if (!name.startsWith('cache_')) return false;
	// without rowid needs a primary key and forbids autoincrement
	if (!/PRIMARY\s+KEY/i.test(ddl) || /AUTOINCREMENT/i.test(ddl)) return false;
	// an integer primary key already is the rowid
	if (/\bINTEGER\s+PRIMARY\s+KEY\b/i.test(ddl)) return false;
	return !/\bWITHOUT\s+ROWID\b/i.test(ddl);
}

/**
 * The enabled-module set as one short value. FNV-1a over the text: it detects a changed module list
 * and does not authenticate one. The runtime computes the same value over the site's own config.
 */
export function extensionFingerprint(text: string): string {
	if (text === '') return '';
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return `${text.length}:${h.toString(16)}`;
}

/** Adds the core post-updates that a database older than them owes to `existing_updates`. */
function withNoopPostUpdates(held: string): string {
	let list = held;
	for (const name of NOOP_POST_UPDATES) {
		if (list.includes(`"${name}"`)) continue;
		const keys = [...list.matchAll(/i:(\d+);s:\d+:/g)].map((m) => Number(m[1]));
		list = list
			.replace(/^a:(\d+):\{/, (_, count) => `a:${Number(count) + 1}:{`)
			.replace(/\}$/, `i:${Math.max(-1, ...keys) + 1};s:${name.length}:"${name}";}`);
	}
	return list;
}

function withValue(values: PackedParam[], index: number, value: string): PackedParam[] {
	const next = values.slice();
	next[index] = value;
	return next;
}

/** The compiled container of the pack and of its claimed variants, keyed by module set. */
function containerJson(read: SqlReader, driverDigest: string): Uint8Array {
	const has = (type: string, name: string) =>
		read.query(`SELECT 1 AS x FROM sqlite_master WHERE type = '${type}' AND name = '${name}'`)
			.length > 0;
	const packRow = has('table', 'cache_container')
		? read.query(
				'SELECT cid, CAST(data AS BLOB) AS data, expire, created, serialized, tags, checksum FROM cache_container NOT INDEXED'
			)[0]
		: undefined;
	const extension = read.query(
		"SELECT CAST(data AS BLOB) AS data FROM config NOT INDEXED WHERE collection = '' AND name = 'core.extension'"
	)[0];
	const packModules = extensionFingerprint(
		extension?.data instanceof Uint8Array ? new TextDecoder().decode(extension.data) : ''
	);
	const variantRows = has('table', PACKED_CONTAINER_TABLE)
		? read.query(
				`SELECT modules, cid, CAST(data AS BLOB) AS data, expire, created, serialized, tags, checksum FROM ${PACKED_CONTAINER_TABLE} NOT INDEXED ORDER BY modules`
			)
		: [];
	const variants = [
		...(packRow ? [{ modules: packModules, rows: [containerRow(packRow)] }] : []),
		...variantRows.map((r) => ({ modules: String(r.modules), rows: [containerRow(r)] }))
	];
	const container = {
		// with no variant baked, no digest is trusted
		driver: variantRows.length > 0 ? driverDigest : '',
		variants
	};
	return new TextEncoder().encode(JSON.stringify(container));
}

function containerRow(r: Record<string, SqlValue>) {
	const data = r.data;
	if (!(data instanceof Uint8Array)) throw new TypeError('a container row has no bytes');
	return {
		cid: String(r.cid),
		data: base64(data),
		expire: Number(r.expire),
		created: Number(r.created),
		serialized: Number(r.serialized),
		tags: String(r.tags ?? ''),
		checksum: String(r.checksum)
	};
}
