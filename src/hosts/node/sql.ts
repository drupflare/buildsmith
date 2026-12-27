import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SqlDatabase } from '../../migrate/sql';

const READS = /^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i;

/** A `node:sqlite` database behind the Durable Object's `exec` shape. */
export function nodeSql(db: DatabaseSync): SqlDatabase {
	return {
		exec(query, ...bindings) {
			let rows: Record<string, unknown>[] = [];
			// node binds a number as a double, which a text column stores as 0.0
			const values = bindings.map((v) =>
				Number.isSafeInteger(v) ? BigInt(v as number) : v
			) as SQLInputValue[];
			if (READS.test(query)) rows = db.prepare(query).all(...values);
			else if (values.length > 0) db.prepare(query).run(...values);
			// a prepared statement runs only the first of several, and a dump is several
			else db.exec(query);
			return { toArray: () => rows };
		}
	};
}
