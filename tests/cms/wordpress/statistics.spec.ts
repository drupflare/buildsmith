import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
	dropStat4,
	existingOptions,
	generate,
	installStatistics,
	loadInto,
	modelStatistics,
	prng,
	readStatistics,
	SHAPE,
	type StatRow,
	type StatsDatabase,
	UNREPRESENTATIVE
} from '../../../src/cms/wordpress/statistics';

/** node:sqlite as the handle the statistics run on; the consumer supplies the same shape in production. */
function handle(db: DatabaseSync): StatsDatabase {
	return {
		exec: (sql) => db.exec(sql),
		all: (sql, ...params) => db.prepare(sql).all(...(params as never[])) as never,
		prepare: (sql) => {
			const stmt = db.prepare(sql);
			return { run: (...params) => stmt.run(...(params as never[])) };
		}
	};
}

/** The columns of each table the loader writes, as a fresh WordPress schema without its keys. */
const SCHEMA = [
	'CREATE TABLE wp_users (ID INTEGER PRIMARY KEY, user_login TEXT, user_pass TEXT, user_nicename TEXT, user_email TEXT, user_registered TEXT, display_name TEXT)',
	'CREATE TABLE wp_usermeta (umeta_id INTEGER PRIMARY KEY, user_id INTEGER, meta_key TEXT, meta_value TEXT)',
	'CREATE TABLE wp_terms (term_id INTEGER PRIMARY KEY, name TEXT, slug TEXT)',
	'CREATE TABLE wp_term_taxonomy (term_taxonomy_id INTEGER PRIMARY KEY, term_id INTEGER, taxonomy TEXT, description TEXT, parent INTEGER, count INTEGER)',
	'CREATE TABLE wp_termmeta (meta_id INTEGER PRIMARY KEY, term_id INTEGER, meta_key TEXT, meta_value TEXT)',
	'CREATE TABLE wp_posts (ID INTEGER PRIMARY KEY, post_author INTEGER, post_date TEXT, post_date_gmt TEXT, post_content TEXT, post_title TEXT, post_excerpt TEXT, post_status TEXT, post_name TEXT, post_modified TEXT, post_modified_gmt TEXT, post_parent INTEGER, guid TEXT, menu_order INTEGER, post_type TEXT, post_mime_type TEXT, comment_count INTEGER, to_ping TEXT, pinged TEXT, post_content_filtered TEXT)',
	'CREATE TABLE wp_postmeta (meta_id INTEGER PRIMARY KEY, post_id INTEGER, meta_key TEXT, meta_value TEXT)',
	'CREATE TABLE wp_term_relationships (object_id INTEGER, term_taxonomy_id INTEGER, term_order INTEGER)',
	'CREATE TABLE wp_comments (comment_ID INTEGER PRIMARY KEY, comment_post_ID INTEGER, comment_author TEXT, comment_author_email TEXT, comment_date TEXT, comment_date_gmt TEXT, comment_content TEXT, comment_approved TEXT, comment_type TEXT, comment_parent INTEGER)',
	'CREATE TABLE wp_commentmeta (meta_id INTEGER PRIMARY KEY, comment_id INTEGER, meta_key TEXT, meta_value TEXT)',
	'CREATE TABLE wp_options (option_id INTEGER PRIMARY KEY, option_name TEXT, option_value TEXT, autoload TEXT)'
];

/** A scale small enough for a hermetic test; the shape's counts scale with it. */
const SCALE = 0.01;

function schemaDb(): DatabaseSync {
	const db = new DatabaseSync(':memory:');
	for (const sql of SCHEMA) db.exec(sql);
	return db;
}

describe('prng', () => {
	it('gives the same sequence for the same seed', () => {
		const a = prng(20_260_101);
		const b = prng(20_260_101);
		const first = [a(), a(), a()];
		expect([b(), b(), b()]).toEqual(first);
		expect(first.every((x) => x >= 0 && x < 1)).toBe(true);
	});
});

describe('generate', () => {
	it('yields rows whose width matches their columns, for every table it names', () => {
		const tables = new Set<string>();
		for (const batch of generate(SHAPE, 20_260_101, SCALE)) {
			tables.add(batch.table);
			for (const row of batch.rows) expect(row).toHaveLength(batch.columns.length);
		}
		expect([...tables].sort()).toEqual(
			[
				'wp_comments',
				'wp_commentmeta',
				'wp_options',
				'wp_postmeta',
				'wp_posts',
				'wp_term_relationships',
				'wp_term_taxonomy',
				'wp_termmeta',
				'wp_terms',
				'wp_usermeta',
				'wp_users'
			].sort()
		);
	});

	it('gives the same rows for the same seed and scale', () => {
		const digest = (seed: number) =>
			JSON.stringify([...generate(SHAPE, seed, SCALE)].map((b) => b.rows));
		expect(digest(7)).toBe(digest(7));
		expect(digest(7)).not.toBe(digest(8));
	});
});

describe('loadInto and modelStatistics', () => {
	it('loads the schema to the scaled shape', () => {
		const db = schemaDb();
		const handled = handle(db);

		loadInto(handled, SHAPE, 20_260_101, SCALE);

		const posts = db.prepare('SELECT count(*) AS n FROM wp_posts').get() as { n: number };
		const expected = [...generate(SHAPE, 20_260_101, SCALE)]
			.filter((b) => b.table === 'wp_posts')
			.reduce((sum, b) => sum + b.rows.length, 0);
		expect(posts.n).toBe(expected);
	});

	it('counts the options the database already holds', () => {
		const db = schemaDb();
		db.exec(
			"INSERT INTO wp_options (option_name, option_value, autoload) VALUES ('a', '1', 'yes')"
		);
		expect(existingOptions(handle(db))).toEqual({ options: 1, autoloaded: 1 });
	});

	it('returns statistics for the WordPress tables only and leaves out the unrepresentative index', () => {
		const schema = schemaDb();
		const rows = modelStatistics(handle(schema), () => handle(new DatabaseSync(':memory:')));

		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) {
			expect(row.tbl.startsWith('wp_')).toBe(true);
			expect(UNREPRESENTATIVE.has(row.idx ?? '')).toBe(false);
		}
	});
});

describe('installStatistics and readStatistics', () => {
	it('writes the rows into sqlite_stat1 and reads the same rows back', () => {
		const db = schemaDb();
		const rows: StatRow[] = [
			{ tbl: 'wp_posts', idx: null, stat: '200 10' },
			{ tbl: 'wp_postmeta', idx: 'wp_postmeta_post_id', stat: '1000 5' }
		];

		installStatistics(handle(db), rows);

		expect(readStatistics(handle(db))).toEqual(
			[...rows].sort((a, b) => (a.tbl + (a.idx ?? '')).localeCompare(b.tbl + (b.idx ?? '')))
		);
	});

	it('does nothing on an engine that has no sqlite_stat4', () => {
		const db = schemaDb();
		expect(() => dropStat4(handle(db))).not.toThrow();
		expect(db.prepare('SELECT count(*) AS n FROM wp_posts').get()).toEqual({ n: 0 });
	});
});

/** A schema that answers the entries it is given, for entries a real database would not hold. */
function schemaRows(
	rows: { type: string; name: string; tbl_name: string; sql: string }[]
): StatsDatabase {
	return {
		exec: () => undefined,
		all: () => rows as never,
		prepare: () => ({ run: () => undefined })
	};
}

describe('modelStatistics on a hostile schema', () => {
	const entry = (name: string, sql: string, type = 'table') => ({
		type,
		name,
		tbl_name: name,
		sql
	});

	it('refuses a second statement smuggled after a CREATE TABLE', () => {
		const schema = schemaRows([
			entry('wp_x', "CREATE TABLE wp_x (a INTEGER); ATTACH '/tmp/leak.db' AS leak")
		]);
		expect(() => modelStatistics(schema, () => handle(new DatabaseSync(':memory:')))).toThrow(
			/holds more than one statement/
		);
	});

	it('refuses a virtual table on a wp_ name', () => {
		const schema = schemaRows([entry('wp_v', 'CREATE VIRTUAL TABLE wp_v USING fts5(a)')]);
		expect(() => modelStatistics(schema, () => handle(new DatabaseSync(':memory:')))).toThrow(
			/virtual table wp_v is not supported/
		);
	});

	it('refuses a trigger on a wp_ name', () => {
		const schema = schemaRows([
			entry(
				'wp_trig',
				'CREATE TRIGGER wp_trig AFTER INSERT ON wp_posts BEGIN SELECT 1; END',
				'trigger'
			)
		]);
		expect(() => modelStatistics(schema, () => handle(new DatabaseSync(':memory:')))).toThrow(
			/wp_trig is a trigger/
		);
	});

	it('never runs an entry outside wp_', () => {
		const ran: string[] = [];
		const db = schemaDb();
		db.exec('CREATE TABLE evil (a)');
		const model = handle(new DatabaseSync(':memory:'));
		const spied: StatsDatabase = { ...model, exec: (sql) => (ran.push(sql), model.exec(sql)) };
		modelStatistics(handle(db), () => spied);
		expect(ran.some((sql) => sql.includes('evil'))).toBe(false);
	});
});
