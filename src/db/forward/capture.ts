import { BuildsmithError } from '../../core/errors';
import type { DoSqlStorage } from '../../hosts/cloudflare/do';

/** A column value as Durable Object SQLite hands it over; it crosses RPC as it is. */
export type ForwardValue = string | number | ArrayBuffer | null;
export type ForwardRow = Record<string, ForwardValue>;

/** What a CMS knows about its own tables. With no rules every table is carried and compared. */
export interface ForwardRules {
	/** tables whose rows are never sent; the primary keeps its own */
	skip?(table: string): boolean;
	/** caches: rows are never sent, and the primary's are emptied */
	derived?(table: string): boolean;
	/**
	 * tables a packed store keeps on the platform engine; their shadow tables are named to stay
	 * beside them, since a trigger cannot write across engines
	 */
	native?(table: string): boolean;
	/** rows of carried tables that the primary writes again itself, so they are never sent */
	rebuilt?(table: string, row: ForwardRow): boolean;
	/** skipped tables the primary has to rebuild after an apply */
	rebuild?: readonly string[];
	/** counter tables by name, with the column holding the highest id handed out */
	counters?: Readonly<Record<string, string>>;
	/** one row from two changes of `base`, or null to refuse */
	merge?(
		table: string,
		base: ForwardRow | null,
		current: ForwardRow,
		lane: ForwardRow
	): ForwardRow | null;
}

export interface CaptureOptions {
	/** 1 and up, unique among the lanes that are applied to one primary */
	lane: number;
	/** ids each lane may mint per counter; default 1000000 */
	span?: number;
	rules?: ForwardRules;
}

/** One row as the lane found it and as it left it; null means there is no such row. */
export interface RowWrite {
	before: ForwardRow | null;
	after: ForwardRow | null;
}

export interface TableWrites {
	table: string;
	/** the table's definition on the lane, which the primary's has to equal */
	sql: string;
	/** primary key columns; empty for a table the lane created */
	key: string[];
	rows: RowWrite[];
}

/** Everything one lane committed, as the net change to its copy of the database. */
export interface LaneWrites {
	createTables: { name: string; sql: string }[];
	addColumns: { table: string; from: string; columns: string[]; to: string }[];
	dropIndexes: { name: string; sql: string }[];
	createIndexes: { name: string; table: string; sql: string }[];
	tables: TableWrites[];
	counters: { table: string; column: string; value: number }[];
	/** `sqlite_sequence` marks, so the primary never hands out an id a lane already used */
	sequences: { table: string; seq: number }[];
}

interface SchemaObject {
	type: string;
	name: string;
	tbl_name: string;
	sql: string;
}

interface Tracked {
	/** number in the names of the shadow tables and triggers */
	n: number;
	prefix: string;
	key: string[];
	triggers: number;
}

const INTERNAL = /^(sqlite_|_cf_|__miniflare|__bsf_|cfw_bsf_|buildsmith_)/i;
const PREFIX = '__bsf_';
// durabledb keeps cfw_ names on the platform engine
const NATIVE = 'cfw_bsf_';

export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** `"a" IS ? COLLATE BINARY AND ...`, the exact-key lookup both sides use */
export const keyMatch = (key: readonly string[]) =>
	key.map((column) => `${quote(column)} IS ? COLLATE BINARY`).join(' AND ');

const refuse = (table: string, why: string) =>
	new BuildsmithError('UnsupportedFeature', `cannot forward the writes to ${table}: ${why}`, {
		stage: 'execute',
		remedy: 'run this batch on the primary',
		detail: { table }
	});

const rowsOf = (sql: DoSqlStorage, query: string, ...bindings: ForwardValue[]) =>
	sql.exec(query, ...bindings).toArray();

const objects = (sql: DoSqlStorage) =>
	(
		rowsOf(
			sql,
			'SELECT type, name, tbl_name, sql FROM sqlite_master'
		) as unknown as SchemaObject[]
	).filter((object) => !INTERNAL.test(object.name) && !INTERNAL.test(object.tbl_name));

const columnsOf = (sql: DoSqlStorage, table: string) =>
	rowsOf(sql, `PRAGMA table_info(${quote(table)})`) as { name: string; pk: number }[];

export function readValue(table: string, value: unknown): ForwardValue {
	if (value === null || typeof value === 'string' || value instanceof ArrayBuffer) return value;
	if (value instanceof Uint8Array) return new Uint8Array(value).buffer as ArrayBuffer;
	// a wide integer has already lost digits by the time the cursor hands it over
	if (typeof value === 'number' && (!Number.isInteger(value) || Number.isSafeInteger(value))) {
		return value;
	}
	throw refuse(table, `a value of ${String(value)} cannot be read back exactly`);
}

export const readRow = (table: string, row: Record<string, unknown>): ForwardRow =>
	Object.fromEntries(Object.entries(row).map(([name, value]) => [name, readValue(table, value)]));

export function sameValue(a: ForwardValue | undefined, b: ForwardValue | undefined): boolean {
	if (a instanceof ArrayBuffer && b instanceof ArrayBuffer) {
		const [x, y] = [new Uint8Array(a), new Uint8Array(b)];
		return x.length === y.length && x.every((byte, i) => byte === y[i]);
	}
	return a === b;
}

export const sameRow = (a: ForwardRow | null, b: ForwardRow | null) =>
	a === null || b === null
		? a === b
		: Object.keys(a).length === Object.keys(b).length &&
			Object.keys(a).every((column) => sameValue(a[column], b[column]));

const maxOf = (sql: DoSqlStorage, table: string, column: string) =>
	(rowsOf(sql, `SELECT MAX(${column}) AS v FROM ${quote(table)}`)[0]?.v as number | null) ?? 0;

const sequenceOf = (sql: DoSqlStorage, table: string) =>
	rowsOf(sql, 'SELECT seq FROM sqlite_sequence WHERE name = ?', table)[0]?.seq as
		number | undefined;

export function raiseSequence(sql: DoSqlStorage, table: string, seq: number): void {
	const current = sequenceOf(sql, table);
	if (current === undefined) {
		sql.exec('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', table, seq);
	} else if (current < seq) {
		sql.exec('UPDATE sqlite_sequence SET seq = ? WHERE name = ?', seq, table);
	}
}

/** Triggers that keep each row's first image; SQLite rolls them back with the write. */
function track(sql: DoSqlStorage, table: string, n: number, prefix: string): Tracked {
	const info = columnsOf(sql, table);
	const key = info
		.filter((column) => column.pk > 0)
		.sort((a, b) => a.pk - b.pk)
		.map((column) => column.name);
	const trigger = (suffix: string, when: string, body: string) =>
		sql.exec(
			`CREATE TRIGGER ${prefix}${n}_${suffix} ${when} ON ${quote(table)} BEGIN ${body} END`
		);
	if (key.length === 0) {
		sql.exec(`CREATE TABLE IF NOT EXISTS ${prefix}dirty (t TEXT)`);
		const mark = `INSERT INTO ${prefix}dirty (t) SELECT '${table.replaceAll("'", "''")}' WHERE NOT EXISTS (SELECT 1 FROM ${prefix}dirty WHERE t = '${table.replaceAll("'", "''")}');`;
		for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
			trigger(op.toLowerCase(), `AFTER ${op}`, mark);
		}
		return { n, prefix, key, triggers: 3 };
	}

	const before = `${prefix}b${n}`;
	const absent = `${prefix}k${n}`;
	const columns = info.map((column) => quote(column.name));
	const keys = key.map(quote);
	sql.exec(`CREATE TABLE ${before} AS SELECT * FROM ${quote(table)} WHERE 0`);
	sql.exec(`CREATE TABLE ${absent} AS SELECT ${keys.join(', ')} FROM ${quote(table)} WHERE 0`);
	sql.exec(`CREATE INDEX ${before}_key ON ${before} (${keys.join(', ')})`);
	sql.exec(`CREATE INDEX ${absent}_key ON ${absent} (${keys.join(', ')})`);

	const exact = (a: string, b: string) =>
		keys.map((column) => `${a}.${column} IS ${b}.${column} COLLATE BINARY`).join(' AND ');
	const unseen = (row: string) =>
		`NOT EXISTS (SELECT 1 FROM ${before} AS s WHERE ${exact('s', row)}) AND NOT EXISTS (SELECT 1 FROM ${absent} AS m WHERE ${exact('m', row)})`;
	const keep = (where: string) =>
		`INSERT INTO ${before} (${columns.join(', ')}) SELECT ${columns.map((column) => `r.${column}`).join(', ')} FROM ${quote(table)} AS r WHERE (${where}) AND ${unseen('r')};`;
	const mark = `INSERT INTO ${absent} (${keys.join(', ')}) SELECT ${keys.map((column) => `NEW.${column}`).join(', ')} WHERE ${unseen('NEW')};`;

	// the rows a REPLACE could delete without firing a delete trigger
	const unique = [key];
	for (const index of rowsOf(sql, `PRAGMA index_list(${quote(table)})`)) {
		if (!index.unique) continue;
		const names = rowsOf(sql, `PRAGMA index_info(${quote(index.name as string)})`).map(
			(part) => part.name as string | null
		);
		const definition = rowsOf(
			sql,
			'SELECT sql FROM sqlite_master WHERE name = ?',
			index.name as string
		)[0]?.sql as string | null | undefined;
		if (names.includes(null) || /\bCOLLATE\b/i.test(definition ?? '')) {
			throw refuse(table, `the unique index ${index.name} is not on plain columns`);
		}
		unique.push(names as string[]);
	}
	const clashes = unique
		.map((names) => names.map((name) => `r.${quote(name)} = NEW.${quote(name)}`).join(' AND '))
		.map((match) => `(${match})`)
		.join(' OR ');

	trigger('bi', 'BEFORE INSERT', keep(clashes));
	trigger('ai', 'AFTER INSERT', mark);
	trigger('bu', 'BEFORE UPDATE', keep(exact('r', 'OLD')) + keep(clashes));
	trigger('au', 'AFTER UPDATE', mark);
	trigger('bd', 'BEFORE DELETE', keep(exact('r', 'OLD')));
	return { n, prefix, key, triggers: 5 };
}

/**
 * Prepares a lane's copy of the database: moves its id counters into the lane's own range and
 * starts recording. Call it on the database the PHP bridge writes to, before the batch runs. The
 * ranges are only disjoint between lanes when each capture starts on a new copy of the primary.
 *
 * @example
 * ```ts
 * declare const ctx: { storage: { sql: import('../../hosts/cloudflare/do').DoSqlStorage } };
 * startCapture(ctx.storage.sql, { lane: 1 });
 * // run the install on this lane, then
 * const writes = collectWrites(ctx.storage.sql);
 * ```
 */
export function startCapture(sql: DoSqlStorage, options: CaptureOptions): void {
	const { lane, span = 1_000_000, rules = {} } = options;
	if (!Number.isInteger(lane) || lane < 1 || !Number.isInteger(span) || span < 1) {
		throw new RangeError(`lane ${lane} and span ${span} must be positive integers`);
	}
	for (const { type, name } of rowsOf(sql, 'SELECT type, name FROM sqlite_master') as {
		type: string;
		name: string;
	}[]) {
		const ours = name.startsWith(PREFIX) || name.startsWith(NATIVE);
		if (ours && (type === 'table' || type === 'trigger')) {
			sql.exec(`DROP ${type.toUpperCase()} IF EXISTS ${quote(name)}`);
		}
	}
	sql.exec(`CREATE TABLE ${PREFIX}meta (kind TEXT, name TEXT, data TEXT)`);
	sql.exec(`CREATE TABLE ${PREFIX}dirty (t TEXT)`);
	const note = (kind: string, name: string, data: unknown) =>
		sql.exec(
			`INSERT INTO ${PREFIX}meta (kind, name, data) VALUES (?, ?, ?)`,
			kind,
			name,
			JSON.stringify(data)
		);
	note('lane', '', { lane, span });

	let n = 0;
	for (const object of objects(sql)) {
		note('object', object.name, object);
		if (object.type !== 'table') continue;
		const table = object.name;
		if (/^\s*CREATE\s+VIRTUAL\b/i.test(object.sql)) throw refuse(table, 'it is virtual');
		if (rules.skip?.(table) || rules.derived?.(table)) continue;
		const counter = rules.counters?.[table];
		if (counter !== undefined) {
			const start = maxOf(sql, table, quote(counter)) + lane * span;
			sql.exec(`DELETE FROM ${quote(table)}`);
			sql.exec(`INSERT INTO ${quote(table)} (${quote(counter)}) VALUES (?)`, start);
			note('counter', table, { column: counter, start });
			continue;
		}
		if (/\bAUTOINCREMENT\b/i.test(object.sql)) {
			const taken = Math.max(maxOf(sql, table, '_rowid_'), sequenceOf(sql, table) ?? 0);
			raiseSequence(sql, table, taken + lane * span);
			note('sequence', table, { start: taken + lane * span });
		}
		note('tracked', table, track(sql, table, n++, rules.native?.(table) ? NATIVE : PREFIX));
	}
}

const splitColumns = (list: string) => {
	const parts = [''];
	let depth = 0;
	for (const [token] of list.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|[(),]|[^'"(),]+/g)) {
		if (token === '(') depth++;
		if (token === ')') depth--;
		if (token === ',' && depth === 0) parts.push('');
		else parts[parts.length - 1] += token;
	}
	return parts.map((part) => part.trim()).filter((part) => part !== '');
};

/** The column definitions `ALTER TABLE ... ADD COLUMN` put into `from` to make `to`. */
function addedColumns(table: string, from: string, to: string): string[] {
	let at = 0;
	while (at < from.length && from[at] === to[at]) at++;
	const tail = from.slice(at);
	if (to.length <= from.length || !to.endsWith(tail)) {
		throw refuse(table, 'its definition changed by more than added columns');
	}
	return splitColumns(to.slice(at, to.length - tail.length));
}

/** The lane's committed changes since {@link startCapture}. Reading them again gives the same. */
export function collectWrites(sql: DoSqlStorage, rules: ForwardRules = {}): LaneWrites {
	const meta = rowsOf(sql, `SELECT kind, name, data FROM ${PREFIX}meta`) as {
		kind: string;
		name: string;
		data: string;
	}[];
	const noted = <T>(kind: string) =>
		new Map(
			meta
				.filter((row) => row.kind === kind)
				.map((row) => [row.name, JSON.parse(row.data) as T])
		);
	const { span } = noted<{ span: number }>('lane').get('')!;
	const then = noted<SchemaObject>('object');
	const tracked = noted<Tracked>('tracked');
	const now = objects(sql);
	const present = new Map(now.map((object) => [object.name, object]));
	const writes: LaneWrites = {
		createTables: [],
		addColumns: [],
		dropIndexes: [],
		createIndexes: [],
		tables: [],
		counters: [],
		sequences: []
	};

	for (const [name, was] of then) {
		const is = present.get(name);
		if (was.type === 'index') {
			if (is?.sql !== was.sql) writes.dropIndexes.push({ name, sql: was.sql });
		} else if (is === undefined || is.type !== was.type) {
			throw refuse(name, `the ${was.type} was dropped or renamed`);
		} else if (is.sql !== was.sql) {
			if (was.type !== 'table') throw refuse(name, `the ${was.type} changed`);
			const columns = addedColumns(name, was.sql, is.sql);
			writes.addColumns.push({ table: name, from: was.sql, columns, to: is.sql });
		}
	}
	const triggers = rowsOf(sql, `SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger'`);
	const keyless = new Set([PREFIX]);
	for (const [table, { n, prefix, key, triggers: expected }] of tracked) {
		const held = triggers.filter(
			(row) => row.tbl_name === table && (row.name as string).startsWith(`${prefix}${n}_`)
		);
		if (held.length !== expected) throw refuse(table, 'it was dropped and created again');
		if (key.length === 0) keyless.add(prefix);
	}
	for (const prefix of keyless) {
		const dirty = rowsOf(sql, `SELECT t FROM ${prefix}dirty`)[0];
		if (dirty !== undefined) throw refuse(dirty.t as string, 'it has no primary key');
	}

	for (const object of now) {
		const was = then.get(object.name);
		if (object.type === 'index') {
			if (was?.sql !== object.sql) {
				writes.createIndexes.push({
					name: object.name,
					table: object.tbl_name,
					sql: object.sql
				});
			}
			continue;
		}
		if (was !== undefined) continue;
		const table = object.name;
		if (object.type !== 'table') throw refuse(table, `a ${object.type} was created`);
		if (/^\s*CREATE\s+VIRTUAL\b/i.test(object.sql)) throw refuse(table, 'it is virtual');
		writes.createTables.push({ name: table, sql: object.sql });
		if (/\bAUTOINCREMENT\b/i.test(object.sql)) {
			const seq = sequenceOf(sql, table);
			if (seq !== undefined) writes.sequences.push({ table, seq });
		}
		if (rules.skip?.(table) || rules.derived?.(table)) continue;
		const rows = rowsOf(sql, `SELECT * FROM ${quote(table)}`).map((row) => ({
			before: null,
			after: readRow(table, row)
		}));
		if (rows.length > 0) writes.tables.push({ table, sql: object.sql, key: [], rows });
	}

	for (const [table, { n, prefix, key }] of tracked) {
		if (key.length === 0) continue;
		const find = `SELECT * FROM ${quote(table)} WHERE ${keyMatch(key)} LIMIT 2`;
		const lookup = (row: ForwardRow) => {
			const found = rowsOf(sql, find, ...key.map((column) => row[column]!));
			if (found.length > 1) throw refuse(table, 'its primary key matches two rows');
			return found.length === 0 ? null : readRow(table, found[0]!);
		};
		const rows: RowWrite[] = [];
		for (const raw of rowsOf(sql, `SELECT * FROM ${prefix}b${n}`)) {
			const before = readRow(table, raw);
			const after = lookup(before);
			if (!sameRow(before, after) && !rules.rebuilt?.(table, before)) {
				rows.push({ before, after });
			}
		}
		for (const raw of rowsOf(sql, `SELECT * FROM ${prefix}k${n}`)) {
			const after = lookup(readRow(table, raw));
			if (after !== null && !rules.rebuilt?.(table, after)) {
				rows.push({ before: null, after });
			}
		}
		if (rows.length > 0) {
			writes.tables.push({ table, sql: present.get(table)!.sql, key, rows });
		}
	}

	for (const [table, { column, start }] of noted<{ column: string; start: number }>('counter')) {
		const value = maxOf(sql, table, quote(column));
		if (value > start + span) throw refuse(table, 'the lane used up its id range');
		if (value > start) writes.counters.push({ table, column, value });
	}
	for (const [table, { start }] of noted<{ start: number }>('sequence')) {
		const seq = sequenceOf(sql, table) ?? 0;
		if (seq > start + span) throw refuse(table, 'the lane used up its id range');
		if (seq > start) writes.sequences.push({ table, seq });
	}
	return writes;
}
