// Builds the Drupal runtime a worker checkout loads and writes it over that checkout's assets. The
// source tree is the checkout's drupal-src, the interpreter and its stand-ins come from the
// checkout's .interp and node_modules, and the three driver packages come from sibling checkouts.
// Only runs under bun, next to a hydrated worker with its dependencies installed.
//
//   bun scripts/prove-runtime.ts --worker <clone> --drupflare <dir> --rom <dir> \
//     --stream-http <dir> --cache <dir> --out <row.json>

import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { overlayFiles } from '../src/bake/overlay';
import type { BakeInput, BakedFile } from '../src/bake/types';
import { bakeDrupalSite } from '../src/cms/drupal/bake';
import { patchDrupalCore } from '../src/cms/drupal/core-patches';
import { drupalCarryRoots, type DrupalDatabase } from '../src/cms/drupal/install';
import { bakeDrupalRuntime } from '../src/cms/drupal/runtime';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import type { Host } from '../src/core/types';
import { writeRuntime, type OwnedPath } from '../src/hosts/node/runtime-dir';
import { openSqliteReader } from '../src/hosts/node/sqlite-reader';
import { createNodeHost } from '../src/hosts/node/store';
import { readTree } from '../src/hosts/node/tree-dir';
import { createWasmRunner, type PhpInterpreter } from '../src/php/runner';
import { phpWasmInterpreter, type PhpWasmModule } from '../src/php/wasm';

const MEMORY = 1024 * 1024 * 1024;
const RUN_MS = 60 * 60_000;
const DRIVER = 'Drupal\\cfw_do_sqlite\\Driver\\Database\\cfw_do_sqlite';
const SETTINGS = String.raw`$class_loader->addPsr4('Drupal\\sqlite\\Driver\\Database\\sqlite\\', $app_root . '/core/modules/sqlite/src/Driver/Database/sqlite/');
require_once $app_root . '/modules/custom/cfw_do_sqlite/src/pdo-shim.php';`;
// the bound parameter cap of the deployed ctx.storage.sql
const MAX_BINDS = 100;
// paths Buildsmith produces. The rest of the hydrated payload (robots.txt, prefill.json, spool,
// boot image, opcache) stays as hydrate left it.
const OWNED: OwnedPath[] = [
	{ path: 'assets/driver.json' },
	{ path: 'assets/core', dir: true },
	{ path: 'assets/modules', dir: true },
	{ path: 'assets/themes', dir: true },
	{ path: 'assets/agg', dir: true },
	{ path: 'assets/drupal-pf/core.pf.json' },
	{ path: 'assets/drupal-pf/core.pf.bin' },
	{ path: 'assets/drupal-sql', dir: true },
	{ path: 'assets/drupal/twig-bake.json' }
];

function flag(name: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at < 0 ? undefined : process.argv[at + 1];
	if (value === undefined) throw new Error(`pass --${name}`);
	return resolve(value);
}

const worker = flag('worker');
const cache = flag('cache');
const out = flag('out');
const siblings = {
	drupflare: flag('drupflare'),
	rom: flag('rom'),
	streamHttp: flag('stream-http')
};
const cpuLimit = process.argv.indexOf('--cpus');
const machine = {
	cpuModel: cpus()[0]?.model ?? 'unknown',
	logicalCpus: cpus().length,
	memoryGb: Math.round(totalmem() / 2 ** 30),
	containerCpus: cpuLimit < 0 ? 'unset' : process.argv[cpuLimit + 1]
};

interface StageRow {
	stage: string;
	wallMs: number;
	rssMb: number;
	/** high-water mark of the process so far, not this stage alone */
	peakRssMb: number;
}
const stages: StageRow[] = [];
const rssMb = () => process.memoryUsage().rss / 2 ** 20;
// process.resourceUsage().maxRSS is kilobytes; the process high-water mark is monotonic
const peakRssMb = () => process.resourceUsage().maxRSS / 1024;

function recordStage(stage: string, ms: number) {
	stages.push({ stage, wallMs: ms, rssMb: rssMb(), peakRssMb: peakRssMb() });
}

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

/** per PHP operation: calls, wall time and the high-water RSS after the last call */
const operations = new Map<string, { calls: number; wallMs: number; peakRssMb: number }>();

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

const host: Host = createNodeHost({ root: join(cache, 'store') });
const source = await timed('read drupal-src tree', () =>
	readTree(join(worker, 'drupal-src'), host)
);
const drupal = await timed('wasm core patches', async () => {
	const patches = await patchDrupalCore({ tree: source, blobs: host.blobs });
	const patched = await overlayFiles({ tree: source, blobs: host.blobs }, patches.files);
	return patched.tree;
});
const driverInput = async (dir: string): Promise<BakeInput> => ({
	tree: await readTree(dir, host),
	blobs: host.blobs
});
const driver = await timed('read driver sibling trees', async () => ({
	drupflare: await driverInput(siblings.drupflare),
	rom: await driverInput(siblings.rom),
	streamHttp: await driverInput(siblings.streamHttp)
}));

// the install runs with the driver the checkout will serve: its driver.json is tracked, so the
// writer leaves it in place
const served = readFileSync(join(worker, 'assets/driver.json'));
const driverMap = JSON.parse(served.toString('utf8')) as Record<string, string>;
const encoder = new TextEncoder();
const withDriver = await overlayFiles(
	{ tree: drupal, blobs: host.blobs },
	Object.entries(driverMap).map(([path, text]) => ({ path, bytes: encoder.encode(text) }))
);
const tree = await host.trees.put(withDriver.tree.entries);

mkdirSync(cache, { recursive: true });
const databaseFile = join(cache, `site-${Date.now()}.sqlite`);
const db = new Database(databaseFile);
const fake = storage(db);
const { SiteDurableObject } = await import(
	join(worker, 'node_modules/@drupflare/durabledb/src/do-sqlite.ts')
);
const site = new SiteDurableObject(
	{
		id: { toString: () => 'prove-runtime' },
		storage: { sql: fake.sql, transactionSync: fake.transactionSync },
		blockConcurrencyWhile: (work: () => unknown) => work()
	},
	{}
);

/** The JS-side bridges the worker's boot installs on the binary (src/do/boot/php.ts, zlib to sodium). */
async function hostInstallers(): Promise<(binary: Record<string, unknown>) => void> {
	const shim = (file: string) => import(join(worker, 'src/site/shims', file));
	const { withMask } = await import(
		join(worker, 'node_modules/@drupflare/cartridge/src/mask.ts')
	);
	const zlib = await shim('zlib-fix.ts');
	const brotli = await shim('brotli-fix.ts');
	const zstd = await shim('zstd-fix.ts');
	const sign = await shim('openssl-fix.ts');
	const argon2 = await shim('argon2-fix.ts');
	const sodium = await shim('sodium/lib.ts');
	return (binary) => {
		zlib.installZlib(binary, withMask);
		brotli.installBrotli(binary, withMask);
		zstd.installZstd(binary, withMask);
		sign.installSign(binary, withMask);
		argon2.installArgon2(binary, withMask);
		sodium.installSodium(binary, withMask);
	};
}

const { shims, disabled } = await standIns();
// required before every script, as the worker prepends it to each fragment; the patched core
// calls PhpWasmSyncFiber, and a real Fiber aborts under emscripten
const fiber = await import(join(worker, 'src/site/shims/fiber-shim.ts'));
const hostInstall = await hostInstallers();
const { opcacheIni } = await import(join(worker, 'src/runtime/opcache.ts'));
const { default: factory } = await import(join(worker, '.interp/php8.5-worker.unified.mjs'));
const wasm = await WebAssembly.compile(readFileSync(join(worker, '.interp/php8.5.unified.wasm')));
const interpreter: PhpInterpreter = phpWasmInterpreter({
	factory,
	wasm,
	// the worker mounts the tree here, and the container cache key holds the path
	root: '/drupal',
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
	setup: (booted: PhpWasmModule) => {
		site.installBridge(booted as unknown as Record<string, unknown>);
		hostInstall(booted as unknown as Record<string, unknown>);
	}
});
const native = createWasmRunner({
	interpreter,
	host,
	clock: Date.now,
	sliceMs: RUN_MS,
	carryRoots: drupalCarryRoots('.')
});
// times each PHP call by its operation, so install and Twig separate inside the site bake
const runner = {
	capabilities: native.capabilities,
	async run(...args: Parameters<typeof native.run>) {
		const started = performance.now();
		try {
			return await native.run(...args);
		} finally {
			const name = args[0].operation;
			const row = operations.get(name) ?? { calls: 0, wallMs: 0, peakRssMb: 0 };
			row.calls++;
			row.wallMs += performance.now() - started;
			row.peakRssMb = peakRssMb();
			operations.set(name, row);
		}
	}
};

const database: DrupalDatabase = {
	driver: DRIVER,
	form: { database: 'durable-object' },
	settingsPhp: SETTINGS
};
// the worker restores the packed container only under the digest it was built with
const driverDigest = /DRIVER_DIGEST = '([0-9a-f]+)'/.exec(
	readFileSync(join(worker, 'src/ops/driver-digest.ts'), 'utf8')
)?.[1];
const siteFiles = await timed('site bake (install, post-install, Twig)', () =>
	bakeDrupalSite({
		tree,
		driverDigest,
		runner,
		host,
		meter: new BudgetMeter(defaultBudget('latency')),
		targetPhpMinor: 5,
		database,
		readDatabase: async () => new Uint8Array(readFileSync(databaseFile)),
		limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS },
		onStage: (stage, ms) => recordStage(`site: ${stage}`, ms)
	})
);
db.close();

const files: BakedFile[] = await timed('runtime bake (total)', () =>
	bakeDrupalRuntime({
		tree: { tree: drupal, blobs: host.blobs },
		driver,
		site: siteFiles,
		openDatabase: openSqliteReader,
		containerDigest: driverDigest,
		onStage: (stage, ms) => recordStage(`runtime: ${stage}`, ms)
	})
);

const report = await timed('write runtime into checkout', async () =>
	writeRuntime(worker, files, { owned: OWNED })
);
// the worker stamps a migrated site with this pin; a stale one holds it until an alarm reconciles
const pin = join(worker, 'src/ops/container-digest.ts');
writeFileSync(
	pin,
	readFileSync(pin, 'utf8').replace(
		/(PACKED_CONTAINER_DIGEST: string = ')[0-9a-f]*'/,
		`$1${driverDigest}'`
	)
);
const groups: Record<string, number> = {};
for (const file of files) {
	const group = file.path.split('/').slice(0, 2).join('/');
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
	siteFiles: siteFiles.length,
	files: files.length,
	bytes: files.reduce((sum, file) => sum + file.bytes.byteLength, 0),
	groups,
	sql: fake.counts,
	written: report.written.length,
	removed: report.removed.length,
	kept: report.kept,
	drifted: report.drifted
};
writeFileSync(out, `${JSON.stringify(row, null, 2)}\n`);
const seconds = (ms: number) => (ms / 1000).toFixed(2);
const mb = (value: number) => value.toFixed(0);
console.log(
	`machine: ${machine.cpuModel}, ${machine.logicalCpus} logical CPUs, ${machine.memoryGb} GB, ` +
		`container --cpus ${machine.containerCpus}`
);
console.log('stage\twall_s\trss_MB\tpeak_MB(process)');
for (const stage of stages) {
	console.log(
		`${stage.stage}\t${seconds(stage.wallMs)}\t${mb(stage.rssMb)}\t${mb(stage.peakRssMb)}`
	);
}
console.log('php operation\tcalls\twall_s\tpeak_MB(process)');
for (const [name, value] of operations) {
	console.log(`${name}\t${value.calls}\t${seconds(value.wallMs)}\t${mb(value.peakRssMb)}`);
}
console.log(JSON.stringify({ files: row.files, bytes: row.bytes, written: row.written }));
