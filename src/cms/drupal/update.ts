import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { ExecutionResult, Host, Runner, TreeHandle } from '../../core/types';
import { readReport, runPhp, storedTree } from '../../php/job';

/** The operation name a runner must list in its capabilities to update a Drupal database. */
export const UPDATE_OPERATION = 'update-drupal';

const RESULT_PATH = 'tmp/buildsmith-update.json';
const SITE_DATABASE = /^sites\/([a-z][a-z0-9_]*)\/files\/\.ht\.sqlite$/;

/**
 * The trusted update entry. It boots Drupal's update kernel on a copy of the site's database, runs
 * the pending hook and post updates through core's own `update_do_one` and
 * `update_invoke_post_update`, and writes a JSON report. When any update fails or is left pending,
 * it puts the saved copy back, so the database it outputs is the input database.
 */
const UPDATE_SCRIPT =
	String.raw`<?php
use Drupal\Core\Database\Database;
use Drupal\Core\Site\Settings;
use Drupal\Core\Update\UpdateKernel;
use Symfony\Component\HttpFoundation\Request;

$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['siteDir'])) {
	fwrite(STDERR, "the job input is not an update request\n");
	exit(2);
}
$projectRoot = getcwd();
$root = $projectRoot . '/' . $input['webroot'];
$sitePath = 'sites/' . $input['siteDir'];
$dbRelative = $sitePath . '/files/.ht.sqlite';
$dbFile = $root . '/' . $dbRelative;
if (!is_file($dbFile)) {
	fwrite(STDERR, "no database at $dbRelative\n");
	exit(2);
}
$backup = $projectRoot . '/tmp/buildsmith-update-before.sqlite';
@mkdir($projectRoot . '/tmp', 0775, true);
copy($dbFile, $backup);
chdir($root);

$classLoader = require $root . '/autoload.php';
require_once $root . '/core/includes/update.inc';
UpdateKernel::bootEnvironment();
$kernel = new UpdateKernel('prod', $classLoader, FALSE);
$request = Request::create('/update.php', 'GET');
$kernel->setSitePath($sitePath);
Settings::initialize($root, $sitePath, $classLoader);
$kernel->boot();
$kernel->preHandle($request);
foreach (array_keys(Drupal::moduleHandler()->getModuleList()) as $module) {
	Drupal::moduleHandler()->loadInclude($module, 'install');
}

$context =['sandbox' => [], 'results' => [], 'finished' => 1, 'message' => ''];
$start = [];
foreach (update_get_update_list() as $module => $update) {
	$start[$module] = $update['start'];
}
$resolved = update_resolve_dependencies($start);
$ran = [];
foreach ($resolved as $function => $update) {
	if (!empty($context['results']['#abort']) || !$update['allowed']) {
		continue;
	}
	$dependencies = !empty($update['reverse_paths']) ? array_keys($update['reverse_paths']) : [];
	$context['sandbox'] = [];
	do {
		$context['finished'] = 1;
		update_do_one($update['module'], $update['number'], $dependencies, $context);
	} while ($context['finished'] < 1);
	if (empty($context['results']['#abort'])) {
		$ran[] = $function;
	}
}

if (empty($context['results']['#abort'])) {
	drupal_flush_all_caches();
	foreach (Drupal::service('update.post_update_registry')->getPendingUpdateFunctions() as $function) {
		if (!empty($context['results']['#abort'])) {
			break;
		}
		$context['sandbox'] = [];
		do {
			$context['finished'] = 1;
			update_invoke_post_update($function, $context);
		} while ($context['finished'] < 1);
		if (empty($context['results']['#abort'])) {
			$ran[] = $function;
		}
	}
}

$pending = [];
foreach (update_get_update_list() as $module => $update) {
	foreach ($update['pending'] as $number => $description) {
		$pending[] = $module . '_update_' . $number;
	}
}
foreach (Drupal::service('update.post_update_registry')->getPendingUpdateFunctions() as $function) {
	$pending[] = $function;
}
$failed = $context['results']['#abort'] ?? [];
$ok = empty($failed) && empty($pending);

if ($ok) {
	Database::getConnection()->query('PRAGMA wal_checkpoint(TRUNCATE)');
}
else {
	Database::closeConnection();
	copy($backup, $dbFile);
	@unlink($dbFile . '-wal');
	@unlink($dbFile . '-shm');
}

file_put_contents($projectRoot . '/` +
	RESULT_PATH +
	String.raw`', json_encode([
	'ok' => $ok,
	'phpVersion' => PHP_VERSION,
	'ran' => $ran,
	'failed' => array_values($failed),
	'pending' => array_values(array_unique($pending)),
	'database' => $dbRelative,
], JSON_UNESCAPED_SLASHES));
`;

/** What the update entry reported. */
export interface UpdateReport {
	/** True when every pending update ran and none failed. */
	ok: boolean;
	phpVersion: string;
	/** Update functions that finished, in run order. */
	ran: string[];
	/** Update functions that aborted. The database was put back from its copy. */
	failed: string[];
	/** Update functions still pending after the run, including ones blocked by a dependency. */
	pending: string[];
	/** The database path relative to the web root. */
	database: string;
}

/** Options for {@link updateDrupal}. */
export interface UpdateDrupalOptions {
	tree: TreeHandle;
	/** Tree-relative web root, `.` or a directory name. Use `ProvisionOutcome.webroot`. */
	webroot: string;
	/** Tree-relative database path under `sites/<dir>/files/`. Use `ProvisionOutcome.databasePath`. */
	database: string;
	runner: Runner;
	host: Pick<Host, 'blobs' | 'trees'>;
	meter: BudgetMeter;
	limits?: { memoryBytes?: number; cpuMs?: number; deadlineMs?: number };
	/** Most runner calls before giving up. Default 100000. */
	maxCalls?: number;
	signal?: AbortSignal;
}

/** What {@link updateDrupal} produced. */
export interface UpdateOutcome {
	result: ExecutionResult;
	/** Runner calls it took: more than one means the job was cut and resumed. */
	calls: number;
	report: UpdateReport;
	/**
	 * The updated database, a key of `result.outputs`, when every update ran. Null when any update
	 * failed or is pending: the caller keeps the input database.
	 */
	database: Digest | null;
	databasePath: string;
}

/**
 * Runs Drupal's pending database updates and post updates on a copy of a site's sqlite database.
 * The input tree and database never change. A failed or incomplete run puts the saved copy back and
 * returns `database: null` with the report, so the caller can show what failed.
 *
 * Throws `PolicyDenied` for a database path that is not a site database, `IntegrityMismatch` when
 * the tree lacks that database or the runner loses the report, and `ExecutionRequired` when PHP
 * exits with an error.
 */
export async function updateDrupal(options: UpdateDrupalOptions): Promise<UpdateOutcome> {
	const { tree, host, runner, meter, webroot, database } = options;
	const prefix = webroot === '.' ? '' : `${webroot}/`;
	const inWebroot = database.startsWith(prefix) ? database.slice(prefix.length) : '';
	const site = SITE_DATABASE.exec(inWebroot);
	if (site === null) {
		throw new BuildsmithError('PolicyDenied', `${database} is not a site database`, {
			stage: 'plan',
			remedy: 'pass the databasePath of the provisioning outcome'
		});
	}

	const manifest = await storedTree(host, tree);
	const paths = new Set(manifest.entries.map((entry) => entry.path));
	if (!paths.has(database)) {
		throw new BuildsmithError('IntegrityMismatch', `the tree has no database at ${database}`, {
			stage: 'plan'
		});
	}
	if (!paths.has(`${prefix}autoload.php`)) {
		throw new BuildsmithError('Unsatisfiable', 'the web root has no autoload.php', {
			stage: 'plan',
			remedy: 'run composer install and the Drupal scaffold before updating'
		});
	}

	const label = 'the Drupal update';
	const outcome = await runPhp(options, {
		operation: UPDATE_OPERATION,
		script: UPDATE_SCRIPT,
		tree,
		input: { webroot, siteDir: site[1] },
		outputs: [database, RESULT_PATH],
		label
	});
	const { result, calls } = outcome;
	const report = await readReport<UpdateReport>(host, outcome, RESULT_PATH, label);
	const updated = report.ok ? (result.outputs[database] ?? null) : null;
	if (report.ok && updated === null) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			'the update reported success and wrote no database',
			{ stage: 'execute' }
		);
	}
	return { result, calls, report, database: updated, databasePath: database };
}
