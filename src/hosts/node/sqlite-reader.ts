import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SqlReader, SqlValue } from '../../bake/sql';

/**
 * Opens a SQLite database for {@link SqlReader}, from its path or its bytes. A path is read in
 * place with its `-wal` file; bytes go to a temporary file, which `close` removes.
 */
export async function openSqliteReader(
	source: Uint8Array | string
): Promise<SqlReader & { close(): void }> {
	const dir = typeof source === 'string' ? null : await mkdtemp(join(tmpdir(), 'buildsmith-db-'));
	const path = dir === null ? (source as string) : join(dir, 'site.sqlite');
	if (dir !== null) await writeFile(path, source as Uint8Array);
	const db = new DatabaseSync(path, { readOnly: true });
	return {
		query(sql) {
			const statement = db.prepare(sql);
			statement.setReadBigInts(true);
			return statement.all() as Record<string, SqlValue>[];
		},
		close() {
			db.close();
			if (dir !== null) void rm(dir, { recursive: true, force: true });
		}
	};
}
