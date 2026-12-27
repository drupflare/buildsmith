import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SqlReader, SqlValue } from '../../bake/sql';

/**
 * Opens the bytes of a SQLite database for {@link SqlReader}. They go to a temporary file, which
 * `close` removes.
 */
export async function openSqliteReader(bytes: Uint8Array): Promise<SqlReader & { close(): void }> {
	const dir = await mkdtemp(join(tmpdir(), 'buildsmith-db-'));
	const path = join(dir, 'site.sqlite');
	await writeFile(path, bytes);
	const db = new DatabaseSync(path, { readOnly: true });
	return {
		query(sql) {
			const statement = db.prepare(sql);
			statement.setReadBigInts(true);
			return statement.all() as Record<string, SqlValue>[];
		},
		close() {
			db.close();
			void rm(dir, { recursive: true, force: true });
		}
	};
}
