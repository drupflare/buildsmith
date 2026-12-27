// Builds the Joomla runtime a worker checkout loads and writes it over that checkout's assets/joomla.
// The install runs on the worker's interpreter through the worker's MySQL translator, reached over
// node:sqlite. Only runs under bun, next to a worker clone with its dependencies installed.
//
//   bun scripts/prove-runtime-joomla.ts --worker <clone> --joomla <tree> --drupflare <dir> \
//     --rom <dir> --stream-http <dir> --cache <dir> --out <row.json>

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bakeDriver } from '../src/bake/driver';
import { mysqlSetup, type MysqlDatabase, type MysqlReply } from '../src/bake/mysql';
import { overlayFiles } from '../src/bake/overlay';
import type { BakeInput, BakedFile } from '../src/bake/types';
import { bakeJoomlaSite } from '../src/cms/joomla/bake';
import { bakeJoomlaRuntime } from '../src/cms/joomla/runtime';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import type { Host, Runner } from '../src/core/types';
import { sqliteRun } from '../src/hosts/node/interp/sql-run';
import { writeRuntime, type OwnedPath } from '../src/hosts/node/runtime-dir';
import { openSqliteReader } from '../src/hosts/node/sqlite-reader';
import { createNodeHost } from '../src/hosts/node/store';
import { readTree } from '../src/hosts/node/tree-dir';
import { createWasmRunner, type PhpInterpreter } from '../src/php/runner';
import { phpWasmInterpreter, type PhpWasmModule } from '../src/php/wasm';

const MEMORY = 1024 * 1024 * 1024;
const RUN_MS = 60 * 60_000;
const PREFIX = 'jos_';
// paths Buildsmith produces; the rest of the checkout's assets stay as they are
const OWNED: OwnedPath[] = [{ path: 'assets/joomla', dir: true }];

function flag(name: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at < 0 ? undefined : process.argv[at + 1];
	if (value === undefined) throw new Error(`pass --${name}`);
	return resolve(value);
}

const worker = flag('worker');
const joomlaDir = flag('joomla');
const cache = flag('cache');
const out = flag('out');
const siblings = {
	drupflare: flag('drupflare'),
	rom: flag('rom'),
	streamHttp: flag('stream-http')
};
const machine = {
	cpuModel: cpus()[0]?.model ?? 'unknown',
	logicalCpus: cpus().length,
	memoryGb: Math.round(totalmem() / 2 ** 30)
};

interface StageRow {
	stage: string;
	wallMs: number;
	rssMb: number;
	peakRssMb: number;
}
const stages: StageRow[] = [];
const rssMb = () => process.memoryUsage().rss / 2 ** 20;
// maxRSS is kilobytes on linux and the process high-water mark is monotonic
const peakRssMb = () => process.resourceUsage().maxRSS / 1024;

async function timed<T>(stage: string, work: () => Promise<T>): Promise<T> {
	const started = performance.now();
	try {
		return await work();
	} finally {
		stages.push({
			stage,
			wallMs: performance.now() - started,
			rssMb: rssMb(),
			peakRssMb: peakRssMb()
		});
	}
}

const host: Host = createNodeHost({ root: join(cache, 'store') });
const joomla: BakeInput = await timed('read joomla tree', async () => ({
	tree: await readTree(joomlaDir, host),
	blobs: host.blobs
}));
const driverInput = async (dir: string): Promise<BakeInput> => ({
	tree: await readTree(dir, host),
	blobs: host.blobs
});
const driver = await timed('read driver sibling trees', async () => ({
	drupflare: await driverInput(siblings.drupflare),
	rom: await driverInput(siblings.rom),
	streamHttp: await driverInput(siblings.streamHttp)
}));

// the install runs with the driver modules mounted, as the worker's boot mounts them first
const driverMap = JSON.parse(
	new TextDecoder().decode((await bakeDriver(driver, { cms: 'joomla' }))[0]!.bytes)
) as Record<string, string>;
const encoder = new TextEncoder();
const withDriver = await overlayFiles(
	joomla,
	Object.entries(driverMap).map(([path, text]) => ({ path, bytes: encoder.encode(text) }))
);
const tree = await host.trees.put(withDriver.tree.entries);

// the translator, the worker's own MySQL-to-SQLite code, over a node:sqlite file
mkdirSync(cache, { recursive: true });
const dbFile = join(cache, `translator-${Date.now()}.sqlite`);
const db = new DatabaseSync(dbFile);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
const { ensureCatalog, executeMysql } = await import(join(worker, 'src/db/sql/exec.ts'));
const { createDatabaseState, createState } = await import(join(worker, 'src/db/sql/translate.ts'));
const { splitStatements } = await import(join(worker, 'src/db/sql/lexer.ts'));
const codec = await import(join(worker, 'node_modules/@drupflare/durabledb/src/codec.ts'));
const run = sqliteRun(db);
const state = createState({
	db: createDatabaseState(),
	serverVersion: '8.0.17-drupflare',
	sqlMode: 'NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'
});
const atomic = <T>(fn: () => T): T => {
	db.exec('BEGIN');
	try {
		const result = fn();
		db.exec('COMMIT');
		return result;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
};
const translator: MysqlDatabase = {
	run(request) {
		ensureCatalog(run, state);
		if (request.multi === true) {
			const replies: MysqlReply[] = [];
			for (const statement of splitStatements(request.sql)) {
				const reply = executeMysql(statement, run, state, { atomic }) as MysqlReply;
				replies.push(reply);
				if (!reply.ok) break;
			}
			return { ok: true, kind: 'multi', replies };
		}
		return executeMysql(request.sql, run, state, {
			atomic,
			params: request.params as never
		}) as MysqlReply;
	},
	export() {
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		return new Uint8Array(readFileSync(dbFile));
	}
};

/** The worker's stand-ins in the order its boot runs them, each as a whole PHP file. */
async function standIns(): Promise<{ shims: string[]; disabled: readonly string[] }> {
	const shim = (file: string) => import(join(worker, 'src/site/shims', file));
	const assets = await import(join(worker, 'src/site/generated/assets.ts'));
	const sources = [
		(await shim('extensions-fix.ts')).EXTENSIONS_FIX,
		assets.HOST_HELPERS_PHP,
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

const { shims, disabled } = await standIns();
const fiber = await import(join(worker, 'src/site/shims/fiber-shim.ts'));
const { opcacheIni } = await import(join(worker, 'src/runtime/opcache.ts'));
const { default: factory } = await import(join(worker, '.interp/php8.5-worker.unified.mjs'));
const wasm = await WebAssembly.compile(readFileSync(join(worker, '.interp/php8.5.unified.wasm')));
const interpreter: PhpInterpreter = phpWasmInterpreter({
	factory,
	wasm,
	postMountShims: shims,
	shims: [`<?php\n${fiber.FIBER_SHIM}`],
	ini: [
		...opcacheIni(),
		`disable_functions=${disabled.join(',')}`,
		'session.upload_progress.enabled=0',
		'file_uploads=0',
		'expose_php=0',
		'allow_url_include=0',
		'fatal_error_backtraces=0'
	],
	setup: mysqlSetup(translator, { encode: codec.encode, decode: codec.decode }) as (
		booted: PhpWasmModule
	) => void
});
const native = createWasmRunner({
	interpreter,
	host,
	clock: Date.now,
	sliceMs: RUN_MS,
	carryRoots: []
});
const operations = new Map<string, { calls: number; wallMs: number }>();
const runner: Runner = {
	capabilities: native.capabilities,
	async run(...args: Parameters<typeof native.run>) {
		const started = performance.now();
		try {
			return await native.run(...args);
		} finally {
			const name = args[0].operation;
			const row = operations.get(name) ?? { calls: 0, wallMs: 0 };
			row.calls++;
			row.wallMs += performance.now() - started;
			operations.set(name, row);
		}
	}
};

const connection = {
	host: 'bridge',
	name: 'joomla',
	user: 'bridge',
	password: Array.from(randomBytes(16), (b) => b.toString(16).padStart(2, '0')).join(''),
	prefix: PREFIX
};
const site = await timed('site bake (install, scrub)', () =>
	bakeJoomlaSite({
		tree,
		runner,
		host,
		meter: new BudgetMeter(defaultBudget('latency')),
		site: {
			name: 'Joomla Site',
			adminName: 'Site Admin',
			adminUser: 'admin',
			adminEmail: 'admin@example.invalid'
		},
		database: translator,
		connection,
		limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS }
	})
);
const siteBytes = site[0]!.bytes;
db.close();

const files: BakedFile[] = await timed('runtime bake (total)', () =>
	bakeJoomlaRuntime({
		tree: joomla,
		driver,
		database: siteBytes,
		openDatabase: openSqliteReader,
		prefix: PREFIX
	})
);

const report = await timed('write runtime into checkout', async () =>
	writeRuntime(worker, files, { owned: OWNED })
);

const groups: Record<string, number> = {};
for (const file of files) {
	const group = file.path.split('/').slice(0, 3).join('/');
	groups[group] = (groups[group] ?? 0) + 1;
}
const row = {
	worker,
	machine,
	stages: stages.map((stage) => ({ ...stage, wallMs: Math.round(stage.wallMs) })),
	operations: Object.fromEntries(
		[...operations].map(([name, value]) => [
			name,
			{ ...value, wallMs: Math.round(value.wallMs) }
		])
	),
	siteBytes: siteBytes.byteLength,
	files: files.length,
	bytes: files.reduce((sum, file) => sum + file.bytes.byteLength, 0),
	groups,
	written: report.written.length,
	removed: report.removed.length,
	kept: report.kept,
	drifted: report.drifted
};
writeFileSync(out, `${JSON.stringify(row, null, 2)}\n`);
const seconds = (ms: number) => (ms / 1000).toFixed(2);
console.log(
	`machine: ${machine.cpuModel}, ${machine.logicalCpus} logical CPUs, ${machine.memoryGb} GB`
);
console.log('stage\twall_s\trss_MB\tpeak_MB(process)');
for (const stage of stages) {
	console.log(
		`${stage.stage}\t${seconds(stage.wallMs)}\t${stage.rssMb.toFixed(0)}\t${stage.peakRssMb.toFixed(0)}`
	);
}
console.log('php operation\tcalls\twall_s');
for (const [name, value] of operations)
	console.log(`${name}\t${value.calls}\t${seconds(value.wallMs)}`);
console.log(JSON.stringify({ files: row.files, bytes: row.bytes, written: row.written, groups }));
