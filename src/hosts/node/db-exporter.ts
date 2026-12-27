/// <reference types="node" />
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_BUNDLE_BYTES } from '../../cms/drupal/bundle';
import { BuildsmithError } from '../../core/errors';
import {
	sqliteDbExporter,
	type DatabaseFile,
	type DbExporter,
	type RowFilter
} from '../../storage/sqlite-dump';

/** Options for {@link nativeDbExporter}. */
export interface NativeDbExporterOptions {
	/** The `sqlite3` binary. Default `sqlite3`. */
	sqlite3?: string;
	/** Where the database is written for the dump. Default the OS temp directory. */
	tmpRoot?: string;
}

/**
 * Dumps a database with the `sqlite3` CLI's `.dump`, the same command the Dashboard's template
 * build runs. For oracle and local runs; it needs a `sqlite3` binary and a temp directory.
 * Throws `ExecutionRequired` when the CLI exits non-zero and `BudgetExhausted` when the dump
 * passes the bundle size cap.
 */
export function nativeDbExporter(options: NativeDbExporterOptions = {}): DbExporter {
	const sqlite3 = options.sqlite3 ?? 'sqlite3';
	return {
		async dump(db: DatabaseFile, filter?: RowFilter) {
			// the cli cannot filter rows, and a filtered dump must never keep what was to go
			if (filter) return sqliteDbExporter().dump(db, filter);
			const dir = await mkdtemp(join(options.tmpRoot ?? tmpdir(), 'buildsmith-db-'));
			try {
				const file = join(dir, 'site.sqlite');
				await writeFile(file, await db.bytes());
				return await new Promise<Uint8Array>((resolve, reject) => {
					const child = spawn(sqlite3, [file, '.dump'], {
						stdio: ['ignore', 'pipe', 'pipe']
					});
					const chunks: Buffer[] = [];
					let total = 0;
					let stderr = '';
					child.stdout.on('data', (chunk: Buffer) => {
						total += chunk.length;
						if (total > MAX_BUNDLE_BYTES) {
							child.kill('SIGKILL');
							return;
						}
						chunks.push(chunk);
					});
					child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
					child.on('error', reject);
					child.on('close', (code) => {
						if (total > MAX_BUNDLE_BYTES) {
							reject(
								new BuildsmithError(
									'BudgetExhausted',
									'the database dump passes the bundle cap',
									{
										stage: 'publish'
									}
								)
							);
						} else if (code !== 0 || stderr.trim() !== '') {
							// the CLI exits 0 after printing "Error: ..." and a rolled-back dump on a bad file
							reject(
								new BuildsmithError(
									'ExecutionRequired',
									`sqlite3 exited with ${code}: ${stderr.trim()}`,
									{
										stage: 'publish',
										retrySafe: false
									}
								)
							);
						} else resolve(new Uint8Array(Buffer.concat(chunks)));
					});
				});
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		}
	};
}
