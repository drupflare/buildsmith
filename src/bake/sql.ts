import { BuildsmithError } from '../core/errors';
import { createHasher, toHex } from '../core/hash';
import type { BakedFile } from './types';

/** A SQLite value as a reader returns it. Text and blobs come back as bytes, so a NUL cannot cut them short. */
export type SqlValue = null | number | bigint | string | Uint8Array;

/** The value that can never match a password hash, so a shipped administrator cannot sign in. */
export const UNUSABLE_PASSWORD = '!';

/**
 * A read-only connection to the database being packed. Integers wider than a double come back as
 * bigint; any engine that cannot do that must refuse rather than round.
 */
export interface SqlReader {
	/** Runs one read-only statement and returns its rows, keyed by column alias. */
	query(sql: string): Record<string, SqlValue>[];
}

/** A value in a chunk: a JSON scalar, or one of two tagged forms JSON cannot carry. */
export type PackedParam = null | number | string | { $b64: string } | { $i: string };

/** One statement of a chunk, with positional params. */
export interface PackedStatement {
	s: string;
	p: PackedParam[];
}

/** One row of `sqlite_master`. */
export interface SchemaObject {
	type: string;
	name: string;
	tbl_name: string;
	sql: string;
}

/** CMS rules layered over the generic dump. Every hook is optional. */
export interface SqlRules {
	/** The SQL to replay for one object, or null to leave the object out. Gets the SQL without trailing semicolons. */
	schema?(object: SchemaObject): string | null;
	/**
	 * Rewrites one encoded row, or returns null to leave it out. A changed text value must stay text;
	 * its size is re-measured.
	 */
	row?(table: string, columns: string[], values: PackedParam[]): PackedParam[] | null;
	/** Objects the database lacks that the replay creates. They are never copied from. */
	missing?(tables: string[]): SchemaObject[];
	/** Files written beside the chunks, read from the same database. */
	files?(read: SqlReader): BakedFile[];
	/** Replays `sqlite_stat1` when the database has it. Default true. */
	statistics?: boolean;
	/** Counts the rules made while they ran, copied into the manifest's `notes`. */
	notes?(): Record<string, unknown>;
}

/** Sizes and rules for {@link bakeSql}. The defaults are the ones the worker's replay was measured at. */
export interface SqlBakeOptions {
	rules?: SqlRules;
	maxStatements?: number;
	maxBytes?: number;
	/** Largest single value shipped in one statement; bigger ones are built with `col = col || ?`. */
	maxValueBytes?: number;
	/** Size of the database file the rows came from, recorded in the manifest. */
	sourceBytes?: number;
	/** DDL statements per chunk. A byte budget does not bound index builds, so DDL has its own cap. */
	maxDdlStatements?: number;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const ENCODER = new TextEncoder();
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface Cell {
	p: PackedParam;
	bytes: number;
}

interface Pending {
	s: string;
	p: PackedParam[];
	/** the budget charge; JS string length for DDL and appends, as the worker measured */
	b: number;
	ddl: boolean;
}

/**
 * Turns an open SQLite database into chunks a Durable Object replays in JavaScript, with no SQLite
 * file and no PHP. Output is a `manifest.json` and numbered `NNNN.json` chunks, plus whatever the
 * rules add.
 *
 * Params are bound, never inlined: a BLOB with a NUL or a newline survives no SQL literal or
 * line-delimited file. Each chunk closes on whichever budget trips first.
 */
export async function bakeSql(read: SqlReader, options: SqlBakeOptions = {}): Promise<BakedFile[]> {
	const rules = options.rules ?? {};
	const maxStatements = options.maxStatements ?? 200;
	const maxBytes = options.maxBytes ?? 64 * 1024;
	const maxValueBytes = options.maxValueBytes ?? 48 * 1024;
	const maxDdl = options.maxDdlStatements ?? 12;

	const schema = read
		.query(
			`SELECT type, name, tbl_name, sql FROM sqlite_master
			 WHERE sql IS NOT NULL
			 ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 WHEN 'index' THEN 2 ELSE 3 END, name`
		)
		.map((o) => ({
			type: String(o.type),
			name: String(o.name ?? ''),
			tbl_name: String(o.tbl_name ?? ''),
			sql: String(o.sql)
		}));

	const tableDdl: PackedStatement[] = [];
	const laterDdl: PackedStatement[] = [];
	const creates: string[] = [];
	const tables: string[] = [];
	for (const object of schema) {
		// engine-owned and miniflare objects cannot be replayed
		if (
			!object.name ||
			object.name.startsWith('sqlite_') ||
			object.name.startsWith('__miniflare')
		) {
			continue;
		}
		const stripped = stripSemicolons(object.sql);
		const text = rules.schema ? rules.schema({ ...object, sql: stripped }) : stripped;
		if (text === null) continue;
		if (object.type !== 'table') {
			laterDdl.push({ s: text, p: [] });
			continue;
		}
		// cfw_ tables can exist before a replay, so their CREATE must be idempotent
		const ddl = object.name.startsWith('cfw_')
			? text.replace(/^CREATE\s+TABLE\s+/i, 'CREATE TABLE IF NOT EXISTS ')
			: text;
		tableDdl.push({ s: ddl, p: [] });
		creates.push(object.name);
		tables.push(object.name);
	}

	for (const object of rules.missing?.(tables) ?? []) {
		const bucket = object.type === 'table' ? tableDdl : laterDdl;
		bucket.push({ s: stripSemicolons(object.sql), p: [] });
		if (object.type === 'table') creates.push(object.name);
	}

	const inserts: Pending[] = [];
	const perTable: Record<string, number> = {};
	let totalRows = 0;
	let splitValues = 0;
	let splitStatements = 0;

	for (const table of tables) {
		const cols = read.query(`PRAGMA table_info(${quote(table)})`);
		const names = cols.map((c) => String(c.name));
		if (names.length === 0) continue;
		const pkNames = cols.filter((c) => Number(c.pk) > 0).map((c) => String(c.name));
		const insert = `INSERT INTO ${quote(table)} (${names.map(quote).join(', ')}) VALUES (${names
			.map(() => '?')
			.join(', ')})`;

		// not indexed: a covering-index scan could need a collation this host lacks
		const selected = names
			.map((name, i) => {
				const col = quote(name);
				return `typeof(${col}) AS t${i}, ${col} AS v${i}, CAST(${col} AS BLOB) AS b${i}`;
			})
			.join(', ');
		let n = 0;
		for (const row of read.query(`SELECT ${selected} FROM ${quote(table)} NOT INDEXED`)) {
			const cells = names.map((name, i) =>
				encodeCell(String(row[`t${i}`]), row[`v${i}`], row[`b${i}`], `${table}.${name}`)
			);
			let p: PackedParam[] = cells.map((c) => c.p);
			let sizes = cells.map((c) => c.bytes);
			if (rules.row) {
				const kept = rules.row(table, names, [...p]);
				if (kept === null) continue;
				sizes = sizes.map((bytes, i) => {
					if (kept[i] === p[i]) return bytes;
					const replaced = kept[i];
					if (typeof replaced !== 'string' && typeof replaced !== 'number') {
						throw new BuildsmithError(
							'UnsupportedFeature',
							`a rule replaced ${table}.${names[i]} with a non-text value`,
							{ stage: 'transform' }
						);
					}
					return ENCODER.encode(String(replaced)).length;
				});
				p = kept;
			}
			n++;
			totalRows++;

			const fat = sizes.findIndex(
				(b, i) =>
					b > maxValueBytes && typeof p[i] === 'string' && !pkNames.includes(names[i]!)
			);
			if (fat >= 0 && pkNames.length === 0) {
				throw new BuildsmithError(
					'UnsupportedFeature',
					`${table}.${names[fat]} is ${sizes[fat]} bytes and the table has no primary key to split it by`,
					{
						stage: 'transform',
						remedy: 'give the table a primary key, or raise maxValueBytes'
					}
				);
			}
			if (fat < 0) {
				inserts.push({ s: insert, p, b: sizes.reduce((a, b) => a + b, 0), ddl: false });
				continue;
			}

			const slices = sliceByCodePoints(p[fat] as string, maxValueBytes);
			splitValues++;
			splitStatements += slices.length - 1;
			inserts.push({
				s: insert,
				p: p.map((v, i) => (i === fat ? slices[0]! : v)),
				b: slices[0]!.length,
				ddl: false
			});
			const where = pkNames.map((k) => `${quote(k)} = ?`).join(' AND ');
			const pkValues = pkNames.map((k) => p[names.indexOf(k)] as PackedParam);
			const col = quote(names[fat]!);
			const append = `UPDATE ${quote(table)} SET ${col} = ${col} || ? WHERE ${where}`;
			for (let s = 1; s < slices.length; s++) {
				inserts.push({
					s: append,
					p: [slices[s]!, ...pkValues],
					b: slices[s]!.length,
					ddl: false
				});
			}
		}
		perTable[table] = n;
	}

	const statistics = rules.statistics === false ? [] : statisticStatements(read);

	const ordered: Pending[] = [
		...tableDdl.map((s) => ({ ...s, b: s.s.length, ddl: true })),
		...inserts,
		...laterDdl.map((s) => ({ ...s, b: s.s.length, ddl: true })),
		...statistics.map((s) => ({ ...s, b: s.s.length, ddl: false }))
	];

	const chunks = chunkStatements(ordered, { maxStatements, maxBytes, maxDdl });
	const files: BakedFile[] = [];
	const chunkMeta: {
		i: number;
		file: string;
		statements: number;
		bytes: number;
		sha256: string;
	}[] = [];
	for (let i = 0; i < chunks.length; i++) {
		const file = `${String(i).padStart(4, '0')}.json`;
		const text = JSON.stringify({ i, statements: chunks[i] });
		const body = ENCODER.encode(text);
		files.push({ path: file, bytes: body });
		chunkMeta.push({
			i,
			file,
			statements: chunks[i]!.length,
			bytes: text.length,
			sha256: digestHex(body).slice(0, 16)
		});
	}

	const createTables = ordered.filter((s) => s.ddl && /^CREATE\s+TABLE\b/i.test(s.s)).length;
	const ddlCount = ordered.filter((s) => s.ddl).length;
	const manifest = {
		version: 1,
		// a chunk set from another pack must fail the replay, not leave a partial site
		generation: digestHex(ENCODER.encode(JSON.stringify(chunkMeta))).slice(0, 16),
		...(options.sourceBytes === undefined ? {} : { sourceBytes: options.sourceBytes }),
		limits: { maxStatements, maxBytes },
		totals: {
			chunks: chunkMeta.length,
			statements: ordered.length,
			tableDdl: createTables,
			indexDdl: ddlCount - createTables,
			rowStatements: ordered.length - ddlCount,
			rows: totalRows,
			chunkBytes: chunkMeta.reduce((a, c) => a + c.bytes, 0)
		},
		creates,
		tables: perTable,
		notes: { ...rules.notes?.(), splitValues, splitStatements },
		chunks: chunkMeta
	};
	files.push({ path: 'manifest.json', bytes: ENCODER.encode(JSON.stringify(manifest)) });
	files.push(...(rules.files?.(read) ?? []));
	return files;
}

function digestHex(bytes: Uint8Array): string {
	const hash = createHasher('sha256');
	hash.update(bytes);
	return toHex(hash.digest());
}

function stripSemicolons(sql: string): string {
	return sql.replace(/;+\s*$/, '');
}

function quote(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

/** Encodes one column read as `typeof`, its value and its bytes, keeping the storage class. */
function encodeCell(
	type: string,
	value: SqlValue | undefined,
	blob: SqlValue | undefined,
	where: string
): Cell {
	if (type === 'null' || value === null || value === undefined) return { p: null, bytes: 1 };
	if (type === 'integer') {
		if (typeof value === 'bigint') {
			return value <= MAX_SAFE && value >= -MAX_SAFE
				? { p: Number(value), bytes: 8 }
				: { p: { $i: value.toString() }, bytes: 8 };
		}
		if (typeof value === 'number') return { p: value, bytes: 8 };
	}
	if (type === 'real' && typeof value === 'number') {
		// json has no infinity, so it would replay as null
		if (!Number.isFinite(value)) {
			throw new BuildsmithError('UnsupportedFeature', `${where} holds a non-finite real`, {
				stage: 'transform'
			});
		}
		return { p: value, bytes: 8 };
	}
	if (type === 'blob') {
		const raw = asBytes(blob ?? value, where);
		// always base64: a blob shipped as a string would replay as text
		return { p: { $b64: base64(raw) }, bytes: raw.length };
	}
	if (type === 'text') {
		const raw = asBytes(blob ?? value, where);
		try {
			return { p: STRICT_UTF8.decode(raw), bytes: raw.length };
		} catch (cause) {
			// base64 would silently drop the text storage class, so refuse
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${where} holds text that is not valid UTF-8`,
				{
					stage: 'transform',
					cause,
					remedy: 'store the column as a BLOB, or repair the bytes before packing'
				}
			);
		}
	}
	throw new BuildsmithError(
		'UnsupportedFeature',
		`${where} has an unencodable value of type ${type}`,
		{
			stage: 'transform'
		}
	);
}

function asBytes(v: SqlValue | undefined, where: string): Uint8Array {
	if (v instanceof Uint8Array) return v;
	throw new BuildsmithError('UnsupportedFeature', `${where} was read without its bytes`, {
		stage: 'transform'
	});
}

/** Standard base64 of bytes, for the tagged `$b64` form and for container rows. */
export function base64(bytes: Uint8Array): string {
	let bin = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(bin);
}

/**
 * Cuts a string into pieces of at most `maxBytes` UTF-8 bytes, never mid code point. The pieces are
 * joined with `col || ?`, which concatenates TEXT, so a split character would come back wrong
 * rather than visibly broken.
 */
function sliceByCodePoints(s: string, maxBytes: number): [string, ...string[]] {
	const perSlice = Math.max(1, Math.floor(maxBytes / 4));
	const out: string[] = [];
	let buf = '';
	let n = 0;
	for (const cp of s) {
		buf += cp;
		if (++n >= perSlice) {
			out.push(buf);
			buf = '';
			n = 0;
		}
	}
	if (buf) out.push(buf);
	return (out.length ? out : ['']) as [string, ...string[]];
}

/** `sqlite_stat1` as the statements that restore it, when the database carries it. */
function statisticStatements(read: SqlReader): PackedStatement[] {
	const has = read.query(
		"SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'"
	);
	if (has.length === 0) return [];
	const rows = read.query('SELECT tbl, idx, stat FROM sqlite_stat1 ORDER BY tbl, idx');
	if (rows.length === 0) return [];
	return [
		{ s: 'ANALYZE sqlite_master', p: [] },
		{ s: 'DELETE FROM sqlite_stat1', p: [] },
		...rows.map((r) => ({
			s: 'INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)',
			p: [text(r.tbl), text(r.idx), text(r.stat)]
		})),
		{ s: 'ANALYZE sqlite_master', p: [] }
	];
}

function text(v: SqlValue | undefined): PackedParam {
	if (v === null || v === undefined) return null;
	return v instanceof Uint8Array ? new TextDecoder().decode(v) : String(v);
}

/**
 * Three budgets, because chunk cost has three unrelated drivers: statement count for per-statement
 * overhead, bytes for the data written, and DDL count because an index build tracks the table, not
 * the statement's length.
 */
function chunkStatements(
	ordered: Pending[],
	limits: { maxStatements: number; maxBytes: number; maxDdl: number }
): PackedStatement[][] {
	const chunks: PackedStatement[][] = [];
	let current: PackedStatement[] = [];
	let bytes = 0;
	let ddl = 0;
	for (const st of ordered) {
		const full =
			current.length >= limits.maxStatements ||
			bytes + st.b > limits.maxBytes ||
			(st.ddl && ddl >= limits.maxDdl);
		if (current.length && full) {
			chunks.push(current);
			current = [];
			bytes = 0;
			ddl = 0;
		}
		current.push({ s: st.s, p: st.p });
		bytes += st.b;
		if (st.ddl) ddl++;
	}
	if (current.length) chunks.push(current);
	return chunks;
}
