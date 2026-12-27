// Builds the WordPress runtime a worker checkout loads, writes it over that checkout's assets, then
// boots the checkout under wrangler dev and requests /, /wp-login.php and one static file. The
// interpreter, its stand-ins and the MySQL translator come from the checkout; the WordPress tree is
// the release its config/wordpress.lock.json pins; the drupflare sources are a git archive.
//
//   bun scripts/prove-runtime-wordpress.ts --worker <clone> --wp-src <dir> --drupflare <dir> \
//     --rom <dir> --stream-http <dir> --cache <dir> --out <row.json>

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type DriverSources } from '../src/bake/driver';
import { mysqlSetup, type MysqlDatabase, type MysqlReply } from '../src/bake/mysql';
import type { BakedFile } from '../src/bake/types';
import { bakeWordPressSite } from '../src/cms/wordpress/bake';
import { bakeWordPressRuntime, WORDPRESS_SALT_NAMES } from '../src/cms/wordpress/runtime';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import type { Runner, TreeEntry, TreeHandle } from '../src/core/types';
import { sqliteRun } from '../src/hosts/node/interp/sql-run';
import { writeRuntime } from '../src/hosts/node/runtime-dir';
import { openSqliteReader } from '../src/hosts/node/sqlite-reader';
import { createNodeHost } from '../src/hosts/node/store';
import { readTree } from '../src/hosts/node/tree-dir';
import { randomSecret, storedTree } from '../src/php/job';
import { createWasmRunner, type PhpInterpreter } from '../src/php/runner';
import { phpWasmInterpreter } from '../src/php/wasm';
import { putBytes } from '../src/storage/cas';

const MEMORY = 1024 * 1024 * 1024;
const RUN_MS = 60 * 60_000;
const PORT = 8799;
const ORIGIN = `http://localhost:${PORT}`;
const AUTOLOAD = String.raw`<?php
spl_autoload_register(function ($class) {
	$prefix = 'Drupal\\drupflare\\';
	if (strncmp($class, $prefix, strlen($prefix)) !== 0) return;
	$file = '/project/drupflare-src/' . str_replace('\\', '/', substr($class, strlen($prefix))) . '.php';
	if (is_file($file)) require $file;
});`;

function flag(name: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at < 0 ? undefined : process.argv[at + 1];
	if (value === undefined) throw new Error(`pass --${name}`);
	return resolve(value);
}

const worker = flag('worker');
const wpSrc = flag('wp-src');
const cache = flag('cache');
const out = flag('out');
const drupflare = flag('drupflare');
const siblings = { rom: flag('rom'), streamHttp: flag('stream-http') };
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

const operations = new Map<string, { calls: number; wallMs: number; peakRssMb: number }>();

const hex = () => randomBytes(32).toString('hex');

function wpConfig(): string {
	return [
		'<?php',
		"define( 'DB_NAME', 'wordpress' );",
		"define( 'DB_USER', 'bridge' );",
		"define( 'DB_PASSWORD', '' );",
		"define( 'DB_HOST', 'bridge' );",
		"define( 'DB_CHARSET', 'utf8mb4' );",
		"define( 'DB_COLLATE', '' );",
		...WORDPRESS_SALT_NAMES.map((name) => `define( '${name}', '${hex()}' );`),
		"$table_prefix = 'wp_';",
		"define( 'WP_HOME', 'http://wordpress.invalid' );",
		"define( 'WP_SITEURL', 'http://wordpress.invalid' );",
		"define( 'DISALLOW_FILE_MODS', true );",
		"define( 'DISABLE_WP_CRON', true );",
		"define( 'WP_HTTP_BLOCK_EXTERNAL', true );",
		"if ( ! defined( 'ABSPATH' ) ) {",
		"\tdefine( 'ABSPATH', __DIR__ . '/' );",
		'}',
		"require_once ABSPATH . 'wp-settings.php';",
		''
	].join('\n');
}

const host = createNodeHost({ root: join(cache, 'store') });
const encoder = new TextEncoder();

// the release tree and the prepared config; the bake tree adds the drupflare sources it autoloads
const release = await timed('read wordpress source tree', () => readTree(wpSrc, host));
const configBytes = encoder.encode(wpConfig());
const configEntry: TreeEntry = {
	path: 'wp-config.php',
	mode: '100644',
	size: configBytes.byteLength,
	digest: await putBytes(host.blobs, configBytes)
};
const runtimeEntries = [...release.entries.filter((e) => e.path !== 'wp-config.php'), configEntry];
const runtimeHandle: TreeHandle = await host.trees.put(runtimeEntries);

const drupflareSrc = await timed('read drupflare sources', () =>
	readTree(join(drupflare, 'src'), host)
);
const autoloadedSources = drupflareSrc.entries
	.filter((e) => e.path.endsWith('.php'))
	.map((e) => ({ ...e, path: `drupflare-src/${e.path}` }));
const bakeHandle: TreeHandle = await host.trees.put([...runtimeEntries, ...autoloadedSources]);

const bridge: BakedFile[] = ['db.php', 'Bridge.php'].map((name) => ({
	path: `wp-content/${name}`,
	bytes: new Uint8Array(readFileSync(join(drupflare, 'src/Wp', name)))
}));

const siblingInput = async (dir: string) => ({
	tree: await readTree(dir, host),
	blobs: host.blobs
});
const driver: DriverSources = await timed('read driver sibling trees', async () => ({
	drupflare: await siblingInput(drupflare),
	rom: await siblingInput(siblings.rom),
	streamHttp: await siblingInput(siblings.streamHttp)
}));

const dbFile = join(cache, `translator-${Date.now()}.sqlite`);
mkdirSync(cache, { recursive: true });
const db = new DatabaseSync(dbFile);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');

const sql = await import(join(worker, 'src/db/sql/exec.ts'));
const translate = await import(join(worker, 'src/db/sql/translate.ts'));
const lexer = await import(join(worker, 'src/db/sql/lexer.ts'));
const codec = await import(join(worker, 'node_modules/@drupflare/durabledb/src/codec.ts'));
const { opcacheIni } = await import(join(worker, 'src/runtime/opcache.ts'));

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
const translator: MysqlDatabase = {
	run(request) {
		sql.ensureCatalog(run, state);
		if (request.multi === true) {
			const replies: MysqlReply[] = [];
			for (const statement of lexer.splitStatements(request.sql)) {
				const reply = sql.executeMysql(statement, run, state, { atomic }) as MysqlReply;
				replies.push(reply);
				if (!reply.ok) break;
			}
			return { ok: true, kind: 'multi', replies };
		}
		return sql.executeMysql(request.sql, run, state, {
			atomic,
			params: request.params as never
		}) as MysqlReply;
	},
	export() {
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		return new Uint8Array(readFileSync(dbFile));
	}
};

// the planner statistics are modelled on a scratch file per open, as the worker's bake does
const sqliteHandle = (handle: DatabaseSync) => ({
	exec: (text: string) => handle.exec(text),
	all: (text: string, ...params: unknown[]) =>
		handle.prepare(text).all(...(params as never[])) as never,
	prepare: (text: string) => {
		const statement = handle.prepare(text);
		return { run: (...params: unknown[]) => statement.run(...(params as never[])) };
	}
});
const statsHost = {
	open(bytes: Uint8Array) {
		const file = join(cache, `stats-${Date.now()}.sqlite`);
		writeFileSync(file, bytes);
		const handle = new DatabaseSync(file);
		return {
			...sqliteHandle(handle),
			bytes: () => {
				handle.exec('PRAGMA wal_checkpoint(TRUNCATE)');
				handle.close();
				return new Uint8Array(readFileSync(file));
			}
		};
	},
	openModel: () => sqliteHandle(new DatabaseSync(':memory:'))
};

const shim = (file: string) => import(join(worker, 'src/site/shims', file));
const assets = await import(join(worker, 'src/site/generated/assets.ts'));
const shimSources = [
	AUTOLOAD,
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
const shims = shimSources
	.filter((source) => source !== '')
	.map((source) => (source.startsWith('<?php') ? source : `<?php\n${source}`));

const { default: factory } = await import(join(worker, '.interp/php8.5-worker.unified.mjs'));
const wasm = await WebAssembly.compile(readFileSync(join(worker, '.interp/php8.5.unified.wasm')));
const interpreter: PhpInterpreter = phpWasmInterpreter({
	factory,
	wasm,
	shims,
	setup: mysqlSetup(translator, { encode: codec.encode, decode: codec.decode }),
	ini: [
		...opcacheIni(),
		`disable_functions=${(DISABLED as readonly string[]).join(',')}`,
		'session.upload_progress.enabled=0',
		'file_uploads=0',
		'expose_php=0',
		'allow_url_include=0',
		'fatal_error_backtraces=0'
	]
});
const native = createWasmRunner({
	interpreter,
	host,
	clock: Date.now,
	sliceMs: RUN_MS,
	carryRoots: []
});
const runner: Runner = {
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

const site = await timed('site bake (install, permalinks, rules, scrub)', () =>
	bakeWordPressSite({
		tree: bakeHandle,
		runner,
		host,
		meter: new BudgetMeter(defaultBudget('latency')),
		limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS },
		mysql: { database: translator, files: bridge, statistics: statsHost as never }
	})
);
db.close();

const runtimeTree = { tree: await storedTree(host, runtimeHandle), blobs: host.blobs };
const files = await timed('runtime bake (pack, driver, sql chunks)', () =>
	bakeWordPressRuntime({
		tree: runtimeTree,
		driver,
		site,
		openDatabase: openSqliteReader
	})
);

const report = await timed('write runtime into checkout', async () =>
	writeRuntime(worker, files, { owned: [{ path: 'assets/wordpress', dir: true }] })
);

// the worker refuses a pack whose pin differs from the bytes it stages (src/ops/cold/pack.ts)
const pack = readFileSync(join(worker, 'assets/wordpress/pf/core.pf.bin'));
const pin = { digest: createHash('sha256').update(pack).digest('hex'), length: pack.byteLength };
const generated = join(worker, 'src/ops/generated/core-pack.ts');
writeFileSync(
	generated,
	readFileSync(generated, 'utf8')
		.replace(
			/WORDPRESS_PACK_DIGEST = '[0-9a-f]{64}'/,
			`WORDPRESS_PACK_DIGEST = '${pin.digest}'`
		)
		.replace(/WORDPRESS_PACK_LENGTH = \d+/, `WORDPRESS_PACK_LENGTH = ${pin.length}`)
);

const serveLog = join(cache, 'wrangler.log');
async function serve(): Promise<{
	boot: { readyMs: number } | { error: string };
	requests: Record<string, unknown>[];
}> {
	const config = JSON.parse(readFileSync(join(worker, 'wrangler.jsonc'), 'utf8'));
	delete config.build;
	writeFileSync(join(worker, 'wrangler.wp.jsonc'), JSON.stringify(config, null, 1));
	writeFileSync(serveLog, '');
	const started = performance.now();
	const child = spawn(
		'node',
		[
			join(worker, 'node_modules/wrangler/bin/wrangler.js'),
			'dev',
			'-c',
			'wrangler.wp.jsonc',
			'--ip',
			'127.0.0.1',
			'--port',
			String(PORT),
			'--inspector-port',
			'9799',
			'--var',
			'CMS:wordpress',
			'--var',
			'PLAN:paid',
			'--var',
			`SITE_ORIGIN:${ORIGIN}`,
			'--var',
			'SQL_CHUNK_PREFIX:wordpress/sql',
			'--persist-to',
			join(cache, `persist-${Date.now()}`)
		],
		{
			cwd: worker,
			env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
			stdio: ['ignore', 'pipe', 'pipe']
		}
	);
	let exited = false;
	child.on('exit', () => (exited = true));
	const onChunk = (chunk: Buffer) => appendFileSync(serveLog, chunk);
	child.stdout?.on('data', onChunk);
	child.stderr?.on('data', onChunk);

	try {
		let ready = false;
		while (!ready && !exited && performance.now() - started < 300_000) {
			await Bun.sleep(500);
			ready = readFileSync(serveLog, 'utf8').includes('Ready on');
		}
		if (!ready) {
			return {
				boot: { error: exited ? 'wrangler exited before ready' : 'not ready in 300 s' },
				requests: []
			};
		}
		const readyMs = performance.now() - started;

		const requests: Record<string, unknown>[] = [];
		const send = async (label: string, path: string, init?: RequestInit) => {
			const sent = performance.now();
			try {
				const res = await fetch(`${ORIGIN}${path}`, {
					redirect: 'manual',
					signal: AbortSignal.timeout(120_000),
					...init
				});
				const body = new Uint8Array(await res.arrayBuffer());
				const text = new TextDecoder().decode(body);
				const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1];
				requests.push({
					label,
					path,
					status: res.status,
					bytes: body.byteLength,
					contentType: res.headers.get('content-type'),
					setup: res.headers.get('x-cfw-setup'),
					title: title ?? null,
					preview: res.status >= 300 ? text.slice(0, 80) : undefined,
					ms: Math.round(performance.now() - sent)
				});
				return { status: res.status, text };
			} catch (error) {
				requests.push({
					label,
					path,
					error: (error as Error).message,
					ms: Math.round(performance.now() - sent)
				});
				return undefined;
			}
		};

		await send('before claim', '/');
		const claim = await send('claim', '/firstrun', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				adminName: 'owner',
				adminMail: 'owner@example.test',
				adminPass: randomSecret(24),
				siteName: 'Buildsmith WordPress proof'
			})
		});
		const claimed = claim?.status === 200 ? (JSON.parse(claim.text) as object) : undefined;
		requests[requests.length - 1]!.keys = claimed ? Object.keys(claimed) : undefined;
		await send('front page', '/');
		await send('login page', '/wp-login.php');
		await send('static file', '/wp-includes/css/dashicons.min.css');
		await send('admin redirect', '/wp-admin/');
		return { boot: { readyMs: Math.round(readyMs) }, requests };
	} finally {
		child.kill('SIGINT');
		for (let i = 0; i < 20 && !exited; i++) await Bun.sleep(250);
		if (!exited) child.kill('SIGKILL');
	}
}

const served = await timed('wrangler dev boot and requests', async () => serve());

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
	siteBytes: site[0]?.bytes.byteLength ?? 0,
	files: files.length,
	bytes: files.reduce((sum, file) => sum + file.bytes.byteLength, 0),
	groups,
	pin,
	written: report.written.length,
	removed: report.removed.length,
	kept: report.kept,
	drifted: report.drifted,
	served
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
console.log(JSON.stringify({ files: row.files, bytes: row.bytes, groups, served }));
