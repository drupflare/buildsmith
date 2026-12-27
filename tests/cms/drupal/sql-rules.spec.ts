/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
	bakeSql,
	base64,
	type PackedParam,
	type SqlReader,
	type SqlValue
} from '../../../src/bake/sql';
import type { BakedFile } from '../../../src/bake/types';
import {
	drupalSqlRules,
	extensionFingerprint,
	wantsWithoutRowid
} from '../../../src/cms/drupal/sql-rules';

const DIGEST = '40bd85eab8b96a82';
const INSTALL = 'function drupflare_update_9001() {}\nfunction drupflare_update_9003() {}\n';
const NOOP = 'system_post_update_mark_installation_finished';

function reader(db: DatabaseSync): SqlReader {
	return {
		query(sql: string) {
			const st = db.prepare(sql);
			st.setReadBigInts(true);
			return st.all() as Record<string, SqlValue>[];
		}
	};
}

function text(files: BakedFile[], path: string): string {
	return new TextDecoder().decode(files.find((f) => f.path === path)!.bytes);
}

function statements(files: BakedFile[]): { s: string; p: PackedParam[] }[] {
	return files
		.filter((f) => /^\d{4}\.json$/.test(f.path))
		.flatMap((f) => JSON.parse(new TextDecoder().decode(f.bytes)).statements);
}

/** Replays the chunks the way the worker's migrator does and returns the target database. */
function replay(files: BakedFile[]): DatabaseSync {
	const target = new DatabaseSync(':memory:');
	const manifest = JSON.parse(text(files, 'manifest.json'));
	for (const meta of manifest.chunks) {
		for (const st of JSON.parse(text(files, meta.file)).statements) {
			target.prepare(st.s).run(...st.p.map(decode));
		}
	}
	return target;
}

function decode(v: PackedParam): SqlValue {
	if (v === null || typeof v !== 'object') return v;
	if ('$b64' in v) return Uint8Array.from(atob(v.$b64), (c) => c.charCodeAt(0));
	return v.$i;
}

const CORE = `
	CREATE TABLE watchdog (wid INTEGER PRIMARY KEY, message TEXT);
	INSERT INTO watchdog (message) VALUES ('old error');
	CREATE TABLE key_value (collection TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
		PRIMARY KEY (collection, name));
	INSERT INTO key_value VALUES
		('state', 'install_time', 'i:1786258127;'),
		('state', 'system.cron_last', 'i:1786258127;'),
		('state', 'system.cron_key', 's:7:"planted";'),
		('state', 'system.private_key', 's:7:"planted";'),
		('state', 'keep', 'i:5;'),
		('system.schema', 'drupflare', 'i:2;'),
		('post_update', 'existing_updates', 'a:1:{i:0;s:3:"foo";}');
	CREATE TABLE cache_bootstrap (cid VARCHAR(255) NOT NULL DEFAULT '', data BLOB NULL,
		expire INTEGER NOT NULL DEFAULT 0, created FLOAT NOT NULL DEFAULT 0,
		serialized INTEGER NOT NULL DEFAULT 0, tags TEXT NULL, checksum VARCHAR(255) NOT NULL,
		PRIMARY KEY (cid));
	CREATE TABLE node_field_data (nid INTEGER PRIMARY KEY, vid INTEGER, uid INTEGER,
		created INTEGER, type TEXT);
	CREATE INDEX node_field_data_node__vid ON node_field_data (vid);
	CREATE INDEX node_field_data_node_field__created ON node_field_data (created);
	CREATE INDEX node_field_data_type ON node_field_data (type);
	CREATE TABLE sessions (sid TEXT PRIMARY KEY, uid INTEGER, timestamp INTEGER, session BLOB);
	CREATE TABLE config (collection TEXT NOT NULL, name TEXT NOT NULL, data BLOB,
		PRIMARY KEY (collection, name));
	INSERT INTO config VALUES ('', 'core.extension', 'a:1:{s:4:"node";i:0;}');
	CREATE TABLE cache_container (cid VARCHAR(255) NOT NULL DEFAULT '', data BLOB NULL,
		expire INTEGER NOT NULL DEFAULT 0, created FLOAT NOT NULL DEFAULT 0,
		serialized INTEGER NOT NULL DEFAULT 0, tags TEXT NULL, checksum VARCHAR(255) NOT NULL,
		PRIMARY KEY (cid));
	INSERT INTO cache_container VALUES ('container', x'00ff', 5, 1.5, 1, 'tag', 'sum');
`;

const VARIANTS = `
	CREATE TABLE cfw_packed_container (modules TEXT NOT NULL, driver TEXT NOT NULL,
		cid TEXT NOT NULL, data BLOB, expire INTEGER NOT NULL, created FLOAT NOT NULL,
		serialized INTEGER NOT NULL, tags TEXT, checksum TEXT NOT NULL, PRIMARY KEY (modules));
	INSERT INTO cfw_packed_container VALUES ('1:abc', 'd', 'container', x'0001', 9, 2.5, 1, '', 'ck');
`;

function bake(setup: string, installSource = INSTALL) {
	const db = new DatabaseSync(':memory:');
	db.exec(setup);
	return bakeSql(reader(db), {
		rules: drupalSqlRules({ driverDigest: DIGEST, installSource })
	});
}

describe('drupalSqlRules', () => {
	it('ships no cron or private key, cached copy included', async () => {
		const files = await bake(
			`${CORE} INSERT INTO cache_bootstrap (cid, data, checksum) VALUES ('state', 'planted', 'x');`
		);

		expect(files.map((f) => new TextDecoder().decode(f.bytes)).join('')).not.toContain(
			'planted'
		);
	});

	it('drops the bake history: watchdog rows and the install clock, keeping other state', async () => {
		const files = await bake(CORE);
		const target = replay(files);
		expect(target.prepare('SELECT COUNT(*) AS n FROM watchdog').get()!.n).toBe(0);
		expect(
			target.prepare('SELECT name FROM key_value WHERE collection = ?').all('state')
		).toEqual([{ name: 'keep' }]);
		expect(JSON.parse(text(files, 'manifest.json')).creates).toContain('watchdog');
	});

	it('records the module updates as applied, but never lowers a higher value', async () => {
		const target = replay(await bake(CORE));
		expect(
			target.prepare("SELECT value FROM key_value WHERE name = 'drupflare'").get()!.value
		).toBe('i:9003;');
		const ahead = replay(await bake(CORE.replace("'i:2;'", "'i:99999;'")));
		expect(
			ahead.prepare("SELECT value FROM key_value WHERE name = 'drupflare'").get()!.value
		).toBe('i:99999;');
	});

	it('records the no-op core post-update, once', async () => {
		const target = replay(await bake(CORE));
		const value = target
			.prepare("SELECT value FROM key_value WHERE name = 'existing_updates'")
			.get()!.value as string;
		expect(value).toBe(`a:2:{i:0;s:3:"foo";i:1;s:${NOOP.length}:"${NOOP}";}`);
		const again = replay(await bake(CORE.replace(`a:1:{i:0;s:3:"foo";}`, value)));
		expect(
			again.prepare("SELECT value FROM key_value WHERE name = 'existing_updates'").get()!
				.value
		).toBe(value);
	});

	it('leaves out the node indexes nothing reads, and rewrites the Drupal collation', async () => {
		const files = await bake(CORE);
		const ddl = statements(files)
			.map((st) => st.s)
			.join('\n');
		expect(ddl).not.toContain('node_field_data_node__vid');
		expect(ddl).not.toContain('node_field_data_node_field__created');
		expect(ddl).toContain('node_field_data_type');
	});

	it('replaces NOCASE_UTF8 with NOCASE in the DDL it replays', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec(`${CORE}CREATE TABLE users (uid INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE);`);
		db.enableDefensive?.(false);
		db.exec('PRAGMA writable_schema=ON');
		db.exec(
			"UPDATE sqlite_master SET sql = replace(sql, 'NOCASE', 'NOCASE_UTF8') WHERE name = 'users'"
		);
		db.exec('PRAGMA writable_schema=OFF');
		const files = await bakeSql(reader(db), {
			rules: drupalSqlRules({ driverDigest: DIGEST, installSource: INSTALL })
		});
		const ddl = statements(files)
			.map((st) => st.s)
			.join('\n');
		expect(ddl).toContain('NOCASE');
		expect(ddl).not.toContain('NOCASE_UTF8');
		expect(JSON.parse(text(files, 'manifest.json')).notes.collationsRewritten).toBeGreaterThan(
			0
		);
	});

	it('synthesises the sessions table only when the database has none', async () => {
		const withSessions = await bake(CORE);
		expect(
			JSON.parse(text(withSessions, 'manifest.json')).creates.filter(
				(n: string) => n === 'sessions'
			)
		).toHaveLength(1);

		const without = await bake(CORE.replace(/CREATE TABLE sessions[^;]*;/, ''));
		const creates = JSON.parse(text(without, 'manifest.json')).creates as string[];
		expect(creates.filter((n) => n === 'sessions')).toHaveLength(1);
		expect(JSON.parse(text(without, 'manifest.json')).notes.sessionsSynthesised).toBe(true);
		expect(JSON.parse(text(withSessions, 'manifest.json')).notes.sessionsSynthesised).toBe(
			false
		);
		expect(
			statements(without).some((st) => st.s === 'CREATE INDEX sessions_uid ON sessions (uid)')
		).toBe(true);
		expect(
			replay(without).prepare("SELECT name FROM sqlite_master WHERE name = 'sessions'").get()!
				.name
		).toBe('sessions');
	});

	it('stores cache bins as WITHOUT ROWID and leaves other tables alone', async () => {
		const ddl = statements(await bake(CORE)).map((st) => st.s);
		expect(ddl.find((s) => s.startsWith('CREATE TABLE cache_bootstrap'))).toMatch(
			/WITHOUT ROWID$/
		);
		expect(ddl.find((s) => s.startsWith('CREATE TABLE key_value'))).not.toMatch(
			/WITHOUT ROWID/
		);
	});

	it('leaves the variant table out of the chunks and writes its containers beside them', async () => {
		const files = await bake(CORE + VARIANTS);
		const manifest = JSON.parse(text(files, 'manifest.json'));
		expect(manifest.creates).not.toContain('cfw_packed_container');
		expect(manifest.tables).not.toHaveProperty('cfw_packed_container');

		const container = JSON.parse(text(files, 'container.json'));
		const fingerprint = extensionFingerprint('a:1:{s:4:"node";i:0;}');
		expect(container.driver).toBe(DIGEST);
		expect(container.variants.map((v: { modules: string }) => v.modules)).toEqual([
			fingerprint,
			'1:abc'
		]);
		expect(container.variants[0].rows[0].data).toBe(base64(Uint8Array.from([0, 255])));
		expect(container.variants[1].rows[0].data).toBe(base64(Uint8Array.from([0, 1])));
	});

	it('writes an empty driver when no variant was baked', async () => {
		const container = JSON.parse(text(await bake(CORE), 'container.json'));
		expect(container.driver).toBe('');
		expect(container.variants).toHaveLength(1);
	});
});

describe('wantsWithoutRowid', () => {
	it.each([
		['cache_render', 'CREATE TABLE cache_render (cid TEXT PRIMARY KEY, data BLOB)', true],
		['cache_render', 'CREATE TABLE cache_render (id INTEGER PRIMARY KEY, data BLOB)', false],
		['cache_render', 'CREATE TABLE cache_render (id INTEGER PRIMARY KEY AUTOINCREMENT)', false],
		['cache_render', 'CREATE TABLE cache_render (cid TEXT PRIMARY KEY) WITHOUT ROWID', false],
		['node', 'CREATE TABLE node (cid TEXT PRIMARY KEY, data BLOB)', false]
	])('%s: %s -> %s', (name, ddl, want) => {
		expect(wantsWithoutRowid(name, ddl)).toBe(want);
	});
});

describe('extensionFingerprint', () => {
	it('matches the FNV-1a vector the runtime computes over the same text', () => {
		expect(extensionFingerprint('')).toBe('');
		expect(extensionFingerprint('a')).toBe('1:e40c292c');
	});
});
