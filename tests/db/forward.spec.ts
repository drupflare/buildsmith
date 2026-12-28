import { describe, expect, it } from 'vitest';
import type { BuildsmithError } from '../../src/core/errors';
import {
	applyWrites,
	collectWrites,
	DRUPAL_FORWARD_RULES,
	startCapture,
	type ForwardRules,
	type ForwardStorage,
	type LaneWrites
} from '../../src/db/forward';
import { fakeSqlStorage } from '../hosts/cloudflare/fake-sql';

// serialize() of real PHP, after module_config_sort() of Drupal 11.4.15
const CORE_EXTENSION = {
	base: 'a:4:{s:5:"_core";a:1:{s:19:"default_config_hash";s:3:"abc";}s:6:"module";a:3:{s:4:"node";i:0;s:6:"system";i:0;s:5:"views";i:10;}s:5:"theme";a:1:{s:5:"stark";i:0;}s:7:"profile";s:7:"minimal";}',
	a: 'a:4:{s:5:"_core";a:1:{s:19:"default_config_hash";s:3:"abc";}s:6:"module";a:5:{s:6:"ctools";i:0;s:4:"node";i:0;s:6:"system";i:0;s:8:"pathauto";i:1;s:5:"views";i:10;}s:5:"theme";a:2:{s:5:"stark";i:0;s:5:"claro";i:0;}s:7:"profile";s:7:"minimal";}',
	b: 'a:4:{s:5:"_core";a:1:{s:19:"default_config_hash";s:3:"abc";}s:6:"module";a:5:{s:5:"early";i:-5;s:4:"node";i:0;s:6:"system";i:0;s:7:"zz_last";i:0;s:5:"views";i:10;}s:5:"theme";a:2:{s:5:"stark";i:0;s:7:"olivero";i:0;}s:7:"profile";s:7:"minimal";}',
	both: 'a:4:{s:5:"_core";a:1:{s:19:"default_config_hash";s:3:"abc";}s:6:"module";a:7:{s:5:"early";i:-5;s:6:"ctools";i:0;s:4:"node";i:0;s:6:"system";i:0;s:7:"zz_last";i:0;s:8:"pathauto";i:1;s:5:"views";i:10;}s:5:"theme";a:3:{s:5:"stark";i:0;s:5:"claro";i:0;s:7:"olivero";i:0;}s:7:"profile";s:7:"minimal";}'
};

const list = (...names: string[]) =>
	`a:${names.length}:{${names.map((name, i) => `i:${i};s:${name.length}:"${name}";`).join('')}}`;

type Site = ReturnType<typeof site>;

function site() {
	const sql = fakeSqlStorage();
	const run = (query: string, ...bindings: (string | number | ArrayBuffer | null)[]) =>
		sql.exec(query, ...bindings).toArray();
	// the fake has no transactionSync; savepoints nest the way the real one does
	let depth = 0;
	const transactionSync = <T>(work: () => T): T => {
		const name = `t${++depth}`;
		sql.db.exec(`SAVEPOINT ${name}`);
		try {
			const result = work();
			sql.db.exec(`RELEASE ${name}`);
			return result;
		} catch (error) {
			sql.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
			throw error;
		} finally {
			depth--;
		}
	};

	run(
		'CREATE TABLE config (collection TEXT, name TEXT, data BLOB, PRIMARY KEY (collection, name))'
	);
	run(
		'CREATE TABLE key_value (collection TEXT, name TEXT, value BLOB, PRIMARY KEY (collection, name))'
	);
	run('CREATE TABLE cachetags (tag TEXT PRIMARY KEY, invalidations INTEGER)');
	run('CREATE TABLE cache_config (cid TEXT PRIMARY KEY, data BLOB)');
	run('CREATE TABLE semaphore (name TEXT PRIMARY KEY, value TEXT)');
	run('CREATE TABLE router (name TEXT PRIMARY KEY, path TEXT)');
	run('CREATE TABLE sequences (value INTEGER PRIMARY KEY AUTOINCREMENT)');
	run('CREATE TABLE node (nid INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, body BLOB)');
	run(
		'CREATE TABLE alias (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT COLLATE NOCASE UNIQUE)'
	);
	run('CREATE INDEX node_title ON node (title)');
	const config = 'INSERT INTO config (collection, name, data) VALUES (?, ?, ?)';
	run(config, '', 'core.extension', CORE_EXTENSION.base);
	run(config, '', 'system.site', 'site');
	const value = 'INSERT INTO key_value (collection, name, value) VALUES (?, ?, ?)';
	run(value, 'post_update', 'existing_updates', list('system_post_update_one'));
	run(value, 'system.schema', 'system', 'i:11000;');
	run('INSERT INTO cachetags VALUES (?, ?)', 'rendered', 4);
	run('INSERT INTO cache_config VALUES (?, ?)', 'core.extension', 'stale');
	run('INSERT INTO sequences VALUES (7)');
	run('INSERT INTO node (title) VALUES (?)', 'front');
	run('INSERT INTO alias (path) VALUES (?)', '/front');
	return { sql, run, transactionSync } satisfies ForwardStorage & { run: typeof run };
}

const RULES = DRUPAL_FORWARD_RULES;

function lane(
	number: number,
	batch: (of: Site) => void,
	rules: ForwardRules = RULES,
	of = site()
): LaneWrites {
	startCapture(of.sql, { lane: number, rules });
	batch(of);
	// what crosses RPC
	return structuredClone(collectWrites(of.sql, rules));
}

/** Every table's rows in a stable order, without the ids two ways of running mint differently. */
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
							Object.entries(row).filter(([column]) => !without.includes(column))
						)
					)
				)
				.sort()
		])
	);
}

const schema = (of: Site) =>
	of.run(
		"SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '\\_\\_bsf%' ESCAPE '\\' AND tbl_name NOT LIKE '\\_\\_bsf%' ESCAPE '\\' ORDER BY type, name"
	);

function conflicts(of: Site, writes: LaneWrites, rules = RULES) {
	const before = [schema(of), contents(of)];
	let thrown: BuildsmithError | undefined;
	try {
		applyWrites(of, writes, rules);
	} catch (error) {
		thrown = error as BuildsmithError;
	}
	expect(thrown?.code).toBe('Conflict');
	// a refused apply leaves nothing behind
	expect([schema(of), contents(of)]).toEqual(before);
	return thrown!.detail!.conflicts as { table: string; reason: string }[];
}

const extension = (of: Site) =>
	of.run("SELECT data FROM config WHERE name = 'core.extension'")[0]!.data;

const setExtension = (of: Site, data: string) =>
	of.run("UPDATE config SET data = ? WHERE collection = '' AND name = 'core.extension'", data);

/** Drupal's merge() of one tag, which reads first and picks the statement. */
function invalidate(of: Site, tag: string) {
	if (of.run('SELECT 1 FROM cachetags WHERE tag = ?', tag).length > 0) {
		of.run('UPDATE cachetags SET invalidations = invalidations + 1 WHERE tag = ?', tag);
	} else of.run('INSERT INTO cachetags VALUES (?, 1)', tag);
}

/** What installing one module does to a database. */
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
			of.run('INSERT INTO key_value VALUES (?, ?, ?)', 'system.schema', module, 'i:8001;');
			of.run('INSERT INTO node (title) VALUES (?)', `${module} page`);
			setExtension(of, merged);
			const done = of.run("SELECT value FROM key_value WHERE collection = 'post_update'")[0]!
				.value as string;
			const names = [...done.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
			of.run(
				"UPDATE key_value SET value = ? WHERE collection = 'post_update'",
				list(...names, `${module}_post_update_one`)
			);
			invalidate(of, 'rendered');
			invalidate(of, 'fresh_tag');
			of.run('INSERT OR REPLACE INTO cache_config VALUES (?, ?)', module, 'cached');
			of.run('INSERT INTO router VALUES (?, ?)', `${module}.page`, `/${module}`);
			of.run('INSERT INTO semaphore VALUES (?, ?)', module, 'lock');
			of.run('DELETE FROM semaphore WHERE name = ?', module);
		});
}

describe('forwarding two lanes to a primary', () => {
	const a = install('alpha', CORE_EXTENSION.a);
	const b = install('beta', CORE_EXTENSION.b);

	it('gives what running the batches one after the other gives', () => {
		const primary = site();
		const first = lane(1, a);
		const second = lane(2, b);
		const one = applyWrites(primary, first, RULES);
		applyWrites(primary, second, RULES);

		const sequential = site();
		a(sequential);
		b(sequential);
		// drupal unions the two module lists in one write; the lanes each saw only their own
		setExtension(sequential, CORE_EXTENSION.both);

		// ids come from the lane's range, and caches and the router are the primary's to rebuild
		const comparable = (of: Site) => {
			const all = contents(of, ['nid', 'id']);
			delete all.cache_config;
			delete all.router;
			delete all.sequences;
			return all;
		};
		expect(comparable(primary)).toEqual(comparable(sequential));
		expect(schema(primary)).toEqual(schema(sequential));
		expect(extension(primary)).toBe(CORE_EXTENSION.both);
		expect(primary.run("SELECT * FROM cachetags WHERE tag = 'rendered'")[0]).toMatchObject({
			invalidations: 6
		});
		expect(contents(primary).cache_config).toEqual([]);
		expect(contents(primary).router).toEqual([]);
		expect(one.rebuild).toEqual(['router']);
		expect(one.rows).toBeGreaterThan(0);
	});

	it('unions the config entity names two lanes added under one key', () => {
		const key = ['config.entity.key_store.block', 'theme:claro'] as const;
		const seeded = () => {
			const of = site();
			of.run('INSERT INTO key_value VALUES (?, ?, ?)', ...key, list('block.block.main'));
			return of;
		};
		const add = (name: string) => (of: Site) => {
			of.run(
				'UPDATE key_value SET value = ? WHERE collection = ? AND name = ?',
				list('block.block.main', name),
				...key
			);
		};
		const primary = seeded();
		applyWrites(primary, lane(1, add('block.block.a'), RULES, seeded()), RULES);
		applyWrites(primary, lane(2, add('block.block.b'), RULES, seeded()), RULES);
		expect(
			primary.run('SELECT value FROM key_value WHERE collection = ? AND name = ?', ...key)
		).toEqual([{ value: list('block.block.main', 'block.block.a', 'block.block.b') }]);
	});

	it('mints ids in separate ranges and keeps the primary past them', () => {
		const batch = (of: Site) => {
			of.run('INSERT INTO node (title) VALUES (?)', 'kept');
			of.run('INSERT INTO node (title) VALUES (?)', 'deleted again');
			of.run("DELETE FROM node WHERE title = 'deleted again'");
			of.run('UPDATE sequences SET value = value + 1');
		};
		const primary = site();
		applyWrites(primary, lane(2, batch), RULES);
		applyWrites(
			primary,
			lane(1, (of) => {
				of.run('INSERT INTO node (title) VALUES (?)', 'other');
				of.run('UPDATE sequences SET value = value + 1');
			}),
			RULES
		);
		expect(primary.run('SELECT nid, title FROM node ORDER BY nid')).toEqual([
			{ nid: 1, title: 'front' },
			{ nid: 1_000_002, title: 'other' },
			{ nid: 2_000_002, title: 'kept' }
		]);
		// 2000003 was used and deleted on lane 2, so the primary starts after it
		primary.run('INSERT INTO node (title) VALUES (?)', 'next');
		expect(primary.run("SELECT nid FROM node WHERE title = 'next'")[0]!.nid).toBe(2_000_004);
		expect(primary.run('SELECT value FROM sequences')).toEqual([{ value: 2_000_008 }]);
	});

	it('refuses the second lane when both minted the same id', () => {
		const batch = (title: string) => (of: Site) =>
			of.run('INSERT INTO node (title) VALUES (?)', title);
		const primary = site();
		applyWrites(primary, lane(1, batch('first')), RULES);
		expect(conflicts(primary, lane(1, batch('second')))).toEqual([
			expect.objectContaining({ table: 'node', key: { nid: 1_000_002 } })
		]);
	});

	it('sends nothing that was rolled back', () => {
		const writes = lane(1, (of) => {
			const abort = (work: () => void) => {
				try {
					of.transactionSync(() => {
						work();
						throw new Error('rolled back');
					});
				} catch {}
			};
			// the bridge replays a buffer and aborts it to answer a read
			abort(() => {
				of.run('CREATE TABLE ghost (id INTEGER PRIMARY KEY)');
				of.run('ALTER TABLE node ADD COLUMN ghost TEXT');
				of.run('INSERT INTO node (title) VALUES (?)', 'ghost');
				of.run("UPDATE config SET data = 'ghost' WHERE name = 'system.site'");
				of.run('DELETE FROM alias');
			});
			of.transactionSync(() => {
				of.run('INSERT INTO node (title) VALUES (?)', 'real');
				abort(() => of.run("DELETE FROM config WHERE name = 'system.site'"));
			});
		});
		expect(writes.createTables).toEqual([]);
		expect(writes.addColumns).toEqual([]);
		expect(writes.tables).toEqual([
			expect.objectContaining({
				table: 'node',
				rows: [
					{ before: null, after: { nid: expect.any(Number), title: 'real', body: null } }
				]
			})
		]);
	});

	it('sends a row only when it ends up different', () => {
		const writes = lane(1, (of) => {
			of.run("UPDATE config SET data = 'x' WHERE name = 'system.site'");
			of.run("UPDATE config SET data = 'site' WHERE name = 'system.site'");
			of.run('INSERT INTO node (title) VALUES (?)', 'short lived');
			of.run("DELETE FROM node WHERE title = 'short lived'");
			of.run(
				"INSERT OR IGNORE INTO config VALUES ('', 'system.site', 'ignored'), ('', 'new', 'n')"
			);
		});
		expect(writes.tables.flatMap((table) => table.rows)).toEqual([
			{ before: null, after: { collection: '', name: 'new', data: 'n' } }
		]);
	});

	it.each([
		['REPLACE on a unique column', "INSERT OR REPLACE INTO alias (path) VALUES ('/FRONT')"],
		['UPDATE OR REPLACE', "UPDATE OR REPLACE alias SET path = '/front' WHERE path = '/two'"],
		['a primary key change', "UPDATE alias SET id = 40 WHERE path = '/two'"],
		['a case-only key change', "UPDATE config SET name = 'System.site' WHERE data = 'site'"],
		[
			'an upsert',
			"INSERT INTO cachetags VALUES ('rendered', 1) ON CONFLICT (tag) DO UPDATE SET invalidations = 9"
		],
		['a delete of every row', 'DELETE FROM alias']
	])('carries %s', (_, statement) => {
		const setup = () => {
			const of = site();
			of.run("INSERT INTO alias (path) VALUES ('/two')");
			return of;
		};
		const run = (of: Site) => of.run(statement);
		const primary = setup();
		applyWrites(primary, lane(1, run, RULES, setup()), RULES);
		const sequential = setup();
		run(sequential);
		const sent = (of: Site) => {
			const { alias, config, cachetags } = contents(of, ['id']);
			return { alias, config, cachetags };
		};
		expect(sent(primary)).toEqual(sent(sequential));
	});

	it('refuses a row both wrote, and writes nothing of the second lane', () => {
		const batch = (module: string) => (of: Site) => {
			of.run(`CREATE TABLE ${module} (id INTEGER PRIMARY KEY)`);
			of.run('INSERT INTO node (title) VALUES (?)', module);
			of.run("UPDATE config SET data = ? WHERE name = 'system.site'", module);
		};
		const primary = site();
		const [first, second] = [lane(1, batch('one')), lane(2, batch('two'))];
		applyWrites(primary, first, RULES);
		expect(conflicts(primary, second)).toEqual([
			{
				table: 'config',
				key: { collection: '', name: 'system.site' },
				reason: 'the row was written since the lane read it'
			}
		]);
		// the same writes again are a conflict too, never a second copy
		expect(conflicts(primary, first).map((found) => found.table)).toEqual(['one']);
	});

	it('refuses a row the primary wrote or deleted after the lane copied it', () => {
		const writes = lane(1, (of) => of.run("UPDATE node SET title = 'lane' WHERE nid = 1"));
		const written = site();
		written.run("UPDATE node SET title = 'primary' WHERE nid = 1");
		expect(conflicts(written, writes)).toHaveLength(1);
		const deleted = site();
		deleted.run('DELETE FROM node');
		expect(conflicts(deleted, writes)).toEqual([
			expect.objectContaining({ reason: 'the row was deleted since the lane read it' })
		]);
	});

	it('refuses two lanes that claim one unique value', () => {
		const claim = (of: Site) => of.run("INSERT INTO alias (path) VALUES ('/taken')");
		const primary = site();
		applyWrites(primary, lane(1, claim), RULES);
		expect(conflicts(primary, lane(2, claim))).toEqual([
			expect.objectContaining({ table: 'alias', reason: expect.stringMatching(/UNIQUE/) })
		]);
	});

	it.each([
		['removed a module', CORE_EXTENSION.base.replace('a:3:{s:4:"node";i:0;', 'a:2:{')],
		['changed a weight', CORE_EXTENSION.base.replace('i:10;', 'i:11;')],
		['changed the profile', CORE_EXTENSION.base.replace('s:7:"minimal"', 's:5:"other"')],
		['wrote something unreadable', 'O:8:"stdClass":0:{}'],
		['installed the same module', CORE_EXTENSION.a]
	])('refuses to merge core.extension when a lane %s', (_, data) => {
		const primary = site();
		applyWrites(
			primary,
			lane(1, (of) => setExtension(of, CORE_EXTENSION.a)),
			RULES
		);
		const found = conflicts(
			primary,
			lane(2, (of) => setExtension(of, data))
		);
		expect(found.map((conflict) => conflict.table)).toEqual(['config']);
	});

	it('leaves the rows the primary regenerates', () => {
		const writes = lane(1, (of) => {
			const insert = 'INSERT INTO key_value VALUES (?, ?, ?)';
			of.run(insert, 'hook_data', 'hook_list', 'a:0:{}');
			for (const name of ['router.path_roots', 'routing.menu_masks.router']) {
				of.run(insert, 'state', name, 'a:0:{}');
			}
			of.run(insert, 'state', 'views.view_route_names', 'a:0:{}');
			of.run(insert, 'state', 'drupflare.router_fingerprint', 's:1:"a";');
			of.run(insert, 'state', 'kept', 'i:1;');
		});
		expect(writes.tables.flatMap((table) => table.rows.map((row) => row.after!.name))).toEqual([
			'kept'
		]);
	});

	it('does not send expirable values', () => {
		const of = site();
		of.run('CREATE TABLE key_value_expire (name TEXT PRIMARY KEY, value BLOB)');
		of.run("INSERT INTO key_value_expire VALUES ('status', 'old')");
		const writes = lane(
			1,
			(lane) => lane.run("UPDATE key_value_expire SET value = 'new'"),
			RULES,
			of
		);
		expect(writes.tables).toEqual([]);
	});

	it('keeps a row both lanes left the same', () => {
		const flag = (of: Site) => {
			of.run("UPDATE node SET title = 'parent' WHERE nid = 1");
			of.run("INSERT INTO key_value VALUES ('state', 'seen', 'b:1;')");
		};
		const primary = site();
		applyWrites(primary, lane(1, flag), RULES);
		applyWrites(primary, lane(2, flag), RULES);
		expect(primary.run('SELECT title FROM node')).toEqual([{ title: 'parent' }]);
		expect(primary.run("SELECT value FROM key_value WHERE name = 'seen'")).toHaveLength(1);
	});

	it('does not merge any row without the rules', () => {
		const primary = site();
		const bump = (of: Site) => invalidate(of, 'rendered');
		applyWrites(primary, lane(1, bump, {}), {});
		expect(conflicts(primary, lane(2, bump, {}), {})).toHaveLength(1);
	});

	it('carries an added column, and refuses another lane on that table', () => {
		const add = (of: Site) => {
			of.run("ALTER TABLE node ADD COLUMN status TEXT DEFAULT 'a,b'");
			of.run('ALTER TABLE node ADD COLUMN weight INTEGER NOT NULL DEFAULT 0');
			of.run('UPDATE node SET weight = 3 WHERE nid = 1');
		};
		const primary = site();
		const other = lane(2, (of) => of.run("UPDATE node SET title = 'other' WHERE nid = 1"));
		applyWrites(primary, lane(1, add), RULES);
		expect(primary.run('SELECT title, status, weight FROM node')).toEqual([
			{ title: 'front', status: 'a,b', weight: 3 }
		]);
		expect(conflicts(primary, other)).toEqual([
			expect.objectContaining({
				table: 'node',
				reason: 'the table is not defined as the lane left it'
			})
		]);
		expect(
			conflicts(
				primary,
				lane(2, (of) => of.run('ALTER TABLE node ADD COLUMN x TEXT'))
			)
		).toHaveLength(1);
	});

	it('carries a new table that was rebuilt, and a replaced index', () => {
		const batch = (of: Site) => {
			of.run('CREATE TABLE fresh (a TEXT)');
			of.run("INSERT INTO fresh VALUES ('row')");
			of.run('CREATE TABLE fresh_new (a TEXT, b INTEGER)');
			of.run('INSERT INTO fresh_new SELECT a, 1 FROM fresh');
			of.run('DROP TABLE fresh');
			of.run('ALTER TABLE fresh_new RENAME TO fresh');
			of.run('DROP INDEX node_title');
			of.run('CREATE INDEX node_title ON node (title, nid)');
		};
		const primary = site();
		applyWrites(primary, lane(1, batch), RULES);
		const sequential = site();
		batch(sequential);
		expect(schema(primary)).toEqual(schema(sequential));
		expect(contents(primary).fresh).toEqual(contents(sequential).fresh);
	});

	it.each([
		['drops a table', ['DROP TABLE alias']],
		['renames a table', ['ALTER TABLE alias RENAME TO alias_old']],
		[
			'rebuilds a table it found',
			[
				'DROP TABLE alias',
				'CREATE TABLE alias (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT COLLATE NOCASE UNIQUE)'
			]
		],
		['creates a view', ['CREATE VIEW v AS SELECT 1']],
		['creates a trigger', ['CREATE TRIGGER x AFTER INSERT ON node BEGIN SELECT 1; END']],
		['reads an integer it cannot hold', ["INSERT INTO node (title, body) VALUES ('t', 1e300)"]],
		['runs out of ids', ["INSERT INTO node (nid, title) VALUES (5000000, 't')"]]
	])('refuses a lane that %s', (_, statements) => {
		expect(() => lane(1, (of) => statements.forEach((statement) => of.run(statement)))).toThrow(
			expect.objectContaining({ code: 'UnsupportedFeature' })
		);
	});

	it('fails the lane statement that would drop a column', () => {
		expect(() => lane(1, (of) => of.run('ALTER TABLE node DROP COLUMN body'))).toThrow(
			/no such column/
		);
	});

	it.each([
		[
			'a unique index on an expression',
			'CREATE UNIQUE INDEX lower_title ON node (lower(title))'
		],
		['a virtual table already there', 'CREATE VIRTUAL TABLE search USING fts5(body)']
	])('refuses to capture over %s', (_, statement) => {
		const of = site();
		of.run(statement);
		expect(() => startCapture(of.sql, { lane: 1, rules: RULES })).toThrow(
			expect.objectContaining({ code: 'UnsupportedFeature' })
		);
	});

	it('refuses a lane that creates a virtual table', () => {
		expect(() =>
			lane(1, (of) => of.run('CREATE VIRTUAL TABLE search USING fts5(body)'))
		).toThrow(/virtual/);
	});

	it.each([
		['dropped by the primary', 'DROP INDEX node_title'],
		['the primary made again', 'CREATE INDEX fresh_path ON alias (path)']
	])('refuses a schema change over an index %s', (_, statement) => {
		const writes = lane(1, (of) => {
			of.run('DROP INDEX node_title');
			of.run('CREATE INDEX fresh_path ON alias (path, id)');
		});
		const primary = site();
		primary.run(statement);
		expect(conflicts(primary, writes)).toHaveLength(1);
	});

	it('fills a counter table the primary emptied', () => {
		const writes = lane(1, (of) => of.run('UPDATE sequences SET value = value + 1'));
		const primary = site();
		primary.run('DELETE FROM sequences');
		applyWrites(primary, writes, RULES);
		expect(primary.run('SELECT value FROM sequences')).toEqual([{ value: 1_000_008 }]);
	});

	it.each([
		['was rewritten', list('other_post_update')],
		['repeats one the primary ran', list('system_post_update_one', 'alpha_post_update_one')]
	])('refuses the post update list when it %s', (_, value) => {
		const set = (to: string) => (of: Site) =>
			of.run("UPDATE key_value SET value = ? WHERE collection = 'post_update'", to);
		const primary = site();
		applyWrites(
			primary,
			lane(1, set(list('system_post_update_one', 'alpha_post_update_one'))),
			RULES
		);
		expect(conflicts(primary, lane(2, set(value)))).toHaveLength(1);
	});

	it('refuses a write to a table with no primary key', () => {
		const setup = () => {
			const of = site();
			of.run('CREATE TABLE log (line TEXT)');
			return of;
		};
		const quiet = lane(1, () => {}, RULES, setup());
		expect(quiet.tables).toEqual([]);
		expect(() =>
			lane(1, (of) => of.run("INSERT INTO log VALUES ('x')"), RULES, setup())
		).toThrow(/no primary key/);
	});

	it('reads the same writes twice and starts over on a new capture', () => {
		const of = site();
		startCapture(of.sql, { lane: 1, rules: RULES });
		of.run('INSERT INTO node (title) VALUES (?)', 'x');
		expect(collectWrites(of.sql, RULES)).toEqual(collectWrites(of.sql, RULES));
		startCapture(of.sql, { lane: 1, rules: RULES });
		expect(collectWrites(of.sql, RULES).tables).toEqual([]);
		expect(() => startCapture(of.sql, { lane: 0 })).toThrow(RangeError);
	});
});
