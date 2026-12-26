import { describe, expect, it } from 'vitest';
import { ConvertError, convertDump, splitPgStatements, splitStatements } from '../../src/db';

describe('the db subpath', () => {
	it("is anachron's converter, with its own refusal class", () => {
		const out = convertDump('CREATE TABLE t (a int);\nINSERT INTO t VALUES (1);', {
			from: 'mysql',
			to: 'sqlite'
		});
		expect(out.rows).toBe(1);
		expect(splitStatements('a; b', true)).toEqual(['a', 'b']);
		expect(splitPgStatements('SELECT 1;')).toHaveLength(1);
		expect(() => convertDump('x', { from: 'sqlite', to: 'sqlite' })).toThrow(ConvertError);
	});
});
