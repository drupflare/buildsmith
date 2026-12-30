import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
	bakeSql,
	type PackedStatement,
	type SqlReader,
	type SqlValue,
	UNUSABLE_PASSWORD
} from '../../../src/bake/sql';
import { joomlaSqlRules } from '../../../src/cms/joomla/sql-rules';

const PLANTED_HASH = '$2y$10$planted-password-hash';

function seeded(): DatabaseSync {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE jos_users (id INTEGER PRIMARY KEY, username TEXT, password TEXT, activation TEXT);
		CREATE TABLE jos_session (session_id TEXT PRIMARY KEY, data TEXT);
		CREATE TABLE jos_extensions (
			extension_id INTEGER PRIMARY KEY, type TEXT, folder TEXT, element TEXT, enabled INTEGER
		);
		CREATE TABLE jos_content (id INTEGER PRIMARY KEY, title TEXT);
		INSERT INTO jos_users VALUES (42, 'admin', '${PLANTED_HASH}', 'planted-key');
		INSERT INTO jos_session VALUES ('planted-session', 'x');
		INSERT INTO jos_extensions VALUES
			(1, 'plugin', 'content', 'finder', 1),
			(2, 'plugin', 'content', 'emailcloak', 1),
			(3, 'component', 'content', 'finder', 1);
		INSERT INTO jos_content VALUES (1, 'kept');
	`);
	return db;
}

async function replay(files: { path: string; bytes: Uint8Array }[]): Promise<DatabaseSync> {
	const dec = new TextDecoder();
	const chunks = files
		.filter((f) => /^\d{4}\.json$/.test(f.path))
		.sort((a, b) => a.path.localeCompare(b.path));
	const out = new DatabaseSync(':memory:');
	for (const chunk of chunks) {
		const body = JSON.parse(dec.decode(chunk.bytes)) as { statements: PackedStatement[] };
		for (const st of body.statements) out.prepare(st.s).run(...(st.p as never[]));
	}
	return out;
}

async function bakeWith(db: DatabaseSync) {
	const reader: SqlReader = {
		query: (sql) => db.prepare(sql).all() as Record<string, SqlValue>[]
	};
	return bakeSql(reader, { rules: joomlaSqlRules() });
}

describe('joomlaSqlRules', () => {
	it('blanks the administrator password hash and activation key', async () => {
		const out = await replay(await bakeWith(seeded()));

		const row = out.prepare('SELECT password, activation FROM jos_users').get() as {
			password: string;
			activation: string;
		};
		expect(row.password).toBe(UNUSABLE_PASSWORD);
		expect(row.activation).toBe('');
	});

	it('ships no session rows', async () => {
		const out = await replay(await bakeWith(seeded()));

		expect(out.prepare('SELECT COUNT(*) AS n FROM jos_session').get()).toEqual({ n: 0 });
	});

	it('disables the content finder plugin and leaves other extensions as they were', async () => {
		const out = await replay(await bakeWith(seeded()));

		const enabled = out
			.prepare('SELECT extension_id AS id, enabled FROM jos_extensions ORDER BY extension_id')
			.all();
		expect(enabled).toEqual([
			{ id: 1, enabled: 0 },
			{ id: 2, enabled: 1 },
			{ id: 3, enabled: 1 }
		]);
	});

	it('ships the finder flag as the number 0, the value the worker pack ships', async () => {
		const files = await bakeWith(seeded());
		const dec = new TextDecoder();
		const statements = files
			.filter((f) => /^\d{4}\.json$/.test(f.path))
			.flatMap(
				(f) =>
					(JSON.parse(dec.decode(f.bytes)) as { statements: PackedStatement[] })
						.statements
			);
		const finder = statements.find((st) => st.s.includes('jos_extensions') && st.p[0] === 1);

		expect(finder?.p[4]).toBe(0);
	});

	it('keeps content and the other tables unchanged', async () => {
		const out = await replay(await bakeWith(seeded()));

		expect(out.prepare('SELECT title FROM jos_content').all()).toEqual([{ title: 'kept' }]);
	});

	it('keeps the planted hash out of every chunk', async () => {
		const files = await bakeWith(seeded());
		const text = files.map((f) => new TextDecoder().decode(f.bytes)).join('\n');

		expect(text).not.toContain(PLANTED_HASH);
		expect(text).not.toContain('planted-session');
	});
});
