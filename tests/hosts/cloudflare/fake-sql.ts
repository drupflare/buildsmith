import { DatabaseSync } from 'node:sqlite';
import type { DoSqlStorage } from '../../../src/hosts/cloudflare/do';

/** A Durable Object `SqlStorage` over node:sqlite, so the SQL the store writes really runs. */
export function fakeSqlStorage(): DoSqlStorage & { db: DatabaseSync } {
	const db = new DatabaseSync(':memory:');
	return {
		db,
		exec(query, ...bindings) {
			const values = bindings.map((value) =>
				value instanceof ArrayBuffer ? new Uint8Array(value) : value
			);
			const rows = db.prepare(query).all(...values) as Record<string, unknown>[];
			return { toArray: () => rows };
		}
	};
}
