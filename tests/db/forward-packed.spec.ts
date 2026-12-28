/// <reference path="../../node_modules/@drupflare/durabledb/src/engine-modules.d.ts" />
import { SiteDurableObject } from '@drupflare/durabledb/do-sqlite';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
	applyWrites,
	collectWrites,
	DRUPAL_FORWARD_RULES,
	startCapture,
	type ForwardRules,
	type ForwardStorage,
	type LaneWrites
} from '../../src/db/forward';

class NativeSql {
	constructor(readonly db: DatabaseSync) {}
	exec(sql: string, ...bindings: unknown[]) {
		const stmt = this.db.prepare(sql);
		const args = bindings.map((b) =>
			b instanceof ArrayBuffer ? new Uint8Array(b) : b
		) as SQLInputValue[];
		const names = stmt.columns().map((c) => c.name);
		if (names.length > 0) {
			stmt.setReturnArrays(true);
			stmt.setReadBigInts(true);
			const raw = (stmt.all(...args) as unknown as unknown[][]).map((row) =>
				row.map((v) =>
					v instanceof Uint8Array
						? v.slice().buffer
						: typeof v === 'bigint'
							? Number(v)
							: v
				)
			);
			const rows = raw.map((row) =>
				Object.fromEntries(names.map((name, i) => [name, row[i]]))
			);
			return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
		}
		const info = stmt.run(...args);
		return { toArray: () => [], rowsRead: 0, rowsWritten: Number(info.changes) };
	}
}

class NativeStorage {
	readonly sql: NativeSql;
	depth = 0;
	constructor(readonly db: DatabaseSync) {
		this.sql = new NativeSql(db);
	}
	transactionSync<T>(fn: () => T): T {
		const outer = this.depth === 0;
		const name = `t_${this.depth}`;
		this.db.exec(outer ? 'BEGIN' : `SAVEPOINT ${name}`);
		this.depth++;
		try {
			const out = fn();
			this.db.exec(outer ? 'COMMIT' : `RELEASE ${name}`);
			return out;
		} catch (e) {
			this.db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
			throw e;
		} finally {
			this.depth--;
		}
	}
	sync(): Promise<void> {
		return Promise.resolve();
	}
}

type Site = ForwardStorage & {
	sql: any;
	run: (q: string, ...b: unknown[]) => Record<string, unknown>[];
};

const CORE_EXTENSION = {
	base: 'a:4:{s:5:"_core";a:1:{s:19:"default_config_hash";s:3:"abc";}s:6:"module";a:3:{s:4:"node";i:0;s:6:"system";i:0;s:5:"views";i:10;}s:5:"theme";a:1:{s:5:"stark";i:0;}s:7:"profile";s:7:"minimal";}',
	a: 'a:4:{s:5:"_core";a:1:{s:19:"default_config_hash";s:3:"abc";}s:6:"module";a:5:{s:6:"ctools";i:0;s:4:"node";i:0;s:6:"system";i:0;s:8:"pathauto";i:1;s:5:"views";i:10;}s:5:"theme";a:2:{s:5:"stark";i:0;s:5:"claro";i:0;}s:7:"profile";s:7:"minimal";}',
	b: 'a:4:{s:5:"_core";a:1:{s:19:"default_config_hash";s:3:"abc";}s:6:"module";a:5:{s:5:"early";i:-5;s:4:"node";i:0;s:6:"system";i:0;s:7:"zz_last";i:0;s:5:"views";i:10;}s:5:"theme";a:2:{s:5:"stark";i:0;s:7:"olivero";i:0;}s:7:"profile";s:7:"minimal";}',
	both: 'a:4:{s:5:"_core";a:1:{s:19:"default_config_hash";s:3:"abc";}s:6:"module";a:7:{s:5:"early";i:-5;s:6:"ctools";i:0;s:4:"node";i:0;s:6:"system";i:0;s:7:"zz_last";i:0;s:8:"pathauto";i:1;s:5:"views";i:10;}s:5:"theme";a:3:{s:5:"stark";i:0;s:5:"claro";i:0;s:7:"olivero";i:0;}s:7:"profile";s:7:"minimal";}'
};

const list = (...names: string[]) =>
	`a:${names.length}:{${names.map((name, i) => `i:${i};s:${name.length}:"${name}";`).join('')}}`;

// the Drupal shape the install writes to: serial tables, a counter table, caches, and the rows that merge
async function site(packed: boolean): Promise<Site> {
	const storage = new NativeStorage(new DatabaseSync(':memory:'));
	let sql: any = storage.sql;
	let transactionSync = <T>(work: () => T) => storage.transactionSync(work);
	if (packed) {
		const obj = new SiteDurableObject(
			{ storage } as unknown as DurableObjectState,
			{
				ASSETS: {} as Fetcher,
				DURABLEDB_FRAGMENT: '1',
				DURABLEDB_STORE: 'capsules'
			} as never
		);
		await obj.fragment!.ready();
		sql = obj.ctx.storage.sql;
		transactionSync = <T>(work: () => T) => obj.ctx.storage.transactionSync(work);
	}
	const run = (query: string, ...bindings: unknown[]) => sql.exec(query, ...bindings).toArray();
	for (const statement of [
		'CREATE TABLE config (collection TEXT, name TEXT, data BLOB, PRIMARY KEY (collection, name))',
		'CREATE TABLE key_value (collection TEXT, name TEXT, value BLOB, PRIMARY KEY (collection, name))',
		'CREATE TABLE cachetags (tag TEXT PRIMARY KEY, invalidations INTEGER)',
		'CREATE TABLE cache_config (cid TEXT PRIMARY KEY, data BLOB)',
		'CREATE TABLE semaphore (name TEXT PRIMARY KEY, value TEXT)',
		'CREATE TABLE router (name TEXT PRIMARY KEY, path TEXT)',
		'CREATE TABLE sequences (value INTEGER PRIMARY KEY AUTOINCREMENT)',
		'CREATE TABLE node (nid INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, body BLOB)',
		'CREATE TABLE alias (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT UNIQUE)',
		'CREATE INDEX node_title ON node (title)',
		"INSERT INTO config VALUES ('', 'core.extension', ?)",
		"INSERT INTO config VALUES ('', 'system.site', 'site')",
		"INSERT INTO key_value VALUES ('post_update', 'existing_updates', ?)",
		"INSERT INTO key_value VALUES ('system.schema', 'system', 'i:11000;')",
		"INSERT INTO cachetags VALUES ('rendered', 4)",
		"INSERT INTO cache_config VALUES ('core.extension', 'stale')",
		'INSERT INTO sequences VALUES (7)',
		"INSERT INTO node (title) VALUES ('front')",
		"INSERT INTO alias (path) VALUES ('/front')"
	]) {
		const bindings: unknown[] = [];
		if (statement.includes("'core.extension', ?")) bindings.push(CORE_EXTENSION.base);
		if (statement.includes("'existing_updates', ?"))
			bindings.push(list('system_post_update_one'));
		run(statement, ...bindings);
	}
	return { sql, run, transactionSync } as unknown as Site;
}

const RULES: ForwardRules = DRUPAL_FORWARD_RULES;

async function lane(number: number, batch: (of: Site) => void, of?: Site): Promise<LaneWrites> {
	const target = of ?? (await site(true));
	startCapture(target.sql, { lane: number, rules: RULES });
	batch(target);
	return structuredClone(collectWrites(target.sql, RULES));
}

function contents(of: Site, without: string[] = []) {
	const tables = of.run(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_\\_bsf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' ORDER BY name"
	);
	return Object.fromEntries(
		tables.map(({ name }) => [
			name as string,
			of
				.run(`SELECT * FROM "${name}"`)
				.map((row) =>
					JSON.stringify(
						Object.fromEntries(
							Object.entries(row).filter(([c]) => !without.includes(c))
						)
					)
				)
				.sort()
		])
	);
}

function install(module: string, merged: string) {
	return (of: Site) =>
		of.transactionSync(() => {
			of.run(
				`CREATE TABLE ${module}_data (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT, raw BLOB)`
			);
			of.run(`CREATE INDEX ${module}_label ON ${module}_data (label)`);
			of.run(
				`INSERT INTO ${module}_data (label, raw) VALUES (?, ?)`,
				module,
				new Uint8Array([0, 255, 7]).buffer
			);
			of.run(
				'INSERT INTO config VALUES (?, ?, ?)',
				'',
				`${module}.settings`,
				`s:1:"${module[0]}";`
			);
			of.run(
				"UPDATE config SET data = ? WHERE collection = '' AND name = 'core.extension'",
				merged
			);
			of.run('INSERT INTO node (title) VALUES (?)', `${module} page`);
			of.run('INSERT INTO alias (path) VALUES (?)', `/${module}`);
			of.run('UPDATE sequences SET value = value + 1');
			of.run("UPDATE cachetags SET invalidations = invalidations + 1 WHERE tag = 'rendered'");
			of.run('INSERT INTO cachetags VALUES (?, 1)', `${module}_tag`);
			of.run('INSERT OR REPLACE INTO cache_config VALUES (?, ?)', module, 'cached');
			of.run('INSERT INTO router VALUES (?, ?)', `${module}.page`, `/${module}`);
			of.run('INSERT INTO semaphore VALUES (?, ?)', module, 'lock');
			of.run('DELETE FROM semaphore WHERE name = ?', module);
		});
}

const alpha = install('alpha', CORE_EXTENSION.a);
const beta = install('beta', CORE_EXTENSION.b);

// ids and counters come from the lane's range; caches and the router are the primary's to rebuild
const comparable = (of: Site) => {
	const all = contents(of, ['nid', 'id']);
	delete all.cache_config;
	delete all.router;
	delete all.sequences;
	return all;
};

describe('single lane on a packed store', () => {
	it('gives the same LaneWrites as plain tables', async () => {
		const p = await site(true);
		const q = await site(false);
		startCapture(p.sql, { lane: 1, rules: RULES });
		alpha(p);
		const onPacked = structuredClone(collectWrites(p.sql, RULES));
		startCapture(q.sql, { lane: 1, rules: RULES });
		alpha(q);
		const onPlain = structuredClone(collectWrites(q.sql, RULES));
		expect(onPacked).toEqual(onPlain);
	});

	it('applies a packed lane to a plain primary', async () => {
		const primary = await site(false);
		applyWrites(primary, await lane(1, alpha), RULES);
		const sequential = await site(false);
		alpha(sequential);
		expect(comparable(primary)).toEqual(comparable(sequential));
	});

	it('carries a new table and an added column on a packed primary', async () => {
		const change = (of: Site) => {
			of.run('CREATE TABLE fresh (k TEXT PRIMARY KEY, v TEXT)');
			of.run("INSERT INTO fresh VALUES ('a', 'b')");
			of.run('ALTER TABLE alias ADD COLUMN weight INTEGER NOT NULL DEFAULT 0');
		};
		const primary = await site(true);
		applyWrites(primary, await lane(1, change), RULES);
		const sequential = await site(false);
		change(sequential);
		expect(comparable(primary)).toEqual(comparable(sequential));
	});
});

describe('drupal forwarding on a packed store', () => {
	it('gives what running the two batches one after the other gives', async () => {
		const primary = await site(true);
		const first = await lane(1, alpha);
		const second = await lane(2, beta);
		applyWrites(primary, first, RULES);
		applyWrites(primary, second, RULES);

		const sequential = await site(false);
		alpha(sequential);
		beta(sequential);
		sequential.run(
			"UPDATE config SET data = ? WHERE collection = '' AND name = 'core.extension'",
			CORE_EXTENSION.both
		);

		const comparable = (of: Site) => {
			const all = contents(of, ['nid', 'id']);
			delete all.cache_config;
			delete all.router;
			delete all.sequences;
			return all;
		};
		expect(comparable(primary)).toEqual(comparable(sequential));
		expect(primary.run("SELECT data FROM config WHERE name = 'core.extension'")).toEqual([
			{ data: CORE_EXTENSION.both }
		]);
		expect(contents(primary).cache_config).toEqual([]);
		expect(contents(primary).router).toEqual([]);
	});

	it('mints serial ids in separate ranges and keeps the primary past them', async () => {
		const batch = (of: Site) => {
			of.run('INSERT INTO node (title) VALUES (?)', 'kept');
			of.run('INSERT INTO node (title) VALUES (?)', 'deleted again');
			of.run("DELETE FROM node WHERE title = 'deleted again'");
		};
		const primary = await site(true);
		applyWrites(primary, await lane(2, batch), RULES);
		applyWrites(
			primary,
			await lane(1, (of) => of.run('INSERT INTO node (title) VALUES (?)', 'other')),
			RULES
		);
		expect(primary.run('SELECT nid, title FROM node ORDER BY nid')).toEqual([
			{ nid: 1, title: 'front' },
			{ nid: 1_000_002, title: 'other' },
			{ nid: 2_000_002, title: 'kept' }
		]);
		primary.run('INSERT INTO node (title) VALUES (?)', 'next');
		expect(primary.run("SELECT nid FROM node WHERE title = 'next'")).toEqual([
			{ nid: 2_000_004 }
		]);
	});

	it('refuses the second lane when both wrote the same unique alias', async () => {
		const primary = await site(true);
		applyWrites(
			primary,
			await lane(1, (of) => of.run("INSERT INTO alias (path) VALUES ('/taken')")),
			RULES
		);
		const second = await lane(2, (of) => of.run("INSERT INTO alias (path) VALUES ('/taken')"));
		let found: { table: string }[] = [];
		try {
			applyWrites(primary, second, RULES);
		} catch (error) {
			found = (error as { detail: { conflicts: { table: string }[] } }).detail.conflicts;
		}
		expect(found.map((c) => c.table)).toEqual(['alias']);
	});

	it('refuses a row both lanes wrote and applies nothing of the second', async () => {
		const primary = await site(true);
		const both = (module: string) => (of: Site) => {
			of.run(`CREATE TABLE ${module} (id INTEGER PRIMARY KEY)`);
			of.run('INSERT INTO node (title) VALUES (?)', module);
			of.run("UPDATE config SET data = ? WHERE name = 'system.site'", module);
		};
		applyWrites(primary, await lane(1, both('one')), RULES);
		const before = contents(primary);
		let code = '';
		try {
			applyWrites(primary, await lane(2, both('two')), RULES);
		} catch (error) {
			code = (error as { code: string }).code;
		}
		expect(code).toBe('Conflict');
		expect(contents(primary)).toEqual(before);
	});

	it('merges cache tag counters from two lanes like running them in turn', async () => {
		const bump = (of: Site) => {
			of.run("UPDATE cachetags SET invalidations = invalidations + 1 WHERE tag = 'rendered'");
		};
		const primary = await site(true);
		applyWrites(primary, await lane(1, bump), RULES);
		applyWrites(primary, await lane(2, bump), RULES);
		expect(primary.run("SELECT invalidations FROM cachetags WHERE tag = 'rendered'")).toEqual([
			{ invalidations: 6 }
		]);
	});
});

describe('the paths a lane can take on a packed store', () => {
	// the same batch on packed and on plain tables has to report the same writes
	const same = async (batch: (of: Site) => void) => {
		const [packed, plain] = [await site(true), await site(false)];
		startCapture(packed.sql, { lane: 1, rules: RULES });
		batch(packed);
		startCapture(plain.sql, { lane: 1, rules: RULES });
		batch(plain);
		const writes = structuredClone(collectWrites(packed.sql, RULES));
		expect(writes).toEqual(structuredClone(collectWrites(plain.sql, RULES)));
		return writes;
	};
	const rows = (writes: LaneWrites, table: string) =>
		writes.tables.find((found) => found.table === table)?.rows ?? [];

	it('sees a row that REPLACE and an upsert took from a unique column', async () => {
		const writes = await same((of) => {
			of.run("INSERT OR REPLACE INTO alias (path) VALUES ('/front')");
			of.run(
				"INSERT INTO alias (path) VALUES ('/front') ON CONFLICT(path) DO UPDATE SET path = '/moved'"
			);
		});
		expect(rows(writes, 'alias').length).toBeGreaterThan(0);
		const primary = await site(true);
		applyWrites(primary, writes, RULES);
		expect(primary.run('SELECT path FROM alias')).toEqual([{ path: '/moved' }]);
	});

	it('leaves out the rows the primary writes again', async () => {
		const writes = await same((of) => {
			of.run("INSERT INTO key_value VALUES ('hook_data', 'hook_list', 'a:0:{}')");
			of.run("INSERT INTO key_value VALUES ('state', 'kept', 'i:1;')");
		});
		expect(rows(writes, 'key_value').map((row) => row.after!.name)).toEqual(['kept']);
	});

	it('carries wide integers that fit, and refuses the ones that do not', async () => {
		await same((of) => of.run("INSERT INTO key_value VALUES ('n', 'big', 1099511627776)"));
		const wide = await site(true);
		startCapture(wide.sql, { lane: 1, rules: RULES });
		wide.run("INSERT INTO key_value VALUES ('n', 'wider', 9007199254740993)");
		expect(() => collectWrites(wide.sql, RULES)).toThrow();
	});
});

describe('native tables beside packed ones', () => {
	it('captures a cfw_ table, keyed and keyless, without a trigger across engines', async () => {
		const of = await site(true);
		of.run('CREATE TABLE cfw_file (uri TEXT PRIMARY KEY, size INTEGER)');
		of.run('CREATE TABLE cfw_log (line TEXT)');
		startCapture(of.sql, { lane: 1, rules: RULES });
		of.run("INSERT INTO cfw_file VALUES ('public://a', 3)");
		of.run("INSERT INTO node (title) VALUES ('beside')");
		const writes = structuredClone(collectWrites(of.sql, RULES));
		expect(writes.tables.map((t) => t.table).sort()).toEqual(['cfw_file', 'node']);
		of.run("INSERT INTO cfw_log VALUES ('x')");
		expect(() => collectWrites(of.sql, RULES)).toThrow(/cfw_log/);

		const primary = await site(true);
		primary.run('CREATE TABLE cfw_file (uri TEXT PRIMARY KEY, size INTEGER)');
		applyWrites(primary, writes, RULES);
		expect(primary.run('SELECT uri, size FROM cfw_file')).toEqual([
			{ uri: 'public://a', size: 3 }
		]);
	});
});
