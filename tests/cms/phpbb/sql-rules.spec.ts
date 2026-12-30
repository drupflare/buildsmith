import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
	bakeSql,
	type PackedStatement,
	type SqlReader,
	type SqlValue,
	UNUSABLE_PASSWORD
} from '../../../src/bake/sql';
import { phpbbSqlRules } from '../../../src/cms/phpbb/sql-rules';

const PLANTED_HASH = '$2y$10$planted-password-hash';
const PLANTED_SECRETS = [
	'planted-form-salt',
	'planted-actkey',
	'planted-newpasswd',
	'planted-confirm-key',
	'planted-avatar-salt',
	'planted-plupload-salt',
	'planted-rand-seed',
	'planted-smtp-password',
	'planted-recaptcha-secret'
];

function seeded(): DatabaseSync {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE phpbb_users (
			user_id INTEGER PRIMARY KEY, username TEXT, user_password TEXT,
			user_form_salt TEXT, user_actkey TEXT, user_newpasswd TEXT, user_last_confirm_key TEXT
		);
		CREATE TABLE phpbb_config (config_name TEXT PRIMARY KEY, config_value TEXT, is_dynamic INTEGER);
		CREATE TABLE phpbb_sessions (session_id TEXT PRIMARY KEY, session_user_id INTEGER);
		CREATE TABLE phpbb_sessions_keys (key_id TEXT PRIMARY KEY, user_id INTEGER);
		CREATE TABLE phpbb_confirm (confirm_id TEXT PRIMARY KEY, code TEXT);
		CREATE TABLE phpbb_forums (forum_id INTEGER PRIMARY KEY, forum_name TEXT);
		INSERT INTO phpbb_users VALUES (2, 'admin', '${PLANTED_HASH}',
			'planted-form-salt', 'planted-actkey', 'planted-newpasswd', 'planted-confirm-key');
		INSERT INTO phpbb_config VALUES
			('avatar_salt', 'planted-avatar-salt', 0),
			('plupload_salt', 'planted-plupload-salt', 0),
			('rand_seed', 'planted-rand-seed', 0),
			('smtp_password', 'planted-smtp-password', 0),
			('recaptcha_v3_secret', 'planted-recaptcha-secret', 0),
			('sitename', 'kept', 0);
		INSERT INTO phpbb_sessions VALUES ('planted-session', 2);
		INSERT INTO phpbb_sessions_keys VALUES ('planted-key', 2);
		INSERT INTO phpbb_confirm VALUES ('planted-confirm', 'ABCDE');
		INSERT INTO phpbb_forums VALUES (1, 'kept');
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
	return bakeSql(reader, { rules: phpbbSqlRules() });
}

describe('phpbbSqlRules', () => {
	it('replaces the administrator password hash', async () => {
		const out = await replay(await bakeWith(seeded()));
		const row = out.prepare('SELECT user_password FROM phpbb_users').get() as {
			user_password: string;
		};
		expect(row.user_password).toBe(UNUSABLE_PASSWORD);
		expect(JSON.stringify(out.prepare('SELECT * FROM phpbb_users').all())).not.toContain(
			PLANTED_HASH
		);
	});

	it('ships the session, key and confirm tables empty and keeps the rest', async () => {
		const out = await replay(await bakeWith(seeded()));
		for (const table of ['phpbb_sessions', 'phpbb_sessions_keys', 'phpbb_confirm']) {
			expect(
				(out.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
			).toBe(0);
		}
		expect(out.prepare('SELECT forum_name FROM phpbb_forums').get()).toEqual({
			forum_name: 'kept'
		});
		expect(
			out
				.prepare("SELECT config_value FROM phpbb_config WHERE config_name = 'sitename'")
				.get()
		).toEqual({ config_value: 'kept' });
	});

	it('leaves no seeded secret in any chunk', async () => {
		const files = await bakeWith(seeded());
		const text = files.map((f) => new TextDecoder().decode(f.bytes)).join('\n');
		for (const secret of [...PLANTED_SECRETS, PLANTED_HASH]) {
			expect(text, secret).not.toContain(secret);
		}
	});
});
