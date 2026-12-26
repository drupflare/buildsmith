import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { nodeSql } from '../../src/hosts/node/sql';
import {
	addCodeRows,
	emptyCacheBins,
	portCollation,
	unpublishPrefill
} from '../../src/migrate/site-db';

const open = () => new DatabaseSync(':memory:');

describe('emptyCacheBins', () => {
	it('empties every cache table, keeps its schema and leaves the rest', () => {
		const db = open();
		db.exec(`CREATE TABLE cache_container (cid TEXT); INSERT INTO cache_container VALUES ('a');
			CREATE TABLE cache_page (cid TEXT); INSERT INTO cache_page VALUES ('b'), ('c');
			CREATE TABLE cachetags (tag TEXT); INSERT INTO cachetags VALUES ('d')`);

		expect(emptyCacheBins(nodeSql(db))).toEqual({ tables: 2, rows: 3 });
		expect(db.prepare('SELECT COUNT(*) AS n FROM cache_page').get()).toEqual({ n: 0 });
		expect(db.prepare('SELECT COUNT(*) AS n FROM cachetags').get()).toEqual({ n: 1 });
	});
});

describe('portCollation', () => {
	it('renames the collation only drupal registers', () => {
		const db = open();
		(db as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
		db.exec('CREATE TABLE users (name TEXT COLLATE NOCASE)');
		db.exec(
			"PRAGMA writable_schema=ON; UPDATE sqlite_master SET sql = replace(sql, 'NOCASE', 'NOCASE_UTF8'); PRAGMA writable_schema=OFF"
		);

		expect(portCollation(nodeSql(db))).toBe(1);
		expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get()).toEqual({
			sql: 'CREATE TABLE users (name TEXT COLLATE NOCASE)'
		});
		expect(portCollation(nodeSql(db))).toBe(0);
	});
});

describe('addCodeRows', () => {
	it('writes one row per file, and a second write replaces it', () => {
		const db = open();
		const file = { path: 'modules/custom/a/a.module', package: 'migrated/a', text: '<?php' };

		addCodeRows(nodeSql(db), [file], 1);
		addCodeRows(nodeSql(db), [{ ...file, text: '<?php // two' }], 2);

		expect(db.prepare('SELECT path, source, installed_at FROM cfw_module_file').all()).toEqual([
			{ path: file.path, source: '<?php // two', installed_at: 2 }
		]);
	});
});

describe('unpublishPrefill', () => {
	it('removes the prefill line and no other', () => {
		expect(unpublishPrefill('*\n!/prefill.json\n!/core.zip')).toBe('*\n!/core.zip');
	});
});
