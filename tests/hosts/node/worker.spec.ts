import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { storageOver } from '../../../src/hosts/node/worker';

function open() {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
	db.exec("INSERT INTO t (v) VALUES ('a'), ('b')");
	const prepare = vi.spyOn(db, 'prepare');
	return { db, storage: storageOver(db), prepare };
}

describe('storageOver sql.exec', () => {
	it('reuses a prepared statement for the same text with new bindings', () => {
		const { storage, prepare } = open();
		const query = 'SELECT v FROM t WHERE id = ?';
		expect(storage.sql.exec(query, 1).toArray()).toEqual([{ v: 'a' }]);
		expect(storage.sql.exec(query, 2).toArray()).toEqual([{ v: 'b' }]);
		expect(prepare).toHaveBeenCalledTimes(1);
	});

	it('returns the rows of each call, not the rows of an earlier one', () => {
		const { storage } = open();
		const query = 'SELECT v FROM t WHERE id = ?';
		const first = storage.sql.exec(query, 1).toArray();
		storage.sql.exec(query, 2).toArray();
		expect(first).toEqual([{ v: 'a' }]);
	});

	it('sees a schema change made after the statement was cached', () => {
		const { db, storage } = open();
		const query = 'SELECT * FROM t WHERE id = ?';
		expect(storage.sql.exec(query, 1).toArray()).toEqual([{ id: 1, v: 'a' }]);
		db.exec("ALTER TABLE t ADD COLUMN w TEXT DEFAULT 'x'");
		expect(storage.sql.exec(query, 1).toArray()).toEqual([{ id: 1, v: 'a', w: 'x' }]);
		db.exec('DROP TABLE t');
		db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, z INTEGER)');
		db.exec('INSERT INTO t (z) VALUES (7)');
		expect(storage.sql.exec(query, 1).toArray()).toEqual([{ id: 1, z: 7 }]);
	});

	it('keeps 500 statements and drops the oldest first', () => {
		const { storage, prepare } = open();
		for (let i = 0; i < 501; i++) storage.sql.exec(`SELECT ${i} AS n`).toArray();
		prepare.mockClear();
		storage.sql.exec('SELECT 500 AS n').toArray();
		expect(prepare).not.toHaveBeenCalled();
		storage.sql.exec('SELECT 0 AS n').toArray();
		expect(prepare).toHaveBeenCalledTimes(1);
	});

	it('closes the connection while statements are still cached', () => {
		const { db, storage } = open();
		storage.sql.exec('SELECT v FROM t').toArray();
		expect(() => db.close()).not.toThrow();
	});

	it('prepares a text over 4096 characters on every call', () => {
		const { storage, prepare } = open();
		const text = `SELECT 1 AS n /* ${'x'.repeat(5000)} */`;
		expect(text.length).toBeGreaterThan(4096);
		expect(storage.sql.exec(text).toArray()).toEqual([{ n: 1 }]);
		storage.sql.exec(text).toArray();
		expect(prepare).toHaveBeenCalledTimes(2);
	});
});
