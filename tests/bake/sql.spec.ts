/// <reference types="node" />
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { bakeSql, type PackedParam, type SqlReader, type SqlValue } from '../../src/bake/sql';
import { BuildsmithError } from '../../src/core/errors';

function source(setup: string): DatabaseSync {
	const db = new DatabaseSync(':memory:');
	db.exec(setup);
	return db;
}

function reader(db: DatabaseSync): SqlReader {
	return {
		query(sql: string) {
			const st = db.prepare(sql);
			st.setReadBigInts(true);
			return st.all() as Record<string, SqlValue>[];
		}
	};
}

/** Mirrors the worker's replay: decode each param, run each statement in order, check the chunk index. */
function replay(files: { path: string; bytes: Uint8Array }[]): DatabaseSync {
	const text = (path: string) =>
		new TextDecoder().decode(files.find((f) => f.path === path)!.bytes);
	const manifest = JSON.parse(text('manifest.json'));
	const target = new DatabaseSync(':memory:');
	manifest.chunks.forEach((meta: { file: string }, index: number) => {
		const chunk = JSON.parse(text(meta.file));
		expect(chunk.i).toBe(index);
		for (const st of chunk.statements) {
			target.prepare(st.s).run(...st.p.map(decode));
		}
	});
	return target;
}

function decode(v: PackedParam): SqlValue {
	if (v === null || typeof v !== 'object') return v;
	if ('$b64' in v) return Uint8Array.from(atob(v.$b64), (c) => c.charCodeAt(0));
	return v.$i;
}

/** Every table as typed cells, rows sorted, so two databases compare by storage class and bytes. */
function snapshot(db: DatabaseSync): string[] {
	const tables = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
		)
		.all()
		.map((r) => String(r.name));
	return tables.map((t) => {
		const cols = db
			.prepare(`PRAGMA table_info("${t}")`)
			.all()
			.map((c) => String(c.name));
		const sel = cols
			.map((c, i) => `typeof("${c}") AS t${i}, CAST("${c}" AS BLOB) AS b${i}`)
			.join(', ');
		const rows = db
			.prepare(`SELECT ${sel} FROM "${t}"`)
			.all()
			.map((r) =>
				cols
					.map((_, i) => {
						const bytes = r[`b${i}`];
						const hex =
							bytes === null ? '' : Buffer.from(bytes as Uint8Array).toString('hex');
						return `${r[`t${i}`]}:${hex}`;
					})
					.join('|')
			)
			.sort();
		return `${t}\n${rows.join('\n')}`;
	});
}

const SPLIT_TEXT = '\u00e9'.repeat(3000) + '\u{1F600}'.repeat(700) + 'z'.repeat(400);

describe('bakeSql', () => {
	it('round trips every storage class, including NUL, BOM, bigint and a blob that is valid UTF-8', async () => {
		const src = source(
			'CREATE TABLE t (id INTEGER PRIMARY KEY, i INTEGER, r REAL, x TEXT, b BLOB, n);'
		);
		const insert = src.prepare('INSERT INTO t (id, i, r, x, b, n) VALUES (?, ?, ?, ?, ?, ?)');
		insert.run(1, 42, 1.5, 'h\u00e9llo', Uint8Array.from([0, 255]), null);
		insert.run(2, 9007199254740993n, 2.0, 'a\0b', Buffer.from('abc'), 'z');
		insert.run(3, -9007199254740993n, -0.25, '\uFEFFbom', Buffer.from('0a0d', 'hex'), 7);
		expect(snapshot(replay(await bakeSql(reader(src))))).toEqual(snapshot(src));
	});

	it('splits a value over the cap into bounded appends and replays it whole', async () => {
		const src = source('CREATE TABLE docs (id TEXT PRIMARY KEY, body TEXT);');
		src.prepare('INSERT INTO docs VALUES (?, ?)').run('a', SPLIT_TEXT);
		const out = await bakeSql(reader(src), { maxValueBytes: 1024 });
		const statements = JSON.parse(
			new TextDecoder().decode(out.find((f) => f.path === '0000.json')!.bytes)
		).statements as { s: string; p: PackedParam[] }[];
		const appends = statements.filter((st) => st.s.includes('|| ?'));
		expect(appends.length).toBeGreaterThan(1);
		for (const st of appends)
			expect(new TextEncoder().encode(String(st.p[0])).length).toBeLessThanOrEqual(1024);
		expect(snapshot(replay(out))).toEqual(snapshot(src));
	});

	it('keeps text held in a blob column as text, however large', async () => {
		const value = `a:1:{s:4:"\0x";s:1:"y";}${'z'.repeat(200_000)}`;
		const db = source('CREATE TABLE key_value (name TEXT PRIMARY KEY, value BLOB)');
		db.prepare('INSERT INTO key_value VALUES (?, ?)').run('c', value);
		const files = await bakeSql(reader(db), { maxValueBytes: 1000 });
		const copy = replay(files);
		const row = copy.prepare('SELECT typeof(value) AS t, value FROM key_value').get() as {
			t: string;
			value: string;
		};
		expect(row.t).toBe('text');
		expect(row.value).toBe(value);
	});

	it('ships a text value in a blob column as a string, the storage class the source holds', async () => {
		const db = source('CREATE TABLE key_value (name TEXT PRIMARY KEY, value BLOB)');
		db.prepare('INSERT INTO key_value VALUES (?, ?)').run('drupflare', 'i:11001;');
		const files = await bakeSql(reader(db));
		const chunk = JSON.parse(
			new TextDecoder().decode(files.find((f) => f.path === '0000.json')!.bytes)
		) as { statements: { s: string; p: PackedParam[] }[] };
		const insert = chunk.statements.find((st) => st.s.startsWith('INSERT INTO "key_value"'))!;
		expect(insert.p).toEqual(['drupflare', 'i:11001;']);
	});

	it('reports the manifest fields the worker replay reads, and the split it made', async () => {
		const src = source('CREATE TABLE docs (id TEXT PRIMARY KEY, body TEXT);');
		src.prepare('INSERT INTO docs VALUES (?, ?)').run('a', SPLIT_TEXT);
		const files = await bakeSql(reader(src), {
			maxValueBytes: 1024,
			maxBytes: 4096,
			sourceBytes: 12345,
			rules: { notes: () => ({ collationsRewritten: 2, sessionsSynthesised: true }) }
		});
		const manifest = JSON.parse(
			new TextDecoder().decode(files.find((f) => f.path === 'manifest.json')!.bytes)
		);
		const { totals, notes } = manifest;
		expect(manifest.sourceBytes).toBe(12345);
		expect(manifest.limits).toEqual({ maxStatements: 200, maxBytes: 4096 });
		expect(totals.tableDdl + totals.rowStatements + totals.indexDdl).toBe(totals.statements);
		expect(totals.tableDdl).toBe(1);
		expect(totals.rows + notes.splitStatements).toBe(totals.rowStatements);
		expect(notes.splitValues).toBe(1);
		expect(notes.splitStatements).toBeGreaterThan(0);
		expect(totals.chunkBytes).toBe(
			manifest.chunks.reduce((a: number, c: { bytes: number }) => a + c.bytes, 0)
		);
		expect(notes.collationsRewritten).toBe(2);
		expect(notes.sessionsSynthesised).toBe(true);
	});

	it('refuses an oversized value in a table with no primary key', async () => {
		const src = source('CREATE TABLE loose (body TEXT);');
		src.prepare('INSERT INTO loose VALUES (?)').run('x'.repeat(2000));
		await expect(bakeSql(reader(src), { maxValueBytes: 1024 })).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
	});

	it('refuses text that is not valid UTF-8 instead of shipping it as base64', async () => {
		const src = source('CREATE TABLE raw (id INTEGER PRIMARY KEY, v TEXT);');
		src.prepare('INSERT INTO raw (id, v) VALUES (1, ?)').run(Uint8Array.from([0xff, 0x41]));
		src.exec("UPDATE raw SET v = CAST(x'ff41' AS TEXT)");
		await expect(bakeSql(reader(src))).rejects.toBeInstanceOf(BuildsmithError);
	});

	it('refuses a real that JSON cannot carry', async () => {
		const src = source('CREATE TABLE f (r REAL); INSERT INTO f VALUES (1e999);');
		await expect(bakeSql(reader(src))).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});

	it('keeps every chunk inside the statement, byte and DDL budgets', async () => {
		const src = source(
			'CREATE TABLE n (id INTEGER PRIMARY KEY, v TEXT);' +
				'CREATE INDEX n_v1 ON n (v); CREATE INDEX n_v2 ON n (id, v); CREATE INDEX n_v3 ON n (v, id);'
		);
		const insert = src.prepare('INSERT INTO n VALUES (?, ?)');
		for (let i = 0; i < 40; i++) insert.run(i, 'row ' + i);
		const out = await bakeSql(reader(src), {
			maxStatements: 5,
			maxBytes: 200,
			maxDdlStatements: 1
		});
		const manifest = JSON.parse(
			new TextDecoder().decode(out.find((f) => f.path === 'manifest.json')!.bytes)
		);
		expect(manifest.totals.chunks).toBe(manifest.chunks.length);
		for (const meta of manifest.chunks) {
			expect(meta.statements).toBeLessThanOrEqual(5);
		}
		const first = JSON.parse(
			new TextDecoder().decode(out.find((f) => f.path === '0000.json')!.bytes)
		);
		expect(
			first.statements.filter((st: { s: string }) => st.s.startsWith('CREATE')).length
		).toBe(1);
		expect(snapshot(replay(out))).toEqual(snapshot(src));
	});

	it('creates tables first, copies rows, then adds indexes', async () => {
		const src = source(
			'CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE b (id INTEGER PRIMARY KEY);' +
				"CREATE INDEX a_v ON a (v); INSERT INTO a VALUES (1, 'x');"
		);
		const out = await bakeSql(reader(src));
		const all = out
			.filter((f) => /^\d{4}\.json$/.test(f.path))
			.flatMap(
				(f) => JSON.parse(new TextDecoder().decode(f.bytes)).statements as { s: string }[]
			)
			.map((st) => st.s);
		const lastTable = all.reduce((last, s, i) => (s.startsWith('CREATE TABLE') ? i : last), -1);
		const firstInsert = all.findIndex((s) => s.startsWith('INSERT'));
		const firstIndex = all.findIndex((s) => s.startsWith('CREATE INDEX'));
		expect(lastTable).toBeLessThan(firstInsert);
		expect(firstInsert).toBeLessThan(firstIndex);
	});

	it('gives the same generation for the same input and a new one when a row changes', async () => {
		const make = (value: string) => {
			const src = source('CREATE TABLE k (id INTEGER PRIMARY KEY, v TEXT);');
			src.prepare('INSERT INTO k VALUES (1, ?)').run(value);
			return src;
		};
		const gen = async (db: DatabaseSync) =>
			JSON.parse(
				new TextDecoder().decode(
					(await bakeSql(reader(db))).find((f) => f.path === 'manifest.json')!.bytes
				)
			).generation;
		expect(await gen(make('a'))).toBe(await gen(make('a')));
		expect(await gen(make('a'))).not.toBe(await gen(make('b')));
	});

	it('names each chunk by its sha256 and the generation by the chunk list, as the worker pack does', async () => {
		const src = source('CREATE TABLE k (id INTEGER PRIMARY KEY, v TEXT);');
		src.prepare('INSERT INTO k VALUES (1, ?)').run('a');
		const files = await bakeSql(reader(src));
		const manifest = JSON.parse(
			new TextDecoder().decode(files.find((f) => f.path === 'manifest.json')!.bytes)
		);
		const hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
		for (const chunk of manifest.chunks) {
			const body = files.find((f) => f.path === chunk.file)!.bytes;
			expect(chunk.sha256).toBe(hex(body).slice(0, 16));
		}
		expect(manifest.generation).toBe(
			hex(new TextEncoder().encode(JSON.stringify(manifest.chunks))).slice(0, 16)
		);
	});

	it('replays sqlite_stat1 unless the rules turn it off', async () => {
		const src = source(
			'CREATE TABLE s (id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX s_v ON s (v);' +
				"INSERT INTO s VALUES (1, 'a'), (2, 'b'); ANALYZE;"
		);
		const on = await bakeSql(reader(src));
		const statements = on.flatMap((f) =>
			/^\d{4}\.json$/.test(f.path)
				? JSON.parse(new TextDecoder().decode(f.bytes)).statements
				: []
		) as { s: string }[];
		expect(statements.some((st) => st.s === 'DELETE FROM sqlite_stat1')).toBe(true);
		expect(
			replay(on).prepare('SELECT COUNT(*) AS n FROM sqlite_stat1').get()!.n
		).toBeGreaterThan(0);

		const off = await bakeSql(reader(src), { rules: { statistics: false } });
		const offStatements = off.flatMap((f) =>
			/^\d{4}\.json$/.test(f.path)
				? JSON.parse(new TextDecoder().decode(f.bytes)).statements
				: []
		) as { s: string }[];
		expect(offStatements.some((st) => st.s.includes('sqlite_stat1'))).toBe(false);
	});

	it('applies the rule hooks to schema, rows and extra files', async () => {
		const src = source(
			'CREATE TABLE keep (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE drop_me (id INTEGER);' +
				"INSERT INTO keep VALUES (1, 'a'), (2, 'b'); INSERT INTO drop_me VALUES (1);"
		);
		const out = await bakeSql(reader(src), {
			rules: {
				schema: (o) => (o.name === 'drop_me' ? null : o.sql),
				row: (table, _cols, values) => (values[0] === 2 ? null : values)
			}
		});
		const target = replay(out);
		expect(
			target.prepare("SELECT name FROM sqlite_master WHERE name = 'drop_me'").all()
		).toHaveLength(0);
		expect(target.prepare('SELECT id FROM keep').all()).toEqual([{ id: 1 }]);
		expect(out.some((f) => f.path === 'manifest.json')).toBe(true);
	});

	it('reads a table whose column carries a collation the host does not have', async () => {
		const src = source(
			"CREATE TABLE users (uid INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE); CREATE INDEX users_name ON users (name); INSERT INTO users (name) VALUES ('a'), ('B');"
		);
		src.enableDefensive?.(false);
		src.exec('PRAGMA writable_schema=ON');
		src.exec(
			"UPDATE sqlite_master SET sql = replace(sql, 'NOCASE', 'NOCASE_UTF8') WHERE sql LIKE '%NOCASE%'"
		);
		src.exec('PRAGMA writable_schema=OFF');
		const out = await bakeSql(reader(src), {
			rules: { schema: (o) => o.sql.replaceAll('NOCASE_UTF8', 'NOCASE') }
		});
		const target = replay(out);
		expect(target.prepare('SELECT COUNT(*) AS n FROM users').get()!.n).toBe(2);
		expect(target.prepare('SELECT name FROM users ORDER BY uid').all()).toEqual([
			{ name: 'a' },
			{ name: 'B' }
		]);
	});
});
