// Installs a stock Drupal standard site on a php-wasm build, through the rom database driver into
// a SQLite database, and writes one JSON row with what it took. The interpreter, its stand-ins and
// the SQL bridge are read from a worker checkout, so this only runs under bun.
//
//   bun scripts/prove-wasm-install.ts --worker ../worker --rom ../rom --cache <dir> --out <row.json>
//
// The stock tree is built once and reused from --cache; each run installs into a fresh database.

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { drupalCarryRoots, provisionDrupal } from '../src/cms/drupal/install';
import { stockProject } from '../src/cms/drupal/project/build';
import { prepareProject } from '../src/composer/project';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import type { Host, Policy, TreeEntry, TreeHandle } from '../src/core/types';
import { createNodeHost } from '../src/hosts/node/store';
import { planMount } from '../src/php/mount';
import { createWasmRunner, type PhpInterpreter } from '../src/php/runner';
import { phpWasmInterpreter, type PhpWasmModule } from '../src/php/wasm';
import { putBytes } from '../src/storage/cas';

const MEMORY = 1024 * 1024 * 1024;
const RUN_MS = 60 * 60_000;
const ROM_DIR = 'web/modules/contrib/cfw_do_sqlite';
const DRIVER = 'Drupal\\cfw_do_sqlite\\Driver\\Database\\cfw_do_sqlite';
const SETTINGS = String.raw`$class_loader->addPsr4('Drupal\\sqlite\\Driver\\Database\\sqlite\\', $app_root . '/core/modules/sqlite/src/Driver/Database/sqlite/');
require_once $app_root . '/modules/contrib/cfw_do_sqlite/src/pdo-shim.php';`;
// the bound parameter cap of the deployed ctx.storage.sql
const MAX_BINDS = 100;

function flag(name: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at < 0 ? undefined : process.argv[at + 1];
	if (value === undefined) throw new Error(`pass --${name}`);
	return resolve(value);
}

const worker = flag('worker');
const rom = flag('rom');
const cache = flag('cache');
const out = flag('out');

async function stockTree(host: Host): Promise<TreeHandle> {
	const marker = join(cache, 'stock-tree');
	if (existsSync(marker)) {
		const digest = readFileSync(marker, 'utf8') as TreeHandle['digest'];
		if ((await host.trees.get(digest)) !== null) return { digest };
	}
	const policy: Policy = {
		lock: 'prefer',
		objective: 'latency',
		compression: { mode: 'none' },
		trustScope: 'prove-wasm-install',
		budget: defaultBudget('latency')
	};
	const project = stockProject();
	const lock = JSON.parse(project.lock!) as { packages: { type: string; dist?: unknown }[] };
	const prepared = await prepareProject({
		composerJson: `${JSON.stringify(project.composerJson, null, 4)}\n`,
		lock: JSON.stringify(lock, null, 4),
		host,
		meter: new BudgetMeter(policy.budget),
		policy,
		dev: false
		// library discovery parses the deliberately broken yaml in core's own test fixtures
	});
	await host.trees.put(prepared.manifest.entries);
	writeFileSync(marker, prepared.manifest.digest);
	return { digest: prepared.manifest.digest };
}

/** The stock tree with the rom driver copied where composer would install it. */
async function withRom(host: Host, tree: TreeHandle): Promise<TreeHandle> {
	const manifest = (await host.trees.get(tree.digest))!;
	const sources = readdirSync(join(rom, 'src'), { recursive: true, withFileTypes: true })
		.filter((item) => item.isFile())
		.map((item) => join(item.parentPath, item.name).slice(rom.length + 1));
	const entries: TreeEntry[] = [...manifest.entries];
	for (const path of ['cfw_do_sqlite.info.yml', ...sources]) {
		const bytes = new Uint8Array(readFileSync(join(rom, path)));
		entries.push({
			path: `${ROM_DIR}/${path}`,
			mode: '100644',
			size: bytes.byteLength,
			digest: await putBytes(host.blobs, bytes)
		});
	}
	return { digest: (await host.trees.put(entries)).digest };
}

/** ctx.storage over bun:sqlite, with the two refusals of the deployed object that bun lacks. */
function storage(db: Database) {
	const counts = { statements: 0, transactions: 0, rolledBack: 0 };
	const sql = {
		exec(text: string, ...bindings: unknown[]) {
			counts.statements++;
			if (bindings.length > MAX_BINDS)
				throw new Error('too many SQL variables: SQLITE_ERROR');
			if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(text)) {
				throw new Error('transaction statements are not allowed on ctx.storage.sql');
			}
			const rows = db.query(text).all(...(bindings as never[])) as object[];
			return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
		}
	};
	const transactionSync = <T>(work: () => T): T => {
		counts.transactions++;
		try {
			return db.transaction(work)();
		} catch (error) {
			counts.rolledBack++;
			throw error;
		}
	};
	return { counts, sql, transactionSync };
}

/** The worker's stand-ins in the order its boot runs them, each as a whole PHP file. */
async function standIns(): Promise<{ shims: string[]; disabled: readonly string[] }> {
	const shim = (file: string) => import(join(worker, 'src/site/shims', file));
	const codec = await import(join(worker, 'node_modules/@drupflare/durabledb/src/codec.ts'));
	const sources = [
		(await shim('extensions-fix.ts')).EXTENSIONS_FIX,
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
		shims: sources.filter((source) => source !== '').map((source) => `<?php\n${source}`),
		disabled: DISABLED
	};
}

interface Probe {
	peakBytes: number;
	peakUsedBytes: number;
	memoryLimit: string;
	phpVersion: string;
}

/** Reads PHP's peak memory from the same interpreter once the script has stopped. */
function probed(
	inner: PhpInterpreter,
	booted: () => PhpWasmModule,
	record: (probe: Probe) => void
): PhpInterpreter {
	const read = async () => {
		const module = booted();
		const code = `?><?php file_put_contents('/probe.json', json_encode([
	'peakBytes' => memory_get_peak_usage(true), 'peakUsedBytes' => memory_get_peak_usage(false),
	'memoryLimit' => ini_get('memory_limit'), 'phpVersion' => PHP_VERSION]));`;
		await module.ccall('pib_run', 'number', ['string'], [code], { async: true });
		record(JSON.parse(new TextDecoder().decode(module.FS.readFile('/probe.json'))) as Probe);
	};
	return {
		capabilities: inner.capabilities,
		async boot(bootPlan, prelude) {
			const session = await inner.boot(bootPlan, prelude);
			return {
				...session,
				async run(...args) {
					try {
						return await session.run(...args);
					} finally {
						await read().catch((error) =>
							console.error('probe failed:', String(error))
						);
					}
				}
			};
		}
	};
}

mkdirSync(cache, { recursive: true });
const host = createNodeHost({ root: join(cache, 'store') });
const buildStarted = Date.now();
const tree = await withRom(host, await stockTree(host));
const buildSeconds = (Date.now() - buildStarted) / 1000;
const treeFiles = (await host.trees.get(tree.digest))!.entries.length;
console.error(`tree ready: ${treeFiles} files in ${buildSeconds}s`);

const databaseFile = join(cache, `site-${Date.now()}.sqlite`);
const db = new Database(databaseFile);
const fake = storage(db);
const { SiteDurableObject } = await import(
	join(worker, 'node_modules/@drupflare/durabledb/src/do-sqlite.ts')
);
const site = new SiteDurableObject(
	{
		id: { toString: () => 'prove' },
		storage: { sql: fake.sql, transactionSync: fake.transactionSync },
		blockConcurrencyWhile: (work: () => unknown) => work()
	},
	{}
);

const { shims, disabled } = await standIns();
const { opcacheIni } = await import(join(worker, 'src/runtime/opcache.ts'));
// the tree is held in the javascript heap by MEMFS, outside the linear memory reported below
const mountedBytes = planMount((await host.trees.get(tree.digest))!, {
	carryRoots: []
}).files.reduce((sum, file) => sum + file.size, 0);
const { default: factory } = await import(join(worker, '.interp/php8.5-worker.unified.mjs'));
const wasm = await WebAssembly.compile(readFileSync(join(worker, '.interp/php8.5.unified.wasm')));

let module: PhpWasmModule | undefined;
let memory: WebAssembly.Memory | undefined;
let initialLinearBytes = 0;
let probe: Probe | undefined;
const polls = process.argv.indexOf('--polls');
const sliceSeconds: number[] = [];
let sliceStarted = 0;
const interpreter = probed(
	phpWasmInterpreter({
		factory,
		wasm,
		shims,
		...(polls < 0 ? {} : { slicePolls: Number(process.argv[polls + 1]) }),
		settle: () => {
			sliceStarted = performance.now();
		},
		ini: [
			...opcacheIni(),
			`disable_functions=${disabled.join(',')}`,
			'session.upload_progress.enabled=0',
			'file_uploads=0',
			'expose_php=0',
			'allow_url_include=0',
			'fatal_error_backtraces=0'
		],
		imports: (imports) => {
			memory = (imports.env as { memory?: WebAssembly.Memory }).memory;
			initialLinearBytes = memory?.buffer.byteLength ?? 0;
		},
		setup: (booted) => {
			module = booted;
			site.installBridge(booted as unknown as Record<string, unknown>);
		}
	}),
	() => module!,
	(value) => (probe = value)
);

const native = createWasmRunner({
	interpreter,
	host,
	clock: Date.now,
	sliceMs: RUN_MS,
	carryRoots: drupalCarryRoots('web'),
	onEvent: (event) => {
		if (/^slice \d+ (cut|finished)$/.test(event.message)) {
			sliceSeconds.push((performance.now() - sliceStarted) / 1000);
		}
	}
});
let output = '';
const runner = {
	capabilities: native.capabilities,
	run: async (...args: Parameters<typeof native.run>) => {
		const result = await native.run(...args);
		output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
		return result;
	}
};

const installStarted = Date.now();
let finished = false;
let reportTables: number | null = null;
let taskSeconds: Record<string, number> | undefined;
let failure: string | null = null;
try {
	const outcome = await provisionDrupal({
		tree,
		profile: 'standard',
		site: { name: 'Wasm install' },
		database: { driver: DRIVER, form: { database: 'durable-object' }, settingsPhp: SETTINGS },
		runner,
		host,
		meter: new BudgetMeter(defaultBudget('latency')),
		limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS }
	});
	finished = true;
	reportTables = outcome.report.tables;
	taskSeconds = outcome.report.taskSeconds;
} catch (error) {
	failure = error instanceof Error ? error.message : String(error);
}
const installSeconds = (Date.now() - installStarted) / 1000;

const count = (query: string) => {
	try {
		return (db.query(query).get() as { n: number }).n;
	} catch {
		return null;
	}
};
const fatal = output
	.split('\n')
	.find((line) => /Fatal error|Parse error|Uncaught|Allowed memory size/.test(line));
const row = {
	finished,
	fatal: fatal?.trim() ?? null,
	failure: failure?.slice(-3000) ?? null,
	tables: count("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'"),
	reportTables,
	users: count('SELECT COUNT(*) AS n FROM users'),
	configRows: count('SELECT COUNT(*) AS n FROM config'),
	routes: count('SELECT COUNT(*) AS n FROM router'),
	databaseBytes: count(
		'SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()'
	),
	sql: fake.counts,
	treeFiles,
	mountedBytes,
	buildSeconds,
	installSeconds,
	taskSeconds,
	slices: sliceSeconds.length,
	longestSliceSeconds: Math.max(0, ...sliceSeconds),
	php: probe ?? null,
	initialLinearBytes,
	linearBytes: memory?.buffer.byteLength ?? null,
	tail: finished ? null : output.trim().slice(-2000)
};
writeFileSync(out, `${JSON.stringify(row, null, 2)}\n`);
console.log(JSON.stringify(row, null, 2));
process.exit(finished ? 0 : 1);
