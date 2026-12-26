import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { ExecutionResult, Host, Runner, TreeHandle } from '../../core/types';
import { overlayOutputs, readReport, runPhp, storedTree } from '../../php/job';

/** The operation name a runner must list in its capabilities to update a Drupal database. */
export const UPDATE_OPERATION = 'update-drupal';

const RESULT_PATH = 'tmp/buildsmith-update.json';
const DEPLOY_PATH = 'tmp/buildsmith-deploy.json';
const SITE_DATABASE = /^sites\/([a-z][a-z0-9_]*)\/files\/\.ht\.sqlite$/;

// a provisioned tree carries no settings.php, since it holds the hash salt, so the job writes one
export const SETTINGS_PHP = String.raw`$settingsFile = $root . '/' . $sitePath . '/settings.php';
$settings = is_file($settingsFile) ? (string) file_get_contents($settingsFile) : "<?php\n";
if (!preg_match('/^\s*\$databases\[/m', $settings)) {
	$connection = [
		'driver' => 'sqlite',
		'database' => $sitePath . '/files/.ht.sqlite',
		'namespace' => 'Drupal\\sqlite\\Driver\\Database\\sqlite',
		'autoload' => 'core/modules/sqlite/src/Driver/Database/sqlite/',
	];
	$settings .= "\n\$databases['default']['default'] = " . var_export($connection, TRUE) . ";\n";
	$settings .= "\$settings['hash_salt'] = '" . bin2hex(random_bytes(32)) . "';\n";
	if (is_file($settingsFile)) {
		chmod($settingsFile, 0664);
	}
	file_put_contents($settingsFile, $settings);
}
`;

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
` +
	SETTINGS_PHP +
	String.raw`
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

/**
 * The second entry, run only after every update succeeded, as `drush deploy` does: configuration
 * import from a directory when one is named, a cache rebuild, then pending `hook_deploy_NAME`
 * functions through core's own update registry.
 */
const DEPLOY_SCRIPT =
	String.raw`<?php
use Drupal\Core\Config\ConfigImporter;
use Drupal\Core\Config\FileStorage;
use Drupal\Core\Config\StorageComparer;
use Drupal\Core\Database\Database;
use Drupal\Core\DrupalKernel;
use Drupal\Core\Site\Settings;
use Drupal\Core\Update\UpdateRegistry;
use Symfony\Component\HttpFoundation\Request;

$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
$projectRoot = getcwd();
$root = $projectRoot . '/' . $input['webroot'];
$sitePath = 'sites/' . $input['siteDir'];
chdir($root);
` +
	SETTINGS_PHP +
	String.raw`
$classLoader = require $root . '/autoload.php';
$request = Request::create('/', 'GET');
DrupalKernel::bootEnvironment();
$kernel = new DrupalKernel('prod', $classLoader);
$kernel->setSitePath($sitePath);
Settings::initialize($root, $sitePath, $classLoader);
$kernel->boot();
$kernel->preHandle($request);

$ran = [];
$failed = [];
$changes = 0;
try {
	if (isset($input['config'])) {
		$sync = Drupal::service('config.import_transformer')->transform(new FileStorage($projectRoot . '/' . $input['config']));
		$comparer = new StorageComparer($sync, Drupal::service('config.storage'));
		if ($comparer->createChangelist()->hasChanges()) {
			foreach ($comparer->getAllCollectionNames() as $collection) {
				foreach ($comparer->getChangelist(null, $collection) as $names) {
					$changes += count($names);
				}
			}
			$importer = new ConfigImporter(
				$comparer,
				Drupal::service('event_dispatcher'),
				Drupal::service('config.manager'),
				Drupal::service('lock.persistent'),
				Drupal::service('config.typed'),
				Drupal::moduleHandler(),
				Drupal::service('module_installer'),
				Drupal::service('theme_handler'),
				Drupal::translation(),
				Drupal::service('extension.list.module'),
				Drupal::service('extension.list.theme')
			);
			try {
				$importer->import();
			}
			finally {
				$failed = array_map('strval', $importer->getErrors());
			}
		}
	}
	if (!$failed) {
		drupal_flush_all_caches();
		$registry = new UpdateRegistry(
			$root,
			$sitePath,
			Drupal::moduleHandler()->getModuleList(),
			Drupal::keyValue('deploy_hook'),
			Drupal::service('theme_handler'),
			'deploy'
		);
		foreach ($registry->getPendingUpdateFunctions() as $function) {
			$sandbox = [];
			do {
				$sandbox['#finished'] = 1;
				$function($sandbox);
			} while ($sandbox['#finished'] < 1);
			$registry->registerInvokedUpdates([$function]);
			$ran[] = $function;
		}
	}
}
catch (\Throwable $e) {
	$failed[] = $e->getMessage();
}

if (!$failed) {
	Database::getConnection()->query('PRAGMA wal_checkpoint(TRUNCATE)');
}

@mkdir($projectRoot . '/tmp', 0775, true);
file_put_contents($projectRoot . '/` +
	DEPLOY_PATH +
	String.raw`', json_encode([
	'ran' => $ran,
	'failed' => array_values($failed),
	'configChanges' => $changes,
], JSON_UNESCAPED_SLASHES));
`;

/** What the update entry reported. */
export interface UpdateReport {
	/** True when every pending update, the config import and every deploy hook succeeded. */
	ok: boolean;
	phpVersion: string;
	/** Update and deploy functions that finished, in run order. */
	ran: string[];
	/** Update functions that aborted, or the errors of the config import or a deploy hook. */
	failed: string[];
	/** Update functions still pending after the run, including ones blocked by a dependency. */
	pending: string[];
	/** The database path relative to the web root. */
	database: string;
	/** Configuration objects the import created, changed, renamed or deleted. */
	configChanges: number;
}

/** Options for {@link updateDrupal}. */
export interface UpdateDrupalOptions {
	tree: TreeHandle;
	/** Tree-relative web root, `.` or a directory name. Use `ProvisionOutcome.webroot`. */
	webroot: string;
	/** Tree-relative database path under `sites/<dir>/files/`. Use `ProvisionOutcome.databasePath`. */
	database: string;
	/**
	 * Tree-relative configuration directory to import after the updates, the one holding
	 * `core.extension.yml`. Without it no configuration is imported.
	 */
	config?: string;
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
	 * The updated database, a key of `result.outputs`, when everything succeeded. Null when an update
	 * failed or is pending, or the config import or a deploy hook failed: the caller keeps the input
	 * database.
	 */
	database: Digest | null;
	databasePath: string;
}

/**
 * The site directory name in a database path under the web root. Throws `PolicyDenied` for a path
 * that is not `sites/<dir>/files/.ht.sqlite`.
 */
export function siteDirOf(webroot: string, database: string): string {
	const prefix = webroot === '.' ? '' : `${webroot}/`;
	const inWebroot = database.startsWith(prefix) ? database.slice(prefix.length) : '';
	const site = SITE_DATABASE.exec(inWebroot);
	if (site === null) {
		throw new BuildsmithError('PolicyDenied', `${database} is not a site database`, {
			stage: 'plan',
			remedy: 'pass the databasePath of the provisioning outcome'
		});
	}
	return site[1]!;
}

/**
 * Throws `IntegrityMismatch` when the tree lacks the site database, and `Unsatisfiable` when it lacks
 * the web root's `autoload.php` or the configuration directory `config`.
 */
export function requireUpdateTree(
	paths: ReadonlySet<string>,
	webroot: string,
	database: string,
	config?: string
): void {
	const prefix = webroot === '.' ? '' : `${webroot}/`;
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
	if (config !== undefined && !paths.has(`${config}/core.extension.yml`)) {
		throw new BuildsmithError('Unsatisfiable', `the tree has no configuration at ${config}`, {
			stage: 'plan',
			remedy: 'pass the tree directory that holds core.extension.yml'
		});
	}
}

/**
 * Does what `drush deploy` does to a copy of a site's sqlite database: pending database updates and
 * post updates, then in a second PHP run the config import (with `config`), a cache rebuild and the
 * pending deploy hooks. The input tree and database never change. A failed or incomplete run returns
 * `database: null` with the report, so the caller can show what failed. Needs Drupal 10.3 or newer.
 *
 * Throws `PolicyDenied` for a database path that is not a site database, `IntegrityMismatch` when
 * the tree lacks that database or the runner loses the report, and `ExecutionRequired` when PHP
 * exits with an error.
 */
export async function updateDrupal(options: UpdateDrupalOptions): Promise<UpdateOutcome> {
	const { tree, host, runner, meter, webroot, database, config } = options;
	const siteDir = siteDirOf(webroot, database);

	const manifest = await storedTree(host, tree);
	requireUpdateTree(
		new Set(manifest.entries.map((entry) => entry.path)),
		webroot,
		database,
		config
	);

	const label = 'the Drupal update';
	const outcome = await runPhp(options, {
		operation: UPDATE_OPERATION,
		script: UPDATE_SCRIPT,
		tree,
		input: { webroot, siteDir },
		outputs: [database, RESULT_PATH],
		label
	});
	const updates = await readReport<UpdateReport>(host, outcome, RESULT_PATH, label);
	if (!updates.ok) {
		const report = { ...updates, configChanges: 0 };
		return { ...outcome, report, database: null, databasePath: database };
	}
	const written = (outputs: Record<string, Digest>): Digest => {
		const digest = outputs[database];
		if (digest !== undefined) return digest;
		throw new BuildsmithError(
			'IntegrityMismatch',
			'the update reported success and wrote no database',
			{ stage: 'execute' }
		);
	};
	const updated = await overlayOutputs(host, manifest, {
		[database]: written(outcome.result.outputs)
	});
	const second = await runPhp(options, {
		operation: UPDATE_OPERATION,
		script: DEPLOY_SCRIPT,
		tree: { digest: updated.digest },
		input: { webroot, siteDir, ...(config !== undefined ? { config } : {}) },
		outputs: [database, DEPLOY_PATH],
		label: 'the Drupal deploy'
	});
	const deploy = await readReport<Pick<UpdateReport, 'ran' | 'failed' | 'configChanges'>>(
		host,
		second,
		DEPLOY_PATH,
		'the Drupal deploy'
	);
	const ok = deploy.failed.length === 0;
	const report: UpdateReport = {
		...updates,
		ok,
		ran: [...updates.ran, ...deploy.ran],
		failed: deploy.failed,
		configChanges: deploy.configChanges
	};
	return {
		result: second.result,
		calls: outcome.calls + second.calls,
		report,
		database: ok ? written(second.result.outputs) : null,
		databasePath: database
	};
}
