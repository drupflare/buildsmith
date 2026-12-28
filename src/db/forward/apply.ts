import { BuildsmithError } from '../../core/errors';
import type { DoSqlStorage } from '../../hosts/cloudflare/do';
import {
	keyMatch,
	quote,
	raiseSequence,
	readRow,
	sameValue,
	type ForwardRow,
	type ForwardRules,
	type LaneWrites
} from './capture';

/**
 * The primary's database: `ctx.storage` of a Durable Object has both. With durabledb's packed mode
 * pass the storage it wraps the object in; the platform's own cannot roll a packed write back.
 */
export interface ForwardStorage {
	sql: DoSqlStorage;
	transactionSync<T>(work: () => T): T;
}

/** One thing that stopped an apply. */
export interface ForwardConflict {
	table: string;
	/** the primary key, for a row */
	key?: ForwardRow;
	reason: string;
}

export interface ApplyResult {
	/** rows inserted, updated or deleted */
	rows: number;
	/** tables the caller has to rebuild on the primary before serving from them */
	rebuild: string[];
}

interface Planned {
	table: string;
	key: ForwardRow;
	current: ForwardRow | null;
	write: ForwardRow | null;
}

/**
 * Commits one lane's writes on the primary, in one transaction. A row, table or index that is no
 * longer what the lane started from throws `Conflict` with every conflict in
 * `detail.conflicts`, and nothing is written. Run that batch again on the primary; applying the
 * same writes a second time conflicts too.
 */
export function applyWrites(
	storage: ForwardStorage,
	writes: LaneWrites,
	rules: ForwardRules = {}
): ApplyResult {
	const { sql } = storage;
	return storage.transactionSync(() => {
		const conflicts: ForwardConflict[] = [];
		const stop = () => {
			if (conflicts.length === 0) return;
			const [first] = conflicts;
			throw new BuildsmithError(
				'Conflict',
				`the lane conflicts with the primary (${conflicts.length}), first on ${first!.table}: ${first!.reason}`,
				{
					stage: 'publish',
					remedy: 'run this batch on the primary',
					detail: { conflicts }
				}
			);
		};
		const attempt = (
			table: string,
			key: ForwardRow | undefined,
			statement: string,
			...bindings: ForwardRow[string][]
		) => {
			try {
				sql.exec(statement, ...bindings).toArray();
			} catch (error) {
				conflicts.push({
					table,
					...(key ? { key } : {}),
					reason: error instanceof Error ? error.message : String(error)
				});
			}
		};
		const definition = (name: string) =>
			sql.exec('SELECT sql FROM sqlite_master WHERE name = ?', name).toArray()[0]?.sql as
				string | undefined;
		const unsent = (table: string) => !!(rules.skip?.(table) || rules.derived?.(table));
		const differs = (table: string, reason: string) => conflicts.push({ table, reason });

		for (const index of writes.dropIndexes) {
			if (definition(index.name) !== index.sql) {
				differs(index.name, 'the index to drop is not there as the lane saw it');
			} else attempt(index.name, undefined, `DROP INDEX ${quote(index.name)}`);
		}
		for (const table of writes.createTables) {
			const existing = definition(table.name);
			if (existing === undefined) attempt(table.name, undefined, table.sql);
			// two lanes making the same cache table lazily is expected
			else if (existing !== table.sql || !unsent(table.name)) {
				differs(table.name, 'the table already exists');
			}
		}
		for (const { table, from, columns, to } of writes.addColumns) {
			if (definition(table) !== from) {
				differs(table, 'the table is not defined as the lane found it');
				continue;
			}
			for (const column of columns) {
				attempt(table, undefined, `ALTER TABLE ${quote(table)} ADD COLUMN ${column}`);
			}
			if (definition(table) !== to) {
				differs(table, 'adding the columns did not give the definition the lane has');
			}
		}
		for (const index of writes.createIndexes) {
			if (unsent(index.table) && definition(index.name) === index.sql) continue;
			attempt(index.name, undefined, index.sql);
		}
		stop();

		const planned: Planned[] = [];
		const created: { table: string; write: ForwardRow }[] = [];
		for (const { table, sql: seen, key, rows } of writes.tables) {
			if (definition(table) !== seen) {
				differs(table, 'the table is not defined as the lane left it');
				continue;
			}
			if (key.length === 0) {
				for (const row of rows) created.push({ table, write: row.after! });
				continue;
			}
			const find = `SELECT * FROM ${quote(table)} WHERE ${keyMatch(key)}`;
			for (const { before, after } of rows) {
				const of = before ?? after!;
				const id = Object.fromEntries(key.map((column) => [column, of[column]!]));
				const found = sql.exec(find, ...key.map((column) => of[column]!)).toArray()[0];
				const current = found === undefined ? null : readRow(table, found);
				const untouched =
					before === null
						? current === null
						: current !== null &&
							Object.keys(before).every((column) =>
								sameValue(before[column], current[column])
							);
				if (untouched) {
					planned.push({ table, key: id, current, write: after });
					continue;
				}
				const merged =
					current && after ? rules.merge?.(table, before, current, after) : null;
				if (merged) planned.push({ table, key: id, current, write: merged });
				else {
					conflicts.push({
						table,
						key: id,
						reason:
							current === null
								? 'the row was deleted since the lane read it'
								: 'the row was written since the lane read it'
					});
				}
			}
		}
		stop();

		const insert = (table: string, row: ForwardRow, key?: ForwardRow) => {
			const names = Object.keys(row);
			attempt(
				table,
				key,
				`INSERT INTO ${quote(table)} (${names.map(quote).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
				...names.map((name) => row[name]!)
			);
		};
		// deletes first, so a unique value moving between rows is free when it is taken
		for (const { table, key, current, write } of planned) {
			if (current === null || write !== null) continue;
			attempt(
				table,
				key,
				`DELETE FROM ${quote(table)} WHERE ${keyMatch(Object.keys(key))}`,
				...Object.values(key)
			);
		}
		for (const { table, key, current, write } of planned) {
			if (current === null || write === null) continue;
			const names = Object.keys(write);
			attempt(
				table,
				key,
				`UPDATE ${quote(table)} SET ${names.map((name) => `${quote(name)} = ?`).join(', ')} WHERE ${keyMatch(Object.keys(key))}`,
				...names.map((name) => write[name]!),
				...Object.values(key)
			);
		}
		for (const { table, key, current, write } of planned) {
			if (current === null && write !== null) insert(table, write, key);
		}
		for (const { table, write } of created) insert(table, write);

		for (const { table, column, value } of writes.counters) {
			const [name, at] = [quote(table), quote(column)];
			if (sql.exec(`SELECT 1 FROM ${name} LIMIT 1`).toArray().length === 0) {
				attempt(table, undefined, `INSERT INTO ${name} (${at}) VALUES (?)`, value);
			} else {
				attempt(
					table,
					undefined,
					`UPDATE ${name} SET ${at} = ? WHERE ${at} < ?`,
					value,
					value
				);
			}
		}
		stop();
		for (const { table, seq } of writes.sequences) raiseSequence(sql, table, seq);

		const changed = Object.values(writes).some((part: unknown[]) => part.length > 0);
		if (changed && rules.derived) {
			const tables = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'");
			for (const { name } of tables.toArray() as { name: string }[]) {
				if (rules.derived(name)) sql.exec(`DELETE FROM ${quote(name)}`);
			}
		}
		return {
			rows: planned.length + created.length,
			rebuild: changed ? [...(rules.rebuild ?? [])] : []
		};
	});
}
