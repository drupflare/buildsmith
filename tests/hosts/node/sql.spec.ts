import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { nodeSql } from '../../../src/hosts/node/sql';

describe('nodeSql', () => {
	it('stores a whole number as php would, in a text column and out of one', () => {
		const sql = nodeSql(new DatabaseSync(':memory:'));
		sql.exec('CREATE TABLE t (v TEXT, r REAL)');
		sql.exec('INSERT INTO t VALUES (?, ?)', 0, 1.5);
		expect(sql.exec('SELECT v, r FROM t WHERE v = ?', '0').toArray()).toEqual([
			{ v: '0', r: 1.5 }
		]);
	});
});
