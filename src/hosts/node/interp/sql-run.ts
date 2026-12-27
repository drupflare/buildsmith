import type { DatabaseSync } from 'node:sqlite';

/** A result in the shape a Durable Object's `sql.exec` returns: column names and the rows. */
export interface SqlCursor {
	columnNames: string[];
	raw(): { toArray(): unknown[][] };
	rowsRead: number;
	rowsWritten: number;
}

/** Runs one statement with bound parameters and answers its cursor. */
export type SqlRun = (sql: string, ...params: unknown[]) => SqlCursor;

/** A `SqlRun` over `node:sqlite`, with the cursor shape of a Durable Object's `sql.exec`. */
export function sqliteRun(db: DatabaseSync): SqlRun {
	return (sql, ...params) => {
		const stmt = db.prepare(sql);
		const columnNames = stmt.columns().map((c) => c.name);
		let rows: unknown[][] = [];
		let written = 0;
		if (columnNames.length > 0) {
			stmt.setReturnArrays(true);
			rows = stmt.all(...(params as never[])) as unknown as unknown[][];
		} else {
			written = Number(stmt.run(...(params as never[])).changes);
		}
		return {
			columnNames,
			raw: () => ({ toArray: () => rows }),
			rowsRead: rows.length,
			rowsWritten: written
		};
	};
}
