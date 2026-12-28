/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { countRows } from '../../src/cms/drupal/export';
import { digestOf } from '../../src/core/hash';
import { openDbExporter, sqliteDbExporter } from '../../src/storage/sqlite-dump';

const encoder = new TextEncoder();

async function exportFile(file: string) {
	const body = new Uint8Array(readFileSync(file));
	return sqliteDbExporter().dump({
		path: 'site.sqlite',
		digest: digestOf('sha256', body),
		bytes: async () => body
	});
}

/** Reads a dump to text and counts the chunks it came in. */
async function drain(body: ReadableStream<Uint8Array> | Uint8Array) {
	if (body instanceof Uint8Array) return { text: new TextDecoder().decode(body), chunks: 1 };
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let text = '';
	let chunks = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks++;
		text += decoder.decode(value, { stream: true });
	}
	return { text: text + decoder.decode(), chunks };
}

describe('sqliteDbExporter', () => {
	it('refuses bytes that are not a sqlite database', async () => {
		const bytes = encoder.encode(
			'this is not a sqlite file at all, just text padding'.repeat(20)
		);
		await expect(
			sqliteDbExporter().dump({
				path: 'x',
				digest: digestOf('sha256', bytes),
				bytes: async () => bytes
			})
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});
});

describe('a dump restores into Durable Object SQLite', () => {
	const long = (seed: string, n: number) => seed.repeat(Math.ceil(n / seed.length)).slice(0, n);
	const rows: [string, string, unknown[][]][] = [
		[
			'CREATE TABLE key_value (collection TEXT, name TEXT, value BLOB, PRIMARY KEY (collection, name))',
			'key_value',
			[
				['a', 'short', new Uint8Array([1, 2, 3])],
				['a', 'long', new Uint8Array(150_000).map((_, i) => i % 251)],
				['a', "quote'd", new TextEncoder().encode(long("it's ", 120_000))]
			]
		],
		[
			'CREATE TABLE node (nid INTEGER PRIMARY KEY, body TEXT, extra TEXT)',
			'node',
			[[7, long('é"\'\n\0 ', 90_000), long('x', 80_000)]]
		],
		[
			'CREATE TABLE pairs (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID',
			'pairs',
			[['one', long('wide ', 130_000)]]
		]
	];
	const fill = () => {
		const db = new DatabaseSync(':memory:');
		for (const [sql, table, values] of rows) {
			db.exec(sql);
			for (const row of values) {
				db.prepare(`INSERT INTO ${table} VALUES(${row.map(() => '?').join(',')})`).run(
					...(row as string[])
				);
			}
		}
		return db;
	};
	const contents = (db: DatabaseSync) =>
		rows.map(([, table]) => {
			const columns = db
				.prepare(`SELECT name FROM pragma_table_info('${table}')`)
				.all()
				.map((c) => `hex(${c.name}) AS ${c.name}, typeof(${c.name}) AS t_${c.name}`);
			return db.prepare(`SELECT ${columns.join(',')} FROM ${table} ORDER BY 1, 3`).all();
		});

	it('keeps every statement under 100,000 bytes and every value byte for byte', async () => {
		const source = fill();
		const dump = await openDbExporter({
			exec: (query) => ({ toArray: () => source.prepare(query).all() })
		}).dump();
		const { text } = await drain(dump);
		// no statement here holds a semicolon at the end of a line inside a literal
		for (const statement of text.split(';\n')) {
			expect(new TextEncoder().encode(statement).byteLength).toBeLessThanOrEqual(100_000);
		}
		const loaded = new DatabaseSync(':memory:');
		loaded.exec(text);
		expect(contents(loaded)).toEqual(contents(source));
	});
});

const hasSqlite = spawnSync('sqlite3', ['-version']).status === 0;
const MAX_BUFFER = 64 * 1024 * 1024;

describe.skipIf(!hasSqlite)('sqliteDbExporter against sqlite3 .dump', () => {
	const makeDb = (sql: string): string => {
		const file = join(mkdtempSync(join(tmpdir(), 'buildsmith-sqlitedump-')), 'site.sqlite');
		// some builds of the CLI start in defensive mode, which blocks the tampered fixtures
		const input = `.dbconfig defensive off\n${sql}`;
		const made = spawnSync('sqlite3', [file], { input, encoding: 'utf8' });
		expect(made.stderr).toBe('');
		expect(made.status).toBe(0);
		return file;
	};
	const dumpOf = (file: string): string =>
		spawnSync('sqlite3', [file, '.dump'], { encoding: 'utf8', maxBuffer: MAX_BUFFER }).stdout;
	const loadInto = (dump: string): string => {
		const file = join(mkdtempSync(join(tmpdir(), 'buildsmith-sqliteload-')), 'loaded.sqlite');
		const loaded = spawnSync('sqlite3', [file], { input: dump, encoding: 'utf8' });
		expect(loaded.stderr).toBe('');
		expect(loaded.status).toBe(0);
		return file;
	};
	/** Exports a file, loads the dump, and checks it dumps the same as the original. */
	const roundTrip = async (file: string) => {
		const out = await drain(await exportFile(file));
		expect(dumpOf(loadInto(out.text))).toBe(dumpOf(file));
		expect(countRows(encoder.encode(out.text))).toBe(countRows(encoder.encode(dumpOf(file))));
		return out;
	};

	it('dumps an open database the same way, without the tables its host owns', async () => {
		const { DatabaseSync } = await import('node:sqlite');
		const schema = `
			CREATE TABLE "odd name" (id INTEGER PRIMARY KEY, label TEXT, amount REAL, payload BLOB);
			CREATE TABLE auto (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, up AS (upper(name)));
			CREATE INDEX auto_name ON auto(name);
			CREATE TRIGGER auto_ins AFTER INSERT ON "odd name" BEGIN SELECT 1; END;
			INSERT INTO "odd name" VALUES (1, 'it''s' || char(10) || 'two lines', 2.5, X'00FF');
			INSERT INTO "odd name" VALUES (2, 'nul' || char(0) || 'byte', 3.0, NULL);
			INSERT INTO auto(name) VALUES ('a'), ('b');
			DELETE FROM auto WHERE name = 'b';
		`;
		const file = makeDb(
			`${schema} CREATE TABLE buildsmith_blobs (digest TEXT); INSERT INTO buildsmith_blobs VALUES ('x');
			CREATE TABLE _cf_KV (k TEXT);`
		);
		const open = new DatabaseSync(file);
		const exporter = openDbExporter({
			exec: (query) => ({
				toArray: () => open.prepare(query).all() as Record<string, unknown>[]
			})
		});
		expect(exporter.live).toBe(true);
		const { text } = await drain(await exporter.dump());
		open.close();
		expect(dumpOf(loadInto(text))).toBe(dumpOf(makeDb(schema)));
	});

	it('loads to the same schema and rows as sqlite3 .dump', async () => {
		const file = makeDb(`
			CREATE TABLE "odd name" (id INTEGER PRIMARY KEY, label TEXT, amount REAL, payload BLOB, note TEXT);
			CREATE TABLE plain (a, b, c);
			CREATE TABLE strict_key (k TEXT PRIMARY KEY, v INTEGER) WITHOUT ROWID;
			CREATE TABLE auto (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
			CREATE INDEX plain_a ON plain(a);
			CREATE VIEW plain_view AS SELECT a, b FROM plain;
			CREATE TRIGGER plain_ins AFTER INSERT ON strict_key BEGIN SELECT 1; END;
			INSERT INTO "odd name" VALUES (1, 'it''s a ''quote''', 0.1, X'00FF10', 'line one' || char(10) || 'INSERT INTO fake VALUES(9)');
			INSERT INTO "odd name" VALUES (2, CAST(X'780079' AS TEXT), 1e300, NULL, '');
			INSERT INTO "odd name" VALUES (3, 'unicode ' || char(252, 38634), -0.0, X'', NULL);
			INSERT INTO "odd name" VALUES (4, NULL, 9223372036854775807, X'DEADBEEF', 'tab	here');
			INSERT INTO "odd name" VALUES (5, 'nul' || char(0) || 'byte', 1e999, X'00', NULL);
			INSERT INTO "odd name" VALUES (6, CAST(X'ff41' AS TEXT), -1e999, NULL, 'bom' || char(65279));
			INSERT INTO "odd name" VALUES (-9223372036854775808, 'min', 0.1 + 0.2, NULL, NULL);
			INSERT INTO plain VALUES (1, 2.5, 'z'), (1, NULL, 'z'), (NULL, 'b', X'01'), (2.0, 2, 'two');
			INSERT INTO strict_key VALUES ('k1', 5), ('k2', -1);
			INSERT INTO auto(name) VALUES ('a'), ('b');
			DELETE FROM auto WHERE name = 'b';
		`);
		const { text, chunks } = await roundTrip(file);
		expect(chunks).toBe(1);
		expect(text).toMatch(/^PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n/);
	});

	it('keeps the key order of a WITHOUT ROWID table whose key is not the first column', async () => {
		const file = makeDb(`
			CREATE TABLE kv (v TEXT, n INTEGER, k TEXT, extra BLOB, PRIMARY KEY (k, n)) WITHOUT ROWID;
			INSERT INTO kv VALUES ('one', 2, 'b', X'01'), ('two', 1, 'b', NULL), ('three', 9, 'a', 'z');
			CREATE TABLE gen_key (a TEXT, b INTEGER, c TEXT, PRIMARY KEY (c, b)) WITHOUT ROWID;
			INSERT INTO gen_key VALUES ('x', 7, 'q'), ('y', 3, 'q');
		`);
		await roundTrip(file);
	});

	it('skips generated columns and reads a column added with a default', async () => {
		const file = makeDb(`
			CREATE TABLE gen (id INTEGER PRIMARY KEY, a TEXT, b AS (upper(a)) STORED, c AS (a || '!') VIRTUAL);
			INSERT INTO gen(id, a) VALUES (1, 'q'), (2, 'r');
			CREATE TABLE old (id INTEGER PRIMARY KEY, name TEXT);
			INSERT INTO old(name) VALUES ('a'), ('b');
			ALTER TABLE old ADD COLUMN flag INTEGER DEFAULT 7;
			ALTER TABLE old ADD COLUMN label TEXT DEFAULT 'x''y';
			INSERT INTO old(name, flag, label) VALUES ('c', 1, 'z');
		`);
		await roundTrip(file);
	});

	it('reads overflow payloads larger than several pages', async () => {
		const file = makeDb(`
			PRAGMA page_size=512;
			CREATE TABLE big (id INTEGER PRIMARY KEY, body TEXT, blob BLOB);
			INSERT INTO big VALUES (1, printf('%09000d', 1), zeroblob(5000));
			INSERT INTO big VALUES (2, 'short', X'00');
			INSERT INTO big VALUES (3, printf('%04000d', 3), zeroblob(3));
		`);
		await roundTrip(file);
	});

	it.each([512, 4096, 65536])(
		'reads a %i byte page size with a multi-level table',
		async (size) => {
			const file = makeDb(`
			PRAGMA page_size=${size};
			CREATE TABLE mixed (id INTEGER PRIMARY KEY, body TEXT, blob BLOB);
			CREATE INDEX mixed_body ON mixed(body);
			WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3000)
			INSERT INTO mixed SELECT x,
				CASE WHEN x % 100 = 0 THEN printf('%06000d', x) ELSE printf('%0120d', x) END,
				zeroblob(x % 5)
			FROM c;
		`);
			await roundTrip(file);
		}
	);

	it('splits a large table into chunks that load back in order', async () => {
		const file = makeDb(`
			PRAGMA page_size=4096;
			CREATE TABLE big (id INTEGER PRIMARY KEY, pad TEXT);
			WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 50000)
			INSERT INTO big SELECT x, printf('%080d', x) FROM c;
		`);
		const { text, chunks } = await roundTrip(file);
		expect(chunks).toBeGreaterThan(1);
		expect(countRows(encoder.encode(text))).toBe(50000);
	});

	it('keeps every sequence counter when tables follow sqlite_sequence in the schema', async () => {
		// sqlite_sequence is created with the first AUTOINCREMENT table, so later ones come after it
		await roundTrip(
			makeDb(`
				CREATE TABLE a (id INTEGER PRIMARY KEY AUTOINCREMENT, v);
				CREATE TABLE b (id INTEGER PRIMARY KEY AUTOINCREMENT, v);
				CREATE TABLE c (id INTEGER PRIMARY KEY AUTOINCREMENT, v);
				INSERT INTO a (v) VALUES (1), (2);
				INSERT INTO b (v) VALUES (1), (2), (3);
				DELETE FROM b WHERE id > 1;
				INSERT INTO c (v) VALUES (1);
				DELETE FROM c;
			`)
		);
	});

	it('reads a WAL-mode database whose changes are checkpointed into the file', async () => {
		const file = makeDb(`
			PRAGMA journal_mode=WAL;
			CREATE TABLE t (x);
			INSERT INTO t VALUES (1);
		`);
		const { text } = await drain(await exportFile(file));
		expect(text).toContain('INSERT INTO "t" VALUES(1)');
	});

	it('refuses a database that stores text as UTF-16', async () => {
		const file = makeDb(`
			PRAGMA encoding='UTF-16';
			CREATE TABLE t (x);
			INSERT INTO t VALUES ('a');
		`);
		await expect(exportFile(file)).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});

	it('refuses a database with a virtual table', async () => {
		const file = makeDb(`
			CREATE VIRTUAL TABLE docs USING fts5(body);
			INSERT INTO docs VALUES ('hello');
		`);
		await expect(exportFile(file)).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});

	it.each([
		['with a comment inside', 't', "CREATE/**/VIRTUAL TABLE t USING zipfile('x')"],
		['behind a leading comment', 't', "/* a */ CREATE VIRTUAL TABLE t USING zipfile('x')"],
		['listed as a view', 'vw', "CREATE/**/VIRTUAL TABLE vw USING zipfile('x')"]
	])('refuses a virtual table %s', async (_label, name, sql) => {
		await expect(exportFile(tampered(name, sql))).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
	});

	// the schema sql is copied into the dump, so an entry that holds more than one statement is refused
	const schemaBase = `
		CREATE TABLE t (x DEFAULT 'a;b' /* ; */, y CHECK (y > 0));
		CREATE TABLE victim (z);
		CREATE INDEX ti ON t (x);
		CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END;
		CREATE VIEW vw AS SELECT x FROM t;
		INSERT INTO t (x, y) VALUES ('p', 1);
	`;
	const tampered = (name: string, sql: string) =>
		makeDb(`
			${schemaBase}
			PRAGMA writable_schema=ON;
			UPDATE sqlite_schema SET sql = CAST(X'${Buffer.from(sql, 'utf8').toString('hex')}' AS TEXT) WHERE name = '${name}';
		`);

	it('refuses a table listed twice', async () => {
		const file = makeDb(`
			${schemaBase}
			PRAGMA writable_schema=ON;
			INSERT INTO sqlite_schema SELECT * FROM sqlite_schema WHERE name = 't';
		`);
		await expect(exportFile(file)).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('accepts schema sql with semicolons inside strings, comments and trigger bodies', async () => {
		await roundTrip(makeDb(schemaBase));
	});

	it('accepts a trigger with CASE expressions, and columns named begin and case', async () => {
		await roundTrip(
			makeDb(`
				CREATE TABLE t ("begin", "case", y);
				CREATE TRIGGER tr AFTER INSERT ON t WHEN CASE WHEN 1 THEN 1 END BEGIN
					UPDATE t SET y = CASE WHEN new.y IS NULL THEN 0 END;
					SELECT 1;
				END;
				INSERT INTO t VALUES (1, 2, 3);
			`)
		);
	});

	it.each([
		['a second statement', 't', 'CREATE TABLE t (x); DROP TABLE victim'],
		['a dot command on a new line', 't', 'CREATE TABLE t (x)\n.shell touch /tmp/x'],
		['a statement that is not CREATE', 't', 'DROP TABLE t'],
		['an unterminated quote', 't', "CREATE TABLE t (x DEFAULT 'open)"],
		['a NUL byte before a second statement', 't', 'CREATE TABLE t (x)\0; DROP TABLE victim'],
		[
			'a semicolon inside parentheses',
			't',
			'CREATE TABLE t (x DEFAULT (1; DROP TABLE victim))'
		],
		['a second statement after an index', 'ti', 'CREATE INDEX ti ON t (x); DROP TABLE victim'],
		[
			'a second statement after a view',
			'vw',
			'CREATE VIEW vw AS SELECT x FROM t; DROP TABLE victim'
		],
		[
			'a statement after a trigger END',
			'tr',
			'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END; DROP TABLE victim'
		],
		[
			'a trigger body that never ends',
			'tr',
			'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; DROP TABLE victim;'
		],
		[
			'BEGIN and END as table names around a second statement',
			't',
			'CREATE TABLE BEGIN(x); DROP TABLE victim; CREATE TABLE END(x)'
		],
		[
			'CASE and END as table names around a second statement',
			't',
			'CREATE TABLE CASE(x); DROP TABLE victim; CREATE TABLE END(x)'
		],
		[
			'a trigger named BEGIN with statements after its body',
			'tr',
			'CREATE TRIGGER BEGIN AFTER INSERT ON t BEGIN SELECT 1; END; DROP TABLE victim; CREATE TABLE END(x)'
		],
		[
			'a bind parameter that hides a quote',
			'vw',
			'CREATE VIEW vw AS SELECT $a("); DROP TABLE victim; --")'
		],
		['CREATE TABLE AS', 't', 'CREATE TABLE t AS SELECT 1'],
		['a view listed as a trigger', 'tr', 'CREATE VIEW tr AS SELECT 1'],
		[
			'UNIQUE in front of a trigger',
			'tr',
			'CREATE UNIQUE TRIGGER tr x BEGIN SELECT 1;\nDROP TABLE victim;\nEND'
		],
		['TEMP in front of a view', 'vw', 'CREATE TEMP VIEW vw AS SELECT 1'],
		[
			'a byte order mark before END',
			'tr',
			'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; \ufeffEND; DROP TABLE victim; END'
		],
		[
			'a line that only says go',
			'vw',
			'CREATE VIEW vw AS SELECT x FROM t\ngo\nDROP TABLE victim'
		],
		[
			'a line that only holds a slash',
			'vw',
			'CREATE VIEW vw AS SELECT x FROM t\n / -- end\nDROP TABLE victim'
		],
		[
			'a vertical tab before go',
			'vw',
			'CREATE VIEW vw AS SELECT x FROM t\n\u000bgo\nDROP TABLE victim'
		],
		[
			'a vertical tab after go',
			'vw',
			'CREATE VIEW vw AS SELECT x FROM t\ngo\u000b\nDROP TABLE victim'
		],
		[
			'a vertical tab before a slash',
			'vw',
			'CREATE VIEW vw AS SELECT x FROM t\n\u000b/\nDROP TABLE victim'
		]
	])('refuses a schema entry with %s', async (_label, name, sql) => {
		await expect(exportFile(tampered(name, sql))).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
	});

	it.each([
		['an index', 'ti', 'CREATE INDEX ti ON t (x) -- tail'],
		['a table', 't', 'CREATE TABLE t (x, y CHECK (y > 0)) -- tail']
	])('keeps %s that ends in a line comment apart from what follows', async (_l, name, sql) => {
		const { text } = await drain(await exportFile(tampered(name, sql)));
		const loaded = loadInto(text);
		const names = spawnSync(
			'sqlite3',
			[loaded, 'SELECT name FROM sqlite_schema ORDER BY name'],
			{
				encoding: 'utf8'
			}
		).stdout.split('\n');
		expect(names).toEqual(expect.arrayContaining(['t', 'victim', 'ti', 'tr', 'vw']));
	});

	it.each([
		['holds a control character', "CAST(X'74007831' AS TEXT)"],
		['is not the table its statement creates', "'victim2'"]
	])('refuses a table whose name %s', async (_label, value) => {
		const file = makeDb(`
			${schemaBase}
			PRAGMA writable_schema=ON;
			UPDATE sqlite_schema SET name = ${value} WHERE name = 't';
		`);
		await expect(exportFile(file)).rejects.toMatchObject({ code: 'PolicyDenied' });
	});
});
