import { BuildsmithError, type ErrorCode } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { ExecutionResult, Host, TreeEntry, TreeHandle } from '../../core/types';
import { convertDumpBytes, ConvertError, type Dialect } from '../../db';
import { isCloudKeyName } from '../../migrate/secret-patterns';
import { overlayOutputs, type PhpRun, readReport, runPhp, storedTree } from '../../php/job';
import { putBytes } from '../../storage/cas';
import { buildManifest } from '../../storage/manifest';
import { deliveryPackages, type Omitted, preparedFromTree } from './delivery';
import { requireUpdateTree, SETTINGS_PHP, siteDirOf } from './update';

/** The operation name a runner must list in its capabilities to import a Drupal site. */
export const IMPORT_OPERATION = 'import-drupal-site';

const ANACHRON = 'vendor/drupflare/anachron';
const CONVERTER = 'bin/convert-site.php';
const SITE_CONVERTER = 'src/Drupal/Migrate/SiteConverter.php';
const RUNTIME = /^(?:src\/|bin\/|composer\.json$)/;
const SOURCE_SQLITE = 'tmp/buildsmith-source.sqlite';
const SOURCE_SQL = 'tmp/buildsmith-source.sql';
const REPORT_PATH = 'tmp/buildsmith-import.json';
const DATABASE_FILES = /^\.ht\.sqlite(?:-wal|-shm)?$/;
// the converter's 100000 default guards a Durable Object restore; the source file is plain sqlite
const SQLITE_STATEMENT_CHARS = 2 ** 31;
const enc = new TextEncoder();

// the converter's report, which anachron prints on stdout; `error` is set when it refused or failed
export type ConverterReport = { error?: string; [key: string]: unknown };

/** The source database: SQLite bytes, or a dump that is converted to SQL and run into a new file. */
export type ImportSource =
	{ sqlite: Uint8Array } | { dump: Uint8Array; from: Exclude<Dialect, 'sqlite'> };

/** Options for {@link importSite}. */
export interface ImportSiteOptions extends PhpRun {
	/** The installed target, a stock core from `provisionDrupal`. */
	tree: TreeHandle;
	/** Tree-relative web root, `.` or a directory name. Use `ProvisionOutcome.webroot`. */
	webroot: string;
	/** Tree-relative site database, replaced on success. Use `ProvisionOutcome.databasePath`. */
	database: string;
	source: ImportSource;
	/** The uploaded source tree. Its modules, themes and profiles are copied in unchanged. */
	sourceTree: TreeHandle;
	/** The source's files directory, copied into the target's site files directory. */
	filesTree?: TreeHandle;
	/** anachron's runtime: the `src/`, `bin/` and `composer.json` of the `drupflare/anachron` checkout. */
	anachron: TreeHandle;
}

/** What {@link importSite} did. */
export interface ImportReport {
	ok: boolean;
	phpVersion: string;
	/** anachron's report: version, modules enabled and missing, rows per table, skipped. */
	converter: ConverterReport;
	/** Extension directories copied from the source tree, relative to the source root. */
	packages: string[];
	/** What was not copied: credential files and extensions' unused vendor directories. */
	omitted: Omitted[];
	/** Set for a dump: rows converted, statements skipped and conversions that do not round-trip. */
	dump?: { rows: number; skipped: number; lossy: string[] };
}

/** What {@link importSite} produced. */
export interface ImportOutcome {
	result: ExecutionResult;
	/** Runner calls it took: more than one means the job was cut and resumed. */
	calls: number;
	report: ImportReport;
	/**
	 * The site tree with the copied code, the anachron runtime and the converted database, when the
	 * import succeeded. Null otherwise: the caller keeps the input tree.
	 */
	tree: Digest | null;
	/** The converted database, a key of `result.outputs`, when the import succeeded. */
	database: Digest | null;
	databasePath: string;
}

interface ConverterRun {
	exitCode: number;
	stdout: string;
	fatal: string | null;
	phpVersion: string;
}

const IMPORT_SCRIPT =
	String.raw`<?php
use Drupal\Core\Database\Database;

$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
$projectRoot = getcwd();
$root = $projectRoot . '/' . $input['webroot'];
$sitePath = 'sites/' . $input['siteDir'];
` +
	SETTINGS_PHP +
	String.raw`
// anachron's bootstrap files name core classes, so they load after the target's autoloader
require $root . '/autoload.php';
$anachron = $projectRoot . '/vendor/drupflare/anachron';
$anachronJson = json_decode((string) file_get_contents($anachron . '/composer.json'), true);
spl_autoload_register(static function (string $class) use ($anachron): void {
	$prefix = 'Drupflare\\Anachron\\';
	if (strncmp($class, $prefix, strlen($prefix)) !== 0) {
		return;
	}
	$file = $anachron . '/src/' . str_replace('\\', '/', substr($class, strlen($prefix))) . '.php';
	if (is_file($file)) {
		require $file;
	}
});
foreach ($anachronJson['autoload']['files'] ?? [] as $file) {
	require_once $anachron . '/' . $file;
}

if (isset($input['sql'])) {
	$pdo = new PDO('sqlite:' . $projectRoot . '/' . $input['source']);
	$pdo->exec((string) file_get_contents($projectRoot . '/' . $input['sql']));
	$pdo = null;
}

$argv = ['convert-site.php', $root, $projectRoot . '/' . $input['source']];
ob_start();
register_shutdown_function(static function () use ($projectRoot): void {
	global $code;
	$stdout = (string) ob_get_clean();
	$exit = $code ?? 1;
	if ($exit === 0) {
		Database::getConnection()->query('PRAGMA wal_checkpoint(TRUNCATE)');
	}
	$error = error_get_last();
	@mkdir($projectRoot . '/tmp', 0775, true);
	file_put_contents($projectRoot . '/` +
	REPORT_PATH +
	String.raw`', json_encode([
		'exitCode' => $exit,
		'stdout' => $stdout,
		'fatal' => $error['message'] ?? null,
		'phpVersion' => PHP_VERSION,
	], JSON_UNESCAPED_SLASHES));
	exit(0);
});
require $anachron . '/` +
	CONVERTER +
	String.raw`';
`;

async function fileEntry(
	host: Pick<Host, 'blobs'>,
	path: string,
	bytes: Uint8Array
): Promise<TreeEntry> {
	const digest = await putBytes(host.blobs, bytes);
	return { path, mode: '100644', size: bytes.byteLength, digest };
}

// the converter's own report when it printed one, else the fatal error or a missing-report note
function converterReport(run: ConverterRun): ConverterReport {
	const missing = run.fatal ?? 'the converter wrote no report';
	if (run.stdout === '') return { error: missing };
	try {
		return JSON.parse(run.stdout) as ConverterReport;
	} catch {
		return { error: missing };
	}
}

/**
 * Imports an uploaded Drupal site into an installed stock target: anachron's runtime goes under
 * `vendor/drupflare/anachron`, the source's extensions and files are copied in as uploaded, and the
 * target's settings file is written, then anachron's converter reads the source database into the
 * target. The input tree never changes. A failed import returns `tree: null` and `database: null`
 * with the report, so the target database is not replaced.
 *
 * Throws `PolicyDenied` for a database path that is not a site database, `IntegrityMismatch` when
 * the target lacks that database, `Unsatisfiable` when the anachron tree lacks the converter, and
 * `ExecutionRequired` when PHP dies before it writes a report.
 */
export async function importSite(options: ImportSiteOptions): Promise<ImportOutcome> {
	const { tree, webroot, database, source, sourceTree, filesTree, anachron, host } = options;
	const siteDir = siteDirOf(webroot, database);
	const prefix = webroot === '.' ? '' : `${webroot}/`;
	const sitePath = `${prefix}sites/${siteDir}`;

	const base = await storedTree(host, tree);
	requireUpdateTree(new Set(base.entries.map((entry) => entry.path)), webroot, database);

	const runtime = await storedTree(host, anachron);
	const runtimePaths = new Set(runtime.entries.map((entry) => entry.path));
	if (!runtimePaths.has(CONVERTER) || !runtimePaths.has(SITE_CONVERTER)) {
		throw new BuildsmithError('Unsatisfiable', 'the anachron tree has no site converter', {
			stage: 'plan',
			remedy: 'pass the src, bin and composer.json of the drupflare/anachron checkout'
		});
	}

	const entries = new Map<string, TreeEntry>(base.entries.map((entry) => [entry.path, entry]));
	const place = (path: string, entry: TreeEntry) => entries.set(path, { ...entry, path });
	for (const entry of runtime.entries) {
		if (entry.mode !== '120000' && RUNTIME.test(entry.path)) {
			place(`${ANACHRON}/${entry.path}`, entry);
		}
	}

	const uploaded = await storedTree(host, sourceTree);
	const uploadedFiles = new Map(uploaded.entries.map((entry) => [entry.path, entry]));
	const packages = await deliveryPackages(
		await preparedFromTree(sourceTree.digest, host),
		host.blobs,
		{ webroot: '.' }
	);
	for (const pkg of packages.packages) {
		for (const file of pkg.files) {
			place(`${prefix}${file.path}`, uploadedFiles.get(file.path)!);
		}
	}

	const omitted: Omitted[] = packages.packages.flatMap((pkg) => pkg.omitted);
	if (filesTree !== undefined) {
		for (const entry of (await storedTree(host, filesTree)).entries) {
			if (entry.mode === '120000' || DATABASE_FILES.test(entry.path)) continue;
			if (isCloudKeyName(entry.path.slice(entry.path.lastIndexOf('/') + 1))) {
				omitted.push({
					path: entry.path,
					files: 1,
					bytes: entry.size,
					reason: 'credential'
				});
				continue;
			}
			place(`${sitePath}/files/${entry.path}`, entry);
		}
	}

	const inputs: TreeEntry[] = [];
	const input: Record<string, unknown> = { webroot, siteDir, source: SOURCE_SQLITE };
	let dump: ImportReport['dump'];
	if ('sqlite' in source) {
		inputs.push(await fileEntry(host, SOURCE_SQLITE, source.sqlite));
	} else {
		const converted = converting(() =>
			convertDumpBytes(source.dump, {
				from: source.from,
				to: 'sqlite',
				maxStatementChars: SQLITE_STATEMENT_CHARS
			})
		);
		dump = {
			rows: converted.rows,
			skipped: converted.skipped.length,
			lossy: converted.lossy
		};
		inputs.push(await fileEntry(host, SOURCE_SQL, enc.encode(converted.sql)));
		input.sql = SOURCE_SQL;
	}

	const site = await buildManifest([...entries.values()]);
	await host.trees.put(site.entries);
	const working = await buildManifest([...site.entries, ...inputs]);
	await host.trees.put(working.entries);

	const settings = `${sitePath}/settings.php`;
	const label = 'the Drupal site import';
	const outcome = await runPhp(options, {
		operation: IMPORT_OPERATION,
		script: IMPORT_SCRIPT,
		tree: { digest: working.digest },
		input,
		outputs: [database, settings, REPORT_PATH],
		label
	});
	const run = await readReport<ConverterRun>(host, outcome, REPORT_PATH, label);
	const converter = converterReport(run);
	const ok = run.exitCode === 0 && converter.error === undefined;
	const report: ImportReport = {
		ok,
		phpVersion: run.phpVersion,
		converter,
		packages: packages.packages.map((pkg) => pkg.mount),
		omitted,
		...(dump !== undefined ? { dump } : {})
	};
	if (!ok) {
		return {
			result: outcome.result,
			calls: outcome.calls,
			report,
			tree: null,
			database: null,
			databasePath: database
		};
	}

	const written = outcome.result.outputs[database];
	if (written === undefined) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			'the import reported success and wrote no database',
			{
				stage: 'execute'
			}
		);
	}
	const configured = outcome.result.outputs[settings];
	const imported = await overlayOutputs(host, site, {
		[database]: written,
		...(configured !== undefined ? { [settings]: configured } : {})
	});
	return {
		result: outcome.result,
		calls: outcome.calls,
		report,
		tree: imported.digest,
		database: written,
		databasePath: database
	};
}

// a refusal from the converter leaves this package as one of its own errors
function converting<T>(run: () => T): T {
	try {
		return run();
	} catch (error) {
		if (!(error instanceof ConvertError)) throw error;
		throw new BuildsmithError(error.code as ErrorCode, error.message, {
			stage: 'transform',
			...(error.detail ? { detail: error.detail } : {}),
			cause: error
		});
	}
}
