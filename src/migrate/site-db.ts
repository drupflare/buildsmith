import type { SqlDatabase } from './sql';

/**
 * Empties every `cache_*` table and says how many tables and rows went.
 *
 * A source site's bins are wrong on the worker, and one of them is fatal: `cache_container` holds
 * a service container compiled against the source's absolute docroot, so the first real render
 * boots a graph full of paths that do not exist. Drupal rebuilds every bin on demand; the schema
 * stays so nothing has to recreate a table. A database file needs `portCollation` first and a
 * `VACUUM` after.
 */
export function emptyCacheBins(db: SqlDatabase): { tables: number; rows: number } {
	const bins = db
		.exec(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cache\\_%' ESCAPE '\\'"
		)
		.toArray() as { name: string }[];
	let rows = 0;
	for (const { name } of bins) {
		const quoted = `"${name.replace(/"/g, '""')}"`;
		rows += Number(db.exec(`SELECT COUNT(*) AS n FROM ${quoted}`).toArray()[0]?.['n']);
		db.exec(`DELETE FROM ${quoted}`);
	}
	return { tables: bins.length, rows };
}

/**
 * Renames Drupal's `NOCASE_UTF8` collation to SQLite's `NOCASE` in a database file's schema.
 *
 * Drupal's sqlite driver registers that collation when it connects, so a database it built names a
 * collation nothing else has, and `VACUUM` (or any write through an index on such a column) fails
 * with "no such collation sequence". The worker's packer makes the same rewrite, because `NOCASE` is
 * what the host accepts. It writes `sqlite_master`, which a Durable Object refuses, and the caller
 * reopens the database and runs `REINDEX` when the answer is not 0.
 */
export function portCollation(db: SqlDatabase): number {
	const named = Number(
		db
			.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE sql LIKE '%NOCASE_UTF8%'")
			.toArray()[0]?.['n']
	);
	if (named === 0) return 0;
	const version = Number(db.exec('PRAGMA schema_version').toArray()[0]?.['schema_version']);
	db.exec('PRAGMA writable_schema=ON');
	db.exec(
		"UPDATE sqlite_master SET sql = replace(sql, 'NOCASE_UTF8', 'NOCASE') WHERE sql LIKE '%NOCASE_UTF8%'"
	);
	// the schema cookie has to move, or sqlite keeps its cached parse of the old text
	db.exec(`PRAGMA schema_version=${version + 1}`);
	db.exec('PRAGMA writable_schema=OFF');
	return named;
}

/**
 * Removes the `!/prefill.json` line from a workspace's asset list.
 *
 * The prefill is pages rendered from the site the pack shipped with, and the worker seeds its page
 * store from it. Over a migrated database it would answer the old site's pages as cache hits. An
 * unpublished prefill is a supported state: the site starts cold.
 */
export function unpublishPrefill(ignore: string): string {
	return ignore
		.split('\n')
		.filter((line) => line.trim() !== '!/prefill.json')
		.join('\n');
}

/**
 * Writes code trees into the database as `cfw_module_file` rows.
 *
 * A migrated site whose install profile or modules are not in the pack cannot boot until their code
 * is there, and it cannot be claimed without booting, so the code has to arrive inside the database
 * rather than by a later owner-authenticated upload. The worker mounts these rows at boot.
 */
export function addCodeRows(
	db: SqlDatabase,
	code: readonly { path: string; package: string; text: string }[],
	nowMs: number
): void {
	db.exec(`CREATE TABLE IF NOT EXISTS cfw_module_file (
		path TEXT PRIMARY KEY, package TEXT NOT NULL, version TEXT NOT NULL,
		source TEXT NOT NULL, installed_at INTEGER NOT NULL)`);
	for (const f of code) {
		db.exec(
			`INSERT OR REPLACE INTO cfw_module_file (path, package, version, source, installed_at)
			 VALUES (?, ?, 'migrated', ?, ?)`,
			f.path,
			f.package,
			f.text,
			nowMs
		);
	}
}
