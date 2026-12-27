import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { bakeSql, type PackedParam, type PackedStatement } from '../../../src/bake/sql';
import type { BakedFile } from '../../../src/bake/types';
import { wordpressSqlRules } from '../../../src/cms/wordpress/sql-rules';
import { openSqliteReader } from '../../../src/hosts/node/sqlite-reader';

const dec = new TextDecoder();

async function sourceDatabase(setup: string): Promise<Uint8Array> {
	const dir = await mkdtemp(join(tmpdir(), 'buildsmith-wp-sql-'));
	const path = join(dir, 'site.sqlite');
	const db = new DatabaseSync(path);
	db.exec(setup);
	db.close();
	const bytes = new Uint8Array(await readFile(path));
	await rm(dir, { recursive: true });
	return bytes;
}

const SETUP = `
CREATE TABLE wp_users (ID INTEGER PRIMARY KEY, user_login TEXT, user_pass TEXT, user_activation_key TEXT);
CREATE TABLE wp_usermeta (umeta_id INTEGER PRIMARY KEY, user_id INTEGER, meta_key TEXT, meta_value TEXT);
CREATE TABLE wp_options (option_id INTEGER PRIMARY KEY, option_name TEXT, option_value TEXT, autoload TEXT);
INSERT INTO wp_users VALUES (1, 'admin', '$wp$2y$10$planted-hash-value', 'planted-activation-key');
INSERT INTO wp_usermeta VALUES (1, 1, 'session_tokens', 'planted-session-value');
INSERT INTO wp_usermeta VALUES (2, 1, 'nickname', 'admin');
INSERT INTO wp_options VALUES (1, 'recovery_keys', 'planted-recovery-value', 'yes');
INSERT INTO wp_options VALUES (2, 'blogname', 'Kept Title', 'yes');
CREATE INDEX wp_users__login ON wp_users (user_login);
ANALYZE;
`;

/** Decodes the tagged forms the way the worker's replay does, then runs every chunk statement. */
function replay(chunks: BakedFile[]): DatabaseSync {
	const db = new DatabaseSync(':memory:');
	for (const chunk of chunks) {
		if (chunk.path.endsWith('manifest.json')) continue;
		const { statements } = JSON.parse(dec.decode(chunk.bytes)) as {
			statements: PackedStatement[];
		};
		for (const { s, p } of statements) db.prepare(s).run(...p.map(decodeParam));
	}
	return db;
}

function decodeParam(p: PackedParam): null | number | string | bigint | Uint8Array {
	if (p === null || typeof p !== 'object') return p;
	return '$b64' in p ? new Uint8Array(Buffer.from(p.$b64, 'base64')) : BigInt(p.$i);
}

async function bake(setup = SETUP) {
	const reader = await openSqliteReader(await sourceDatabase(setup));
	try {
		return await bakeSql(reader, { rules: wordpressSqlRules() });
	} finally {
		reader.close();
	}
}

describe('wordpressSqlRules', () => {
	it('blanks the password hash and activation key of every user', () => {
		const rules = wordpressSqlRules();

		expect(
			rules.row!(
				'wp_users',
				['ID', 'user_login', 'user_pass', 'user_activation_key'],
				[1, 'admin', '$wp$2y$10$planted-hash-value', 'planted-activation-key']
			)
		).toEqual([1, 'admin', '!', '']);
	});

	it('uses the table prefix it is given', () => {
		const rules = wordpressSqlRules({ prefix: 'site2_' });

		expect(rules.row!('site2_users', ['user_pass'], ['planted'])).toEqual(['!']);
		expect(rules.row!('wp_users', ['user_pass'], ['planted'])).toEqual(['planted']);
	});

	it('leaves out session and recovery credential rows and keeps the rest', () => {
		const rules = wordpressSqlRules();

		expect(
			rules.row!(
				'wp_usermeta',
				['umeta_id', 'user_id', 'meta_key', 'meta_value'],
				[1, 1, 'session_tokens', 'planted']
			)
		).toBeNull();
		expect(
			rules.row!(
				'wp_options',
				['option_id', 'option_name', 'option_value', 'autoload'],
				[1, 'recovery_keys', 'planted', 'yes']
			)
		).toBeNull();
		const nickname = ['umeta_id', 'user_id', 'meta_key', 'meta_value'];
		expect(rules.row!('wp_usermeta', nickname, [2, 1, 'nickname', 'admin'])).toEqual([
			2,
			1,
			'nickname',
			'admin'
		]);
	});
});

describe('bakeSql with wordpressSqlRules', () => {
	it('ships no planted hash, session or recovery value in any chunk', async () => {
		const chunks = await bake();
		const text = chunks.map((c) => dec.decode(c.bytes)).join('\n');

		for (const planted of [
			'planted-hash-value',
			'planted-activation-key',
			'planted-session-value',
			'planted-recovery-value'
		]) {
			expect(text).not.toContain(planted);
		}
	});

	it('replays the kept rows with the blanked credential', async () => {
		const db = replay(await bake());

		expect(db.prepare('SELECT user_pass, user_activation_key FROM wp_users').get()).toEqual({
			user_pass: '!',
			user_activation_key: ''
		});
		expect(db.prepare('SELECT meta_key FROM wp_usermeta ORDER BY umeta_id').all()).toEqual([
			{ meta_key: 'nickname' }
		]);
		expect(db.prepare('SELECT option_value FROM wp_options WHERE option_id = 2').get()).toEqual(
			{
				option_value: 'Kept Title'
			}
		);
	});
});
