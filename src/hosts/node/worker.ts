// The worker's runtime pieces a Buildsmith bake runs on: its interpreter glue, the stand-ins its boot
// runs, its MySQL-to-SQLite translator, its Durable Object bridge and its planner statistics. The
// modules are the worker's own TypeScript, so this runs under bun only, from a checkout with its
// dependencies installed.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mysqlSetup, type MysqlDatabase, type MysqlWire } from '../../bake/mysql';
import type { PhpInterpreter } from '../../php/runner';
import { phpWasmInterpreter, type PhpWasmModule, type PhpWasmOptions } from '../../php/wasm';
import { sqliteRun } from './interp/sql-run';

/** the bound parameter cap of the deployed ctx.storage.sql */
const MAX_BINDS = 100;

// the oldest statement is dropped first; a longer text is prepared on every call
const STATEMENT_CACHE = 500;
const STATEMENT_TEXT_CAP = 4096;

/** The ini lines every worker boot writes, after the opcache lines and the disabled functions. */
const BOOT_INI = [
	'session.upload_progress.enabled=0',
	'file_uploads=0',
	'expose_php=0',
	'allow_url_include=0',
	'fatal_error_backtraces=0'
];

/** The interpreter the worker's `.interp` directory holds, with the options the caller sets. */
export async function workerInterpreter(
	worker: string,
	options: Omit<PhpWasmOptions, 'factory' | 'wasm'>
): Promise<PhpInterpreter> {
	const { default: factory } = await import(join(worker, '.interp/php8.5-worker.unified.mjs'));
	// typed here, since neither workers-types nor node declares this call
	const { WebAssembly: api } = globalThis as unknown as {
		WebAssembly: { compile(bytes: Uint8Array): Promise<object> };
	};
	const wasm = await api.compile(readFileSync(join(worker, '.interp/php8.5.unified.wasm')));
	return phpWasmInterpreter({ factory, wasm, ...options });
}

/** The ini lines a worker boot passes: its opcache settings, the disabled functions and the fixed set. */
export async function workerIni(worker: string, disabled: readonly string[]): Promise<string[]> {
	const { opcacheIni } = await import(join(worker, 'src/runtime/opcache.ts'));
	return [...opcacheIni(), `disable_functions=${disabled.join(',')}`, ...BOOT_INI];
}

/** The fiber stand-in every script needs, as a whole PHP file. */
export async function fiberShim(worker: string): Promise<string> {
	const fiber = await import(join(worker, 'src/site/shims/fiber-shim.ts'));
	return `<?php\n${fiber.FIBER_SHIM}`;
}

function asPhp(source: string): string {
	return source.startsWith('<?php') ? source : `<?php\n${source}`;
}

/**
 * The stand-ins the worker's boot runs, in its order, each as a whole PHP file. `hostHelpers` adds
 * the helper file the MySQL and WordPress boots load after the extension fixes.
 */
export async function standIns(
	worker: string,
	options: { hostHelpers: boolean }
): Promise<{ shims: string[]; disabled: readonly string[] }> {
	const shim = (file: string) => import(join(worker, 'src/site/shims', file));
	const codec = await import(join(worker, 'node_modules/@drupflare/durabledb/src/codec.ts'));
	const helpers = options.hostHelpers
		? (await import(join(worker, 'src/site/generated/assets.ts'))).HOST_HELPERS_PHP
		: '';
	const sources = [
		(await shim('extensions-fix.ts')).EXTENSIONS_FIX,
		helpers,
		codec.PHP_CODEC,
		(await shim('mb-fix.ts')).MB_FIX,
		(await shim('iconv-fix.ts')).ICONV_FIX,
		(await shim('zlib-fix.ts')).ZLIB_FIX,
		(await shim('brotli-fix.ts')).BROTLI_FIX,
		(await shim('zstd-fix.ts')).ZSTD_FIX,
		(await shim('curl-fix.ts')).CURL_FIX,
		(await shim('openssl-fix.ts')).OPENSSL_FIX,
		(await shim('argon2-fix.ts')).ARGON2_FIX,
		(await shim('sodium/fix.ts')).SODIUM_FIX,
		(await shim('xmlwriter-fix.ts')).XMLWRITER_FIX,
		(await shim('standin-fix.ts')).STANDIN_FIX,
		(await shim('mysqli-fix.ts')).MYSQLI_FIX
	] as string[];
	const { DISABLED } = await shim('standin-fix.ts');
	return {
		shims: sources.filter((source) => source !== '').map(asPhp),
		disabled: DISABLED
	};
}

type Statement = {
	columns(): { name: string }[];
	all(...params: never[]): unknown[];
	run(...params: never[]): { changes: number | bigint };
};

/** ctx.storage over node:sqlite: the bind cap and the transaction refusal of the deployed object. */
export function storageOver(db: DatabaseSync) {
	const counts = { statements: 0, transactions: 0, rolledBack: 0 };
	const statements = new Map<string, Statement>();
	const prepared = (text: string) => {
		const hit = statements.get(text);
		if (hit) return hit;
		const statement = db.prepare(text) as unknown as Statement;
		if (text.length <= STATEMENT_TEXT_CAP) {
			if (statements.size >= STATEMENT_CACHE)
				statements.delete(statements.keys().next().value!);
			statements.set(text, statement);
		}
		return statement;
	};
	const sql = {
		exec(text: string, ...bindings: unknown[]) {
			counts.statements++;
			if (bindings.length > MAX_BINDS)
				throw new Error('too many SQL variables: SQLITE_ERROR');
			if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(text)) {
				throw new Error('transaction statements are not allowed on ctx.storage.sql');
			}
			// all() returns the rows, so a cached statement is never read after this call
			const rows = prepared(text).all(...(bindings as never[]));
			return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
		}
	};
	const transactionSync = <T>(work: () => T): T => {
		counts.transactions++;
		db.exec('BEGIN');
		try {
			const result = work();
			db.exec('COMMIT');
			return result;
		} catch (error) {
			counts.rolledBack++;
			db.exec('ROLLBACK');
			throw error;
		}
	};
	return { counts, sql, transactionSync };
}

/** The Durable Object bridge and the host installers of the Drupal boot, over a SQLite file. */
export async function drupalBridge(
	worker: string,
	db: DatabaseSync
): Promise<{
	setup: (booted: PhpWasmModule) => void;
	counts: { statements: number; transactions: number; rolledBack: number };
}> {
	const storage = storageOver(db);
	const { SiteDurableObject } = await import(
		join(worker, 'node_modules/@drupflare/durabledb/src/do-sqlite.ts')
	);
	const site = new SiteDurableObject(
		{
			id: { toString: () => 'bake' },
			storage: { sql: storage.sql, transactionSync: storage.transactionSync },
			blockConcurrencyWhile: (work: () => unknown) => work()
		},
		{}
	);
	const { withMask } = await import(
		join(worker, 'node_modules/@drupflare/cartridge/src/mask.ts')
	);
	const shim = (file: string) => import(join(worker, 'src/site/shims', file));
	const zlib = await shim('zlib-fix.ts');
	const brotli = await shim('brotli-fix.ts');
	const zstd = await shim('zstd-fix.ts');
	const sign = await shim('openssl-fix.ts');
	const argon2 = await shim('argon2-fix.ts');
	const sodium = await shim('sodium/lib.ts');
	const setup = (booted: PhpWasmModule) => {
		const binary = booted as unknown as Record<string, unknown>;
		site.installBridge(binary);
		zlib.installZlib(binary, withMask);
		brotli.installBrotli(binary, withMask);
		zstd.installZstd(binary, withMask);
		sign.installSign(binary, withMask);
		argon2.installArgon2(binary, withMask);
		sodium.installSodium(binary, withMask);
	};
	return { setup, counts: storage.counts };
}

/** The worker's MySQL-to-SQLite translator over a node:sqlite file, and the wire it is reached by. */
export async function workerTranslator(
	worker: string,
	file: string
): Promise<{ database: MysqlDatabase; setup: (module: object) => void; close(): void }> {
	const db = new DatabaseSync(file);
	db.exec('PRAGMA journal_mode = WAL');
	db.exec('PRAGMA synchronous = NORMAL');
	const sql = await import(join(worker, 'src/db/sql/exec.ts'));
	const translate = await import(join(worker, 'src/db/sql/translate.ts'));
	const lexer = await import(join(worker, 'src/db/sql/lexer.ts'));
	const codec = await import(join(worker, 'node_modules/@drupflare/durabledb/src/codec.ts'));
	const run = sqliteRun(db);
	const state = translate.createState({
		db: translate.createDatabaseState(),
		serverVersion: '8.0.17-drupflare',
		sqlMode: 'NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'
	});
	const atomic = <T>(work: () => T): T => {
		db.exec('BEGIN');
		try {
			const result = work();
			db.exec('COMMIT');
			return result;
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}
	};
	const database: MysqlDatabase = {
		run(request) {
			sql.ensureCatalog(run, state);
			if (request.multi === true) {
				const replies = [];
				for (const statement of lexer.splitStatements(request.sql)) {
					const reply = sql.executeMysql(statement, run, state, { atomic });
					replies.push(reply);
					if (!reply.ok) break;
				}
				return { ok: true, kind: 'multi', replies };
			}
			return sql.executeMysql(request.sql, run, state, {
				atomic,
				params: request.params as never
			});
		},
		export() {
			db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
			return new Uint8Array(readFileSync(file));
		}
	};
	const wire: MysqlWire = { encode: codec.encode, decode: codec.decode };
	return {
		database,
		setup: mysqlSetup(database, wire),
		close: () => db.close()
	};
}

/**
 * The planner statistics host the WordPress bake reads: a scratch file per open, as the worker's
 * bake does. Statistics files and the in-memory model live under `dir`.
 */
export function statisticsHost(dir: string) {
	const handleOf = (handle: DatabaseSync) => ({
		exec: (text: string) => handle.exec(text),
		all: (text: string, ...params: unknown[]) =>
			(handle.prepare(text) as unknown as Statement).all(...(params as never[])),
		prepare: (text: string) => {
			const statement = handle.prepare(text) as unknown as Statement;
			return { run: (...params: unknown[]) => statement.run(...(params as never[])) };
		}
	});
	let opened = 0;
	return {
		open(bytes: Uint8Array) {
			const file = join(dir, `stats-${opened++}.sqlite`);
			writeFileSync(file, bytes);
			const handle = new DatabaseSync(file);
			return {
				...handleOf(handle),
				bytes: () => {
					handle.exec('PRAGMA wal_checkpoint(TRUNCATE)');
					handle.close();
					return new Uint8Array(readFileSync(file));
				}
			};
		},
		openModel: () => handleOf(new DatabaseSync(':memory:'))
	};
}
