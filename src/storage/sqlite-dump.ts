import { BuildsmithError } from '../core/errors';
import type { Digest } from '../core/hash';

/** A database file the exporter dumps. `bytes` reads it from the blob store. */
export interface DatabaseFile {
	/** Tree-relative path, the key the file has in the runner's outputs. */
	path: string;
	digest: Digest;
	bytes(): Promise<Uint8Array>;
}

/** Rewrites or drops one row of a dump, given its SQL literals in column order; null drops it. */
export type RowFilter = (
	table: string,
	columns: readonly string[],
	values: string[]
) => string[] | null;

/** Turns a sqlite database file into logical dump text: `CREATE` and `INSERT` statements. */
export interface DbExporter {
	/** True when `dump` reads a database that is already open, so it takes no file. */
	readonly live?: boolean;
	/** `db` is left out only for an exporter that is `live`. Every row passes through `filter`. */
	dump(db?: DatabaseFile, filter?: RowFilter): Promise<ReadableStream<Uint8Array> | Uint8Array>;
}

const MAGIC = new TextEncoder().encode('SQLite format 3\0');
const LEAF_INDEX = 10;
const LEAF_TABLE = 13;
const INTERIOR_INDEX = 2;
const INTERIOR_TABLE = 5;
const MAX_DEPTH = 32;
const CHUNK_CHARS = 64 * 1024;
// Durable Object SQLite refuses a longer statement, so a long row is inserted and then appended to
const STATEMENT_BYTES = 100_000;
// hex doubles it, and the rest of an UPDATE is short
const APPEND_BYTES = 40_000;
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const STRICT_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const NULL_VALUE: Value = { t: 'null' };
const FIXED_SERIAL_SIZES = [0, 1, 2, 3, 4, 6, 8, 8, 0, 0];
const TABLE_CONSTRAINTS = ['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN'];
const CONSTRAINT_WORDS = [
	'CONSTRAINT',
	'PRIMARY',
	'NOT',
	'NULL',
	'UNIQUE',
	'CHECK',
	'DEFAULT',
	'COLLATE',
	'REFERENCES',
	'GENERATED',
	'AS'
];
const TOKEN =
	/\s+|--[^\n]*|\/\*[\s\S]*?\*\/|"((?:[^"]|"")*)"|\[([^\]]*)\]|`((?:[^`]|``)*)`|'((?:[^']|'')*)'|[xX]'([0-9a-fA-F]*)'|([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)|(\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|([\s\S])/g;

interface Database {
	bytes: Uint8Array;
	view: DataView;
	pageSize: number;
	usable: number;
}

type Value =
	| { t: 'null' }
	| { t: 'int'; v: bigint }
	| { t: 'real'; v: number }
	| { t: 'text'; b: Uint8Array }
	| { t: 'blob'; b: Uint8Array };

interface Cell {
	rowid: bigint;
	payload: Uint8Array;
}

interface SchemaEntry {
	type: string;
	name: string;
	root: number;
	sql: string | null;
}

interface Token {
	kind: 'name' | 'word' | 'string' | 'blob' | 'number' | 'punct';
	text: string;
}

interface Key {
	name: string;
	desc: boolean;
}

interface Column {
	name: string;
	inRecord: boolean;
	generated: boolean;
	integer: boolean;
	fill: Value | 'expr';
}

interface Shape {
	columns: Column[];
	/** Column index for each position in the record. */
	slots: number[];
	/** Column index of the INTEGER PRIMARY KEY that holds the rowid, or -1. */
	alias: number;
	withoutRowid: boolean;
	/** Column indexes of the primary key, which finds a row of a table without rowids. */
	primary: number[];
}

interface Table {
	name: string;
	sql: string;
	root: number;
	shape: Shape;
}

/**
 * Dumps a sqlite database by reading the file format directly, so it needs no `sqlite3` binary, no
 * PHP and no temp directory. The output loads to the same database as `sqlite3 .dump`, and rows are
 * produced as the stream is read. Throws `UnsupportedFeature` for UTF-16 text and
 * virtual tables, `PolicyDenied` for a schema entry that is not one CREATE statement, and
 * `IntegrityMismatch` for bytes that are not a database.
 */
export function sqliteDbExporter(): DbExporter {
	return {
		async dump(db, filter) {
			if (!db) throw corrupt('there is no database file to read');
			const bytes = await db.bytes();
			try {
				const file = openDatabase(bytes);
				const { tables, tail } = plan(file);
				return toStream(statements(file, tables, tail, filter));
			} catch (error) {
				throw asCorrupt(error);
			}
		}
	};
}

/** A database that is already open, such as a Durable Object's `ctx.storage.sql`. */
export interface OpenDatabase {
	exec(query: string): { toArray(): Record<string, unknown>[] };
}

/**
 * Dumps an open database through its own connection, for a host with no database file, such as a
 * Durable Object. Tables Cloudflare keeps (`_cf_*`) and Buildsmith's own (`buildsmith_*`) are left
 * out. A number with no fraction is written as an integer, which a column declared `REAL` reads
 * back as a real. Refuses what {@link sqliteDbExporter} refuses.
 */
export function openDbExporter(sql: OpenDatabase): DbExporter {
	const rows = (query: string) => sql.exec(query).toArray();
	return {
		live: true,
		async dump(_db, filter) {
			const tables: { name: string; sql: string; shape: Shape }[] = [];
			const tail: string[] = [];
			const schema = rows(
				'SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid'
			) as { type: string; name: string; sql: string }[];
			for (const entry of schema) {
				if (/^(sqlite_(?!sequence$)|_cf_|buildsmith_)/i.test(entry.name)) continue;
				const statement = terminated(entry.type, entry.name, entry.sql);
				if (entry.type !== 'table') {
					tail.push(statement);
					continue;
				}
				tables.push({
					name: entry.name,
					sql: statement,
					shape: parseTable(entry.name, entry.sql)
				});
			}
			return toStream(liveStatements(rows, tables, tail, filter));
		}
	};
}

function* liveStatements(
	rows: (query: string) => Record<string, unknown>[],
	tables: { name: string; sql: string; shape: Shape }[],
	tail: string[],
	filter?: RowFilter
): Generator<string> {
	yield 'PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n';
	for (const table of tables) {
		// the engine creates sqlite_sequence with the first AUTOINCREMENT table
		if (table.name === 'sqlite_sequence') yield 'DELETE FROM sqlite_sequence;\n';
		else yield table.sql;
		const columns = table.shape.columns.filter((c) => !c.generated).map((c) => c.name);
		const list = columns.map(quote).join(',');
		const rowid = table.shape.withoutRowid ? '' : `${rowidName(table.shape)} AS bs_rowid,`;
		for (const row of rows(`SELECT ${rowid}${list} FROM ${quote(table.name)}`)) {
			const all = columns.map((column) => liveLiteral(row[column]));
			const values = filter ? filter(table.name, columns, all) : all;
			if (values) {
				const id = rowid === '' ? undefined : String(row['bs_rowid']);
				yield rowStatements(table.name, table.shape, id, values);
			}
		}
	}
	yield* tail;
	yield 'COMMIT;\n';
}

function liveLiteral(value: unknown): string {
	if (value === null || value === undefined) return 'NULL';
	if (typeof value === 'number') {
		return Number.isSafeInteger(value) ? String(value) : realLiteral(value);
	}
	if (typeof value === 'bigint') return value.toString();
	if (typeof value === 'string') return textLiteral(ENCODER.encode(value));
	return `X'${hex(new Uint8Array(value as ArrayBuffer))}'`;
}

function corrupt(message: string): BuildsmithError {
	return new BuildsmithError('IntegrityMismatch', message, { stage: 'publish' });
}

function unsupported(message: string, remedy?: string): BuildsmithError {
	return new BuildsmithError('UnsupportedFeature', message, { stage: 'publish', remedy });
}

function asCorrupt(error: unknown): unknown {
	return error instanceof RangeError
		? corrupt(`the database file is malformed: ${error.message}`)
		: error;
}

function openDatabase(bytes: Uint8Array): Database {
	if (bytes.byteLength < 100 || !MAGIC.every((byte, i) => bytes[i] === byte)) {
		throw corrupt('the file is not a sqlite database');
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let pageSize = view.getUint16(16);
	if (pageSize === 1) pageSize = 65536;
	if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
		throw corrupt(`the page size ${pageSize} is not valid`);
	}
	const encoding = view.getUint32(56);
	if (encoding === 2 || encoding === 3) {
		throw unsupported('the database stores text as UTF-16', 're-save the database as UTF-8');
	}
	const usable = pageSize - view.getUint8(20);
	if (usable < 480) throw corrupt(`the usable page size ${usable} is too small`);
	return { bytes, view, pageSize, usable };
}

// sqlite treats every character above ascii as part of a name
const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;

// the dump copies each schema sql into a file that sqlite3 runs, so an entry must be one CREATE.
// answers the statement with its terminator. Also the check for a schema entry a caller runs itself.
export function terminated(type: string, name: string, sql: string): string {
	const deny = (why: string) =>
		new BuildsmithError('PolicyDenied', `the schema entry ${name} ${why}`, {
			stage: 'publish',
			remedy: 'rebuild the database with sqlite3, then export it'
		});
	// the sqlite3 shell counts \v as space, so only the whitespace sql itself takes is let through
	if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(sql))
		throw deny('holds a control character');
	// sqlite3 reads lines as C strings, so a NUL or newline in a name cuts a statement open
	if (/[\u0000-\u001f\u007f]/.test(name)) throw deny('has a control character in its name');
	let comment = false;
	if (/(^|[\r\n])[ \t]*\./.test(sql)) throw deny('has a line that starts with a dot command');
	// the sqlite3 shell also ends a statement at a line holding only go or a slash
	if (/(^|\n)[ \t\r\f]*(\/|go)[ \t\r\f]*($|\n|--|\/\*)/i.test(sql)) {
		throw deny('has a line the sqlite3 shell reads as the end of a statement');
	}
	// bare words upper-cased, punctuation as it is, and one mark for each quoted token
	const tokens: string[] = [];
	let depth = 0;
	let i = 0;
	while (i < sql.length) {
		const c = sql.charAt(i);
		// sqlite reads a leading byte order mark as space, which would hide the word after it
		if (c === '\ufeff') throw deny('holds a byte order mark');
		WORD.lastIndex = i;
		const word = WORD.exec(sql)?.[0];
		if (word !== undefined) {
			tokens.push(word.toUpperCase());
			i += word.length;
		} else if (/[ \t\r\n\f]/.test(c)) {
			i++;
		} else if (c === '-' && sql[i + 1] === '-') {
			const end = sql.indexOf('\n', i);
			comment = end < 0;
			i = end < 0 ? sql.length : end;
		} else if (c === '/' && sql[i + 1] === '*') {
			const end = sql.indexOf('*/', i + 2);
			if (end < 0) throw deny('has an unterminated comment');
			i = end + 2;
		} else if ('\'"`['.includes(c)) {
			const close = c === '[' ? ']' : c;
			let end = sql.indexOf(close, i + 1);
			while (end >= 0 && close !== ']' && sql[end + 1] === close) {
				end = sql.indexOf(close, end + 2);
			}
			if (end < 0) throw deny('has an unterminated quote');
			tokens.push('"');
			i = end + 1;
		} else if ('$@#:?'.includes(c)) {
			// sqlite reads $name(...) as one token, quotes and all; stored schema holds no parameters
			throw deny('holds a bind parameter');
		} else {
			if (c === '(') depth++;
			else if (c === ')' && --depth < 0) throw deny('has an unbalanced parenthesis');
			tokens.push(c);
			i++;
		}
	}
	if (depth !== 0) throw deny('has an unbalanced parenthesis');
	if (tokens[0] !== 'CREATE') throw deny('is not a CREATE statement');
	// the shell's virtual tables read and write files; the tokens have comments already dropped
	if (tokens[1] === 'VIRTUAL') {
		throw unsupported(
			`the virtual table ${name} is not supported`,
			'drop the virtual table or export its contents another way'
		);
	}
	// stored schema holds no TEMP, and sqlite3 reads UNIQUE anywhere but before INDEX differently
	const at = type === 'index' && tokens[1] === 'UNIQUE' ? 2 : 1;
	if (tokens[at] !== type.toUpperCase()) {
		throw deny('does not create the kind of object it is listed as');
	}
	const semicolon = tokens.indexOf(';');
	// sqlite stores such a table with its columns spelled out, so this form was written by hand
	if (
		tokens[at] === 'TABLE' &&
		tokens.slice(at + 2).find((x) => x === '(' || x === 'AS') === 'AS'
	) {
		throw deny('is a CREATE TABLE AS statement');
	}
	const statement = comment ? `${sql}\n;\n` : `${sql};\n`;
	if (tokens[at] !== 'TRIGGER') {
		if (semicolon >= 0) throw deny('holds more than one statement');
		return statement;
	}
	// BEGIN and END are also legal names, so the body is found the way sqlite3 finds it
	if (semicolon < 0 || !tokens.slice(at + 2, semicolon).includes('BEGIN')) {
		throw deny('has no trigger body');
	}
	const end = tokens.findIndex((token, n) => token === 'END' && tokens[n - 1] === ';');
	if (end < 0 || end !== tokens.length - 1) throw deny('holds more than one statement');
	return statement;
}

function plan(file: Database): { tables: Table[]; tail: string[] } {
	const tables: Table[] = [];
	const tail: string[] = [];
	const seen = new Set<string>();
	for (const entry of schemaOf(file)) {
		if (entry.sql === null) continue;
		if (entry.type === 'table') {
			if (entry.name.startsWith('sqlite_') && entry.name !== 'sqlite_sequence') continue;
			const statement = terminated(entry.type, entry.name, entry.sql);
			if (seen.has(entry.name.toLowerCase())) {
				throw new BuildsmithError(
					'PolicyDenied',
					`the table ${entry.name} is listed twice`,
					{
						stage: 'publish',
						remedy: 'rebuild the database with sqlite3, then export it'
					}
				);
			}
			seen.add(entry.name.toLowerCase());
			const shape = parseTable(entry.name, entry.sql);
			// rows are inserted under the entry's name, which must be the table its statement makes
			const words = tokenize(entry.sql);
			const made = words[words.findIndex((token) => isPunct(token, '(')) - 1];
			if (made?.text.toLowerCase() !== entry.name.toLowerCase()) {
				throw new BuildsmithError(
					'PolicyDenied',
					`the schema entry ${entry.name} creates a table of another name`,
					{
						stage: 'publish',
						remedy: 'rebuild the database with sqlite3, then export it'
					}
				);
			}
			tables.push({ name: entry.name, sql: statement, root: entry.root, shape });
		} else if (entry.type === 'index' || entry.type === 'trigger' || entry.type === 'view') {
			tail.push(terminated(entry.type, entry.name, entry.sql));
		}
	}
	return { tables, tail };
}

function* statements(
	file: Database,
	tables: Table[],
	tail: string[],
	filter?: RowFilter
): Generator<string> {
	yield 'PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n';
	for (const table of tables) {
		// the engine creates sqlite_sequence with the first AUTOINCREMENT table
		if (table.name === 'sqlite_sequence') yield 'DELETE FROM sqlite_sequence;\n';
		else yield table.sql;
		const columns = table.shape.columns.filter((c) => !c.generated).map((c) => c.name);
		for (const cell of walk(file, table.root, table.shape.withoutRowid, 0)) {
			const statement = insertOf(table, cell, columns, filter);
			if (statement) yield statement;
		}
	}
	yield* tail;
	yield 'COMMIT;\n';
}

function toStream(lines: Generator<string>): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			let text = '';
			let done = false;
			try {
				while (text.length < CHUNK_CHARS) {
					const next = lines.next();
					if (next.done) {
						done = true;
						break;
					}
					text += next.value;
				}
			} catch (error) {
				throw asCorrupt(error);
			}
			if (text !== '') controller.enqueue(ENCODER.encode(text));
			if (done) controller.close();
		}
	});
}

function schemaOf(file: Database): SchemaEntry[] {
	const entries: SchemaEntry[] = [];
	for (const cell of walk(file, 1, false, 0)) {
		const [type, name, , root, sql] = decodeRecord(cell.payload);
		entries.push({
			type: textOf(type),
			name: textOf(name),
			root: Number(intOf(root)),
			sql: sql?.t === 'text' ? textOf(sql) : null
		});
	}
	return entries;
}

function insertOf(
	table: Table,
	cell: Cell,
	columns: readonly string[],
	filter?: RowFilter
): string | null {
	const all = rowLiterals(table.shape, cell.rowid, decodeRecord(cell.payload));
	const values = filter ? filter(table.name, columns, all) : all;
	if (!values) return null;
	const rowid = table.shape.withoutRowid ? undefined : cell.rowid.toString();
	return rowStatements(table.name, table.shape, rowid, values);
}

function rowLiterals(shape: Shape, rowid: bigint, record: Value[]): string[] {
	const values: (Value | undefined)[] = [];
	shape.slots.forEach((column, i) => {
		values[column] = record[i];
	});
	const literals: string[] = [];
	shape.columns.forEach((column, c) => {
		if (column.generated) return;
		if (c === shape.alias) literals.push(rowid.toString());
		else literals.push(literal(values[c] ?? missing(column)));
	});
	return literals;
}

function missing(column: Column): Value {
	if (column.fill === 'expr') {
		throw unsupported(
			`column ${column.name} has a default that is not a literal, so older rows cannot be read`,
			'rewrite the rows with the column filled, then export'
		);
	}
	return column.fill;
}

function literal(value: Value): string {
	switch (value.t) {
		case 'null':
			return 'NULL';
		case 'int':
			return value.v.toString();
		case 'real':
			return realLiteral(value.v);
		case 'text':
			return textLiteral(value.b);
		case 'blob':
			return `X'${hex(value.b)}'`;
	}
}

function realLiteral(x: number): string {
	if (x === Infinity) return '9e999';
	if (x === -Infinity) return '-9e999';
	if (Object.is(x, -0)) return '-0.0';
	const text = String(x);
	return /[.e]/.test(text) ? text : `${text}.0`;
}

// a NUL or newline would break the one-line-per-row layout, and invalid UTF-8 cannot be a string literal
function textLiteral(bytes: Uint8Array): string {
	let text: string;
	try {
		text = STRICT_DECODER.decode(bytes);
	} catch {
		return `CAST(X'${hex(bytes)}' AS TEXT)`;
	}
	if (text.includes('\0') || text.includes('\n')) return `CAST(X'${hex(bytes)}' AS TEXT)`;
	return `'${text.replaceAll("'", "''")}'`;
}

function hex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function quote(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

function textOf(value: Value | undefined): string {
	return value?.t === 'text' ? DECODER.decode(value.b) : '';
}

function intOf(value: Value | undefined): bigint {
	return value?.t === 'int' ? value.v : 0n;
}

function pageStart(db: Database, page: number): number {
	const start = (page - 1) * db.pageSize;
	if (page < 1 || start + db.pageSize > db.bytes.byteLength) {
		throw corrupt(`page ${page} is past the end of the file`);
	}
	return start;
}

function byteAt(bytes: Uint8Array, at: number): number {
	const byte = bytes[at];
	if (byte === undefined) throw corrupt('the file ends inside a record or cell');
	return byte;
}

function varint(bytes: Uint8Array, at: number): { value: bigint; length: number } {
	let value = 0n;
	for (let i = 0; i < 8; i++) {
		const byte = byteAt(bytes, at + i);
		value = (value << 7n) | BigInt(byte & 0x7f);
		if ((byte & 0x80) === 0) return { value, length: i + 1 };
	}
	value = (value << 8n) | BigInt(byteAt(bytes, at + 8));
	return { value, length: 9 };
}

// the payload bytes of a cell, with any overflow pages joined on
function payloadAt(db: Database, start: number, total: number, index: boolean): Uint8Array {
	const usable = db.usable;
	const maxLocal = index ? Math.floor(((usable - 12) * 64) / 255) - 23 : usable - 35;
	const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
	let local = total;
	if (total > maxLocal) {
		local = minLocal + ((total - minLocal) % (usable - 4));
		if (local > maxLocal) local = minLocal;
	}
	if (start + local > db.bytes.byteLength) throw corrupt('a cell runs past the end of its page');
	if (local === total) return db.bytes.subarray(start, start + total);

	const out = new Uint8Array(total);
	out.set(db.bytes.subarray(start, start + local));
	let next = db.view.getUint32(start + local);
	let filled = local;
	while (filled < total) {
		if (next === 0) throw corrupt('an overflow chain ends before the payload does');
		const page = pageStart(db, next);
		const take = Math.min(usable - 4, total - filled);
		out.set(db.bytes.subarray(page + 4, page + 4 + take), filled);
		filled += take;
		next = db.view.getUint32(page);
	}
	return out;
}

function payloadCell(db: Database, at: number, index: boolean): Uint8Array {
	const size = varint(db.bytes, at);
	return payloadAt(db, at + size.length, Number(size.value), index);
}

// rows of a table b-tree (by rowid) or an index b-tree (a WITHOUT ROWID table), in key order
function* walk(db: Database, page: number, index: boolean, depth: number): Generator<Cell> {
	if (depth > MAX_DEPTH) throw corrupt('the b-tree is deeper than the reader allows');
	const start = pageStart(db, page);
	const base = start + (page === 1 ? 100 : 0);
	const type = db.view.getUint8(base);
	const onIndex = type === INTERIOR_INDEX || type === LEAF_INDEX;
	const interior = type === INTERIOR_INDEX || type === INTERIOR_TABLE;
	if (
		onIndex !== index ||
		![INTERIOR_INDEX, INTERIOR_TABLE, LEAF_INDEX, LEAF_TABLE].includes(type)
	) {
		throw corrupt(`page ${page} is not a ${index ? 'index' : 'table'} b-tree page`);
	}
	const count = db.view.getUint16(base + 3);
	const pointers = base + (interior ? 12 : 8);
	for (let i = 0; i < count; i++) {
		const cell = start + db.view.getUint16(pointers + 2 * i);
		if (interior) {
			yield* walk(db, db.view.getUint32(cell), index, depth + 1);
			if (index) yield { rowid: 0n, payload: payloadCell(db, cell + 4, true) };
		} else if (index) {
			yield { rowid: 0n, payload: payloadCell(db, cell, true) };
		} else {
			const size = varint(db.bytes, cell);
			const key = varint(db.bytes, cell + size.length);
			yield {
				rowid: BigInt.asIntN(64, key.value),
				payload: payloadAt(db, cell + size.length + key.length, Number(size.value), false)
			};
		}
	}
	if (interior) yield* walk(db, db.view.getUint32(base + 8), index, depth + 1);
}

function serialSize(type: number): number {
	if (type === 10 || type === 11) throw corrupt(`serial type ${type} is reserved`);
	if (type < FIXED_SERIAL_SIZES.length) return FIXED_SERIAL_SIZES[type] as number;
	return type % 2 === 0 ? (type - 12) / 2 : (type - 13) / 2;
}

function valueOf(type: number, body: Uint8Array): Value {
	if (type === 0) return NULL_VALUE;
	if (type === 8) return { t: 'int', v: 0n };
	if (type === 9) return { t: 'int', v: 1n };
	if (type <= 6) {
		let v = 0n;
		for (const byte of body) v = (v << 8n) | BigInt(byte);
		return { t: 'int', v: BigInt.asIntN(body.byteLength * 8, v) };
	}
	if (type === 7) {
		return { t: 'real', v: new DataView(body.buffer, body.byteOffset, 8).getFloat64(0) };
	}
	return type % 2 === 0 ? { t: 'blob', b: body } : { t: 'text', b: body };
}

function decodeRecord(payload: Uint8Array): Value[] {
	const head = varint(payload, 0);
	const headEnd = Number(head.value);
	const types: number[] = [];
	let at = head.length;
	while (at < headEnd) {
		const serial = varint(payload, at);
		types.push(Number(serial.value));
		at += serial.length;
	}
	if (at !== headEnd || headEnd > payload.byteLength) {
		throw corrupt('a record header does not match its length');
	}
	const values: Value[] = [];
	let body = headEnd;
	for (const type of types) {
		const size = serialSize(type);
		if (body + size > payload.byteLength) throw corrupt('a record is shorter than its header');
		values.push(valueOf(type, payload.subarray(body, body + size)));
		body += size;
	}
	return values;
}

function isPunct(token: Token | undefined, text: string): boolean {
	return token?.kind === 'punct' && token.text === text;
}

function upper(token: Token | undefined): string {
	return token?.kind === 'word' ? token.text.toUpperCase() : '';
}

function tokenize(sql: string): Token[] {
	const tokens: Token[] = [];
	for (const [, quoted, bracketed, backticked, str, blob, word, number, punct] of sql.matchAll(
		TOKEN
	)) {
		if (quoted !== undefined) tokens.push({ kind: 'name', text: quoted.replaceAll('""', '"') });
		else if (bracketed !== undefined) tokens.push({ kind: 'name', text: bracketed });
		else if (backticked !== undefined) {
			tokens.push({ kind: 'name', text: backticked.replaceAll('``', '`') });
		} else if (str !== undefined)
			tokens.push({ kind: 'string', text: str.replaceAll("''", "'") });
		else if (blob !== undefined) tokens.push({ kind: 'blob', text: blob });
		else if (word !== undefined) tokens.push({ kind: 'word', text: word });
		else if (number !== undefined) tokens.push({ kind: 'number', text: number });
		else if (punct !== undefined) tokens.push({ kind: 'punct', text: punct });
	}
	return tokens;
}

// splits the group that opens at tokens[start] on its top-level commas
function splitGroup(tokens: Token[], start: number): { parts: Token[][]; end: number } {
	const parts: Token[][] = [];
	let current: Token[] = [];
	let depth = 0;
	for (let i = start + 1; i < tokens.length; i++) {
		const token = tokens[i] as Token;
		if (depth === 0 && isPunct(token, ')')) {
			parts.push(current);
			return { parts, end: i };
		}
		if (depth === 0 && isPunct(token, ',')) {
			parts.push(current);
			current = [];
			continue;
		}
		if (isPunct(token, '(')) depth++;
		if (isPunct(token, ')')) depth--;
		current.push(token);
	}
	throw unsupported('a table definition has an unbalanced parenthesis');
}

// the tokens at depth zero; the parentheses stay, their contents go
function topLevel(tokens: Token[]): Token[] {
	const out: Token[] = [];
	let depth = 0;
	for (const token of tokens) {
		if (isPunct(token, ')')) depth--;
		if (depth === 0) out.push(token);
		if (isPunct(token, '(')) depth++;
	}
	return out;
}

function fillOf(top: Token[], at: number): Value | 'expr' {
	const signed = isPunct(top[at], '-') || isPunct(top[at], '+');
	const sign = signed && top[at]?.text === '-' ? '-' : '';
	const token = signed ? top[at + 1] : top[at];
	if (token === undefined) return 'expr';
	if (signed && token.kind !== 'number') return 'expr';
	switch (token.kind) {
		case 'number':
			return /^\d+$/.test(token.text)
				? { t: 'int', v: BigInt(sign + token.text) }
				: { t: 'real', v: Number(sign + token.text) };
		case 'string':
			return { t: 'text', b: ENCODER.encode(token.text) };
		case 'blob':
			return {
				t: 'blob',
				b: Uint8Array.from(token.text.match(/../g) ?? [], (h) => parseInt(h, 16))
			};
		case 'word': {
			const word = token.text.toUpperCase();
			if (word === 'NULL') return NULL_VALUE;
			if (word === 'TRUE' || word === 'FALSE')
				return { t: 'int', v: word === 'TRUE' ? 1n : 0n };
			return 'expr';
		}
		default:
			return 'expr';
	}
}

function keyColumns(tokens: Token[]): Key[] {
	return splitGroup(tokens, 0).parts.map((part) => ({
		name: part[0]?.text ?? '',
		desc: part.some((token) => upper(token) === 'DESC')
	}));
}

function columnOf(part: Token[]): { column: Column; key?: Key } {
	const name = part[0]?.text ?? '';
	const top = topLevel(part).slice(1);
	const words = top.map(upper);
	const stop = top.findIndex(
		(token) => token.kind !== 'word' || CONSTRAINT_WORDS.includes(upper(token))
	);
	const typeLength = stop < 0 ? top.length : stop;
	const integer = typeLength === 1 && upper(top[0]) === 'INTEGER' && !isPunct(top[1], '(');
	const generated =
		words.includes('GENERATED') ||
		words.some((word, i) => word === 'AS' && isPunct(top[i + 1], '('));
	const primary = words.indexOf('PRIMARY');
	const key =
		primary >= 0 && words[primary + 1] === 'KEY'
			? { name, desc: words[primary + 2] === 'DESC' }
			: undefined;
	const defaultAt = words.indexOf('DEFAULT');
	return {
		column: {
			name,
			inRecord: !generated || words.includes('STORED'),
			generated,
			integer,
			fill: defaultAt < 0 ? NULL_VALUE : fillOf(top, defaultAt + 1)
		},
		key
	};
}

function parseTable(name: string, sql: string): Shape {
	const tokens = tokenize(sql);
	const open = tokens.findIndex((token) => isPunct(token, '('));
	if (open < 0) throw unsupported(`the definition of ${name} has no column list`);
	const { parts, end } = splitGroup(tokens, open);
	const tail = tokens.slice(end + 1).map(upper);
	const withoutRowid = tail.some((word, i) => word === 'WITHOUT' && tail[i + 1] === 'ROWID');

	const columns: Column[] = [];
	const keys: Key[] = [];
	for (const part of parts) {
		const first = part[0];
		if (first === undefined) continue;
		if (TABLE_CONSTRAINTS.includes(upper(first))) {
			const at = part.findIndex((token) => upper(token) === 'PRIMARY');
			if (at >= 0) keys.push(...keyColumns(part.slice(at + 2)));
			continue;
		}
		const parsed = columnOf(part);
		columns.push(parsed.column);
		if (parsed.key) keys.push(parsed.key);
	}

	const indexOf = (column: string) =>
		columns.findIndex((c) => c.name.toLowerCase() === column.toLowerCase());
	const single = keys.length === 1 ? keys[0] : undefined;
	const aliasAt = single && !single.desc && !withoutRowid ? indexOf(single.name) : -1;
	const alias = aliasAt >= 0 && columns[aliasAt]?.integer ? aliasAt : -1;

	// a WITHOUT ROWID record starts with the key columns, then the rest in table order
	const keyFirst = withoutRowid ? keys.map((key) => indexOf(key.name)) : [];
	const order = [...new Set([...keyFirst, ...columns.map((_, i) => i)])];
	const slots = order.filter((i) => i >= 0 && columns[i]?.inRecord);
	const primary = keys.map((key) => indexOf(key.name)).filter((i) => i >= 0);
	return { columns, slots, alias, withoutRowid, primary };
}

/** the name a rowid table answers to, which a column of the same name would hide */
function rowidName(shape: Shape): string {
	const taken = new Set(shape.columns.map((c) => c.name.toLowerCase()));
	return ['rowid', '_rowid_', 'oid'].find((name) => !taken.has(name)) ?? 'rowid';
}

/** the bytes of a text or blob literal this module wrote, or null for any other expression */
function literalBytes(literal: string): { text: boolean; bytes: Uint8Array } | null {
	const unhex = (hexText: string) =>
		Uint8Array.from(hexText.match(/../g) ?? [], (pair) => parseInt(pair, 16));
	if (literal.startsWith("'")) {
		return { text: true, bytes: ENCODER.encode(literal.slice(1, -1).replaceAll("''", "'")) };
	}
	const blob = /^X'([0-9a-fA-F]*)'$/.exec(literal);
	if (blob) return { text: false, bytes: unhex(blob[1]!) };
	const cast = /^CAST\(X'([0-9a-fA-F]*)' AS TEXT\)$/.exec(literal);
	return cast ? { text: true, bytes: unhex(cast[1]!) } : null;
}

/**
 * The statements that write one row, each under {@link STATEMENT_BYTES}. A row that does not fit
 * one `INSERT` goes in with its long values empty, then each is appended in pieces, byte for byte,
 * to the row found by its rowid or, without one, by its primary key.
 */
function rowStatements(
	table: string,
	shape: Shape,
	rowid: string | undefined,
	values: string[]
): string {
	const into = quote(table);
	const list = values.length > 0 ? `VALUES(${values.join(',')})` : 'DEFAULT VALUES';
	const whole = `INSERT INTO ${into} ${list};\n`;
	// utf-8 is at most three bytes for each utf-16 unit
	if (
		whole.length * 3 <= STATEMENT_BYTES ||
		ENCODER.encode(whole).byteLength <= STATEMENT_BYTES
	) {
		return whole;
	}
	const columns = shape.columns.filter((c) => !c.generated);
	const key = shape.withoutRowid
		? shape.primary.map((i) => columns.indexOf(shape.columns[i]!))
		: [];
	const size = (i: number) => ENCODER.encode(values[i]!).byteLength;
	const long: { at: number; text: boolean; bytes: Uint8Array }[] = [];
	const short = [...values];
	let total = ENCODER.encode(whole).byteLength;
	for (const at of values.map((_, i) => i).sort((a, b) => size(b) - size(a))) {
		if (total <= STATEMENT_BYTES / 2) break;
		const held = literalBytes(values[at]!);
		if (!held || key.includes(at)) continue;
		long.push({ at, ...held });
		short[at] = held.text ? "''" : "X''";
		total -= size(at) - short[at]!.length;
	}
	const alias = shape.alias >= 0 ? columns.indexOf(shape.columns[shape.alias]!) : -1;
	const name = rowidName(shape);
	let where: string;
	let insert: string;
	if (shape.withoutRowid) {
		where = key.map((i) => `${quote(columns[i]!.name)}=${values[i]}`).join(' AND ');
		insert = `INSERT INTO ${into} VALUES(${short.join(',')});\n`;
	} else if (alias >= 0) {
		where = `${quote(columns[alias]!.name)}=${values[alias]}`;
		insert = `INSERT INTO ${into} VALUES(${short.join(',')});\n`;
	} else {
		if (rowid === undefined)
			throw unsupported(`a long row of ${table} has no rowid to find it`);
		const names = columns.map((c) => quote(c.name)).join(',');
		where = `${name}=${rowid}`;
		insert = `INSERT INTO ${into}(${name},${names}) VALUES(${rowid},${short.join(',')});\n`;
	}
	const appends = long.flatMap(({ at, text, bytes }) => {
		const column = quote(columns[at]!.name);
		const pieces: string[] = [];
		for (let from = 0; from < bytes.byteLength; from += APPEND_BYTES) {
			const piece = `X'${hex(bytes.subarray(from, from + APPEND_BYTES))}'`;
			const value = text
				? `${column}||CAST(${piece} AS TEXT)`
				: `CAST(${column}||${piece} AS BLOB)`;
			pieces.push(`UPDATE ${into} SET ${column}=${value} WHERE ${where};\n`);
		}
		return pieces;
	});
	const statements = [insert, ...appends];
	if (where === '' || statements.some((s) => ENCODER.encode(s).byteLength > STATEMENT_BYTES)) {
		throw unsupported(
			`a row of ${table} is too long for Durable Object SQLite to restore`,
			'shorten its primary key or export the database another way'
		);
	}
	return statements.join('');
}
