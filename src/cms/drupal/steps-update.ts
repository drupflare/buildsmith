import { BuildsmithError } from '../../core/errors';
import type { TreeHandle } from '../../core/types';
import { overlayOutputs, type PhpRun, readReport, runPhp, storedTree } from '../../php/job';
import { requireUpdateTree, SETTINGS_PHP, siteDirOf, UPDATE_OPERATION } from './update';

const PLAN_PATH = 'tmp/buildsmith-steps-plan.json';
const UNIT_PATH = 'tmp/buildsmith-steps-unit.json';
const CONFIG_PATH = 'tmp/buildsmith-steps-config.json';

const HEAD = String.raw`<?php
use Drupal\Core\Config\ConfigImporter;
use Drupal\Core\Config\ConfigImporterException;
use Drupal\Core\Config\FileStorage;
use Drupal\Core\Config\StorageComparer;
use Drupal\Core\Database\Database;
use Drupal\Core\Site\Settings;
use Drupal\Core\Update\UpdateKernel;
use Drupal\Core\Update\UpdateRegistry;
use Symfony\Component\HttpFoundation\Request;

`;

/**
 * Every step script boots the update kernel on the site, then loads every post update and deploy
 * file, so the digest of the defined functions is the same in each process.
 */
const BOOT =
	String.raw`$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['siteDir'])) {
	fwrite(STDERR, "the job input is not a steps request\n");
	exit(2);
}
$projectRoot = getcwd();
$root = $projectRoot . '/' . $input['webroot'];
$sitePath = 'sites/' . $input['siteDir'];
$dbFile = $root . '/' . $sitePath . '/files/.ht.sqlite';
if (!is_file($dbFile)) {
	fwrite(STDERR, "no database under $sitePath/files\n");
	exit(2);
}
$backup = $projectRoot . '/tmp/buildsmith-steps-before.sqlite';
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
$kernel->setSitePath($sitePath);
Settings::initialize($root, $sitePath, $classLoader);
$kernel->boot();
$kernel->preHandle(Request::create('/update.php', 'GET'));
foreach (array_keys(Drupal::moduleHandler()->getModuleList()) as $module) {
	Drupal::moduleHandler()->loadInclude($module, 'install');
}
$postRegistry = Drupal::service('update.post_update_registry');
$deployRegistry = new UpdateRegistry($root, $sitePath, Drupal::moduleHandler()->getModuleList(), Drupal::keyValue('deploy_hook'), Drupal::service('theme_handler'), 'deploy');

function buildsmith_steps_digest(): string
{
	$names = [];
	foreach (get_defined_functions()['user'] as $fn) {
		if (preg_match('/_update_\d+$|_post_update_|_deploy_/', $fn)) {
			$names[] = $fn;
		}
	}
	sort($names);
	return sha1(Drupal::VERSION . '|' . implode(',', $names));
}

function buildsmith_steps_settle(array $out, array $context, array $ret, string $fn, ?string $escaped): array
{
	$out['finished'] = is_numeric($context['finished'] ?? null) ? (float) $context['finished'] : 1.0;
	$out['abort'] = array_values($context['results']['#abort'] ?? []);
	if (isset($ret['results']['query'])) {
		$out['message'] = substr((string) $ret['results']['query'], 0, 400);
	}
	if (!empty($ret['#abort']['query'])) {
		$out['error'] = substr((string) $ret['#abort']['query'], 0, 400);
	}
	if ($escaped !== null) {
		$out['error'] = $escaped;
		$out['finished'] = 0.0;
		if (!in_array($fn, $out['abort'], true)) {
			$out['abort'][] = $fn;
		}
	}
	$out['ok'] = $out['abort'] === [] && $escaped === null;
	if ($out['finished'] < 1) {
		try {
			$out['sandbox'] = base64_encode(serialize($context['sandbox'] ?? []));
		}
		catch (Throwable $e) {
			$out['ok'] = false;
			$out['error'] = 'the sandbox did not serialize: ' . $e->getMessage();
		}
	}
	return $out;
}

`;

const PLAN_BODY =
	String.raw`$out = ['ok' => false];
try {
	$postPending = $postRegistry->getPendingUpdateFunctions();
	$deployPending = $deployRegistry->getPendingUpdateFunctions();
	$out['digest'] = buildsmith_steps_digest();
	$out['drupalVersion'] = Drupal::VERSION;
	$start = [];
	foreach (update_get_update_list() as $module => $info) {
		if (isset($info['start'])) {
			$start[$module] = $info['start'];
		}
	}
	$resolved = update_resolve_dependencies($start);
	$updates = [];
	$blocked = [];
	$pendingSeed = $start;
	$lastNumber = [];
	foreach ($resolved as $fn => $data) {
		$module = $data['module'];
		$number = (int) $data['number'];
		if (empty($data['allowed'])) {
			$blocked[$fn] = array_values($data['missing_dependencies'] ?? []);
			continue;
		}
		$unit = [
			'fn' => $fn,
			'module' => $module,
			'number' => $number,
			'depMap' => !empty($data['reverse_paths']) ? array_keys($data['reverse_paths']) : [],
			'expectSchema' => null,
			'seedSchema' => null,
		];
		if (isset($pendingSeed[$module])) {
			$unit['seedSchema'] = $number - 1;
			unset($pendingSeed[$module]);
		}
		else {
			$unit['expectSchema'] = $lastNumber[$module] ?? null;
		}
		$lastNumber[$module] = $number;
		$updates[] = $unit;
	}
	$out['updates'] = $updates;
	$out['blocked'] = (object) $blocked;
	$out['postUpdates'] = array_values($postPending);
	$out['deployHooks'] = array_values($deployPending);
	$out['ok'] = true;
}
catch (Throwable $e) {
	$out['error'] = get_class($e) . ': ' . $e->getMessage();
}
file_put_contents($projectRoot . '/` +
	PLAN_PATH +
	String.raw`', json_encode($out, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE));
`;

const UNIT_BODY =
	String.raw`$out = ['ok' => false, 'finished' => 0.0, 'sandbox' => null, 'message' => null, 'error' => null, 'refused' => null, 'abort' => []];
try {
	$postRegistry->getPendingUpdateFunctions();
	$deployRegistry->getPendingUpdateFunctions();
	$fn = (string) ($input['fn'] ?? '');
	$firstPass = $input['sandbox'] === null;
	$context = ['sandbox' => [], 'results' => [], 'finished' => 1, 'message' => ''];
	if (buildsmith_steps_digest() !== $input['digest']) {
		$out['refused'] = 'stale-plan';
		$out['error'] = 'the plan was built against different code; plan again';
	}
	else {
		if (!$firstPass) {
			$raw = base64_decode((string) $input['sandbox'], true);
			$restored = $raw === false ? null : @unserialize($raw, ['allowed_classes' => false]);
			if (!is_array($restored)) {
				throw new RuntimeException('the stored sandbox did not unserialize to an array');
			}
			$context['sandbox'] = $restored;
		}
		$kind = (string) $input['kind'];
		if ($kind === 'update') {
			$module = (string) $input['module'];
			$number = (int) $input['number'];
			$reg = Drupal::service('update.update_hook_registry');
			$installed = (int) $reg->getInstalledVersion($module);
			$equivalent = null;
			try {
				$equivalent = $reg->getEquivalentUpdate($module, $number);
			}
			catch (Throwable $e) {
			}
			if ($firstPass && $input['expectSchema'] !== null && $installed !== (int) $input['expectSchema']) {
				$out['refused'] = 'schema-mismatch';
				$out['error'] = "$module is at schema $installed, the plan expects {$input['expectSchema']} before $fn";
			}
			elseif (!function_exists($fn) && $equivalent === null) {
				$out['refused'] = 'missing-function';
				$out['error'] = "$fn is not defined and has no equivalent-update record; the plan was built against a different code tree";
			}
			else {
				if ($firstPass && $input['seedSchema'] !== null) {
					$reg->setInstalledVersion($module, (int) $input['seedSchema']);
				}
				$escaped = null;
				try {
					update_do_one($module, (string) $number, array_values($input['depMap'] ?? []), $context);
				}
				catch (Throwable $e) {
					$escaped = get_class($e) . ': ' . $e->getMessage();
				}
				$out = buildsmith_steps_settle($out, $context, $context['results'][$module][$number] ?? [], $fn, $escaped);
			}
		}
		elseif ($kind === 'post_update') {
			$parts = explode('_post_update_', $fn, 2);
			if (count($parts) !== 2) {
				$out['refused'] = 'not-a-post-update';
				$out['error'] = "$fn does not contain _post_update_";
			}
			elseif ($firstPass && in_array($fn, (array) Drupal::keyValue('post_update')->get('existing_updates', []), true)) {
				$out['refused'] = 'post-update-already-run';
				$out['error'] = "$fn is already recorded in existing_updates";
			}
			elseif (!function_exists($fn)) {
				$out['refused'] = 'missing-function';
				$out['error'] = "$fn is not defined; the plan was built against a different code tree";
			}
			else {
				$escaped = null;
				try {
					update_invoke_post_update($fn, $context);
				}
				catch (Throwable $e) {
					$escaped = get_class($e) . ': ' . $e->getMessage();
				}
				$out = buildsmith_steps_settle($out, $context, $context['results'][$parts[0]][$parts[1]] ?? [], $fn, $escaped);
			}
		}
		elseif ($kind === 'deploy') {
			if (!function_exists($fn)) {
				$out['refused'] = 'missing-function';
				$out['error'] = "$fn is not defined; the plan was built against a different code tree";
			}
			else {
				$escaped = null;
				$returned = null;
				$sandbox = $context['sandbox'];
				try {
					$sandbox['#finished'] = 1;
					$returned = $fn($sandbox);
				}
				catch (Throwable $e) {
					$escaped = get_class($e) . ': ' . $e->getMessage();
				}
				$context['sandbox'] = $sandbox;
				$context['finished'] = (float) ($sandbox['#finished'] ?? 1);
				// a deploy hook answers with its message, where an update hook records a query
				$ret = $returned === null ? [] : ['results' => ['query' => (string) $returned]];
				$out = buildsmith_steps_settle($out, $context, $ret, $fn, $escaped);
				if ($out['ok'] && $out['finished'] >= 1) {
					$deployRegistry->registerInvokedUpdates([$fn]);
				}
			}
		}
		else {
			$out['refused'] = 'unknown-kind';
			$out['error'] = 'unknown unit kind: ' . $kind;
		}
	}
}
catch (Throwable $e) {
	$out['error'] = get_class($e) . ': ' . $e->getMessage();
}
if ($out['ok'] === true) {
	Database::getConnection()->query('PRAGMA wal_checkpoint(TRUNCATE)');
}
else {
	Database::closeConnection();
	copy($backup, $dbFile);
	@unlink($dbFile . '-wal');
	@unlink($dbFile . '-shm');
}
file_put_contents($projectRoot . '/` +
	UNIT_PATH +
	String.raw`', json_encode($out, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE));
`;

const CONFIG_BODY =
	String.raw`$out = ['ok' => false, 'phase' => 'running', 'processed' => 0, 'remaining' => 0, 'errors' => []];
function buildsmith_steps_pending(StorageComparer $comparer): int
{
	$count = 0;
	foreach ($comparer->getAllCollectionNames() as $collection) {
		foreach ($comparer->getChangelist(null, $collection) as $names) {
			$count += count($names);
		}
	}
	return $count;
}
try {
	$budget = (int) $input['budget'];
	$sync = Drupal::service('config.import_transformer')->transform(new FileStorage($projectRoot . '/' . $input['config']));
	$comparer = new StorageComparer($sync, Drupal::service('config.storage'));
	$comparer->createChangelist();
	if (!$comparer->hasChanges()) {
		$out['phase'] = 'done';
	}
	else {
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
		$units = 0;
		$finished = false;
		$failed = false;
		$reason = null;
		try {
			foreach ($importer->initialize() as $step) {
				$context = [];
				do {
					if ($units >= $budget && $step !== 'finish') {
						break 2;
					}
					$importer->doSyncStep($step, $context);
					$progress = (float) ($context['finished'] ?? 0);
					$units += $step === 'processExtensions' ? $budget : 1;
				} while ($progress < 1);
				$finished = $step === 'finish';
			}
		}
		catch (ConfigImporterException $e) {
			$failed = true;
			$reason = $e->getMessage();
		}
		catch (Throwable $e) {
			$failed = true;
			$reason = get_class($e) . ': ' . $e->getMessage();
		}
		finally {
			Drupal::service('lock.persistent')->release(ConfigImporter::LOCK_NAME);
		}
		$errors = array_map('strval', $importer->getErrors());
		if ($errors === [] && $reason !== null) {
			$errors[] = $reason;
		}
		$out['processed'] = $units;
		$out['errors'] = array_values(array_unique($errors));
		if ($failed || ($finished && $errors !== [])) {
			$out['phase'] = 'failed';
		}
		elseif ($finished) {
			$out['phase'] = 'done';
		}
		else {
			$comparer->reset();
			$comparer->createChangelist();
			$out['remaining'] = buildsmith_steps_pending($comparer);
		}
	}
	$out['ok'] = $out['phase'] !== 'failed';
}
catch (Throwable $e) {
	$out['errors'][] = get_class($e) . ': ' . $e->getMessage();
	$out['phase'] = 'failed';
}
if ($out['ok'] === true) {
	Database::getConnection()->query('PRAGMA wal_checkpoint(TRUNCATE)');
}
else {
	Database::closeConnection();
	copy($backup, $dbFile);
	@unlink($dbFile . '-wal');
	@unlink($dbFile . '-shm');
}
file_put_contents($projectRoot . '/` +
	CONFIG_PATH +
	String.raw`', json_encode($out, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE));
`;

/** Everything a step call needs: the PHP runner and the tree, the web root and the site database. */
export interface StepsRun extends PhpRun {
	tree: TreeHandle;
	/** Tree-relative web root, `.` or a directory name. Use `ProvisionOutcome.webroot`. */
	webroot: string;
	/** Tree-relative database path under `sites/<dir>/files/`. Use `ProvisionOutcome.databasePath`. */
	database: string;
}

/** One hook update of a plan, in run order. */
export interface PlanUpdate {
	fn: string;
	module: string;
	number: number;
	/** The functions that must run first, as `update_do_one` takes them. */
	depMap: string[];
	/** The installed schema the first pass must find, or null. Set on every update after a module's first. */
	expectSchema: number | null;
	/** The schema the first pass seeds, or null. Set on the first update of each module. */
	seedSchema: number | null;
}

/** What {@link planDrupalUpdate} found. Re-reading a plan never changes the tree. */
export interface UpdatePlan {
	drupalVersion: string;
	/**
	 * A sha1 over the Drupal version and the names of every update, post update and deploy function
	 * the code defines. A unit call with a different digest is refused: the plan is stale.
	 */
	digest: string;
	updates: PlanUpdate[];
	/** Pending post update functions, in run order. */
	postUpdates: string[];
	/** Pending `hook_deploy_NAME` functions. */
	deployHooks: string[];
	/** Updates left out because a dependency is missing, keyed by function, with the missing names. */
	blocked: Record<string, string[]>;
}

/** One unit of a plan: one hook update, one post update or one deploy hook. */
export type UpdateUnit =
	({ kind: 'update' } & PlanUpdate) | { kind: 'post_update' | 'deploy'; fn: string };

/** Where a pass ended. `partial` means another pass with the returned sandbox. */
export type PassOutcome = 'partial' | 'done' | 'aborted' | 'refused';

interface UnitReport {
	ok: boolean;
	finished: number;
	sandbox: string | null;
	message: string | null;
	error: string | null;
	refused: string | null;
	abort: string[];
}

/**
 * The pass rules of the worker's update state machine, as a pure function. A refusal (a stale plan, a
 * missing function, a schema that moved) comes first, then any abort or failed pass, then whether the
 * function reported itself finished.
 */
export function classifyPass(
	report: Pick<UnitReport, 'ok' | 'refused' | 'abort' | 'finished'>
): PassOutcome {
	if (report.refused !== null) return 'refused';
	if (report.abort.length > 0 || !report.ok) return 'aborted';
	return report.finished < 1 ? 'partial' : 'done';
}

/** What one pass of one unit returned. */
export interface UnitStep {
	outcome: PassOutcome;
	/** 0 to 1. Below 1 the unit needs another pass, called with `sandbox`. */
	finished: number;
	/** The state for the next pass, or null once the unit has finished. Store it as an opaque string. */
	sandbox: string | null;
	message: string | null;
	/** Why the pass did not succeed, or null. */
	error: string | null;
	/** The tree after this pass. Equal to the input tree unless the pass committed the database. */
	tree: TreeHandle;
}

/** Options for {@link runDrupalUpdateUnit}. */
export interface UpdateUnitRun extends StepsRun {
	/** `UpdatePlan.digest` of the plan the unit comes from. */
	digest: string;
	unit: UpdateUnit;
	/** The `sandbox` of the previous pass, or null (the default) for the first pass. */
	sandbox?: string | null;
}

/** Options for {@link runDrupalConfigStep}. */
export interface ConfigStepRun extends StepsRun {
	/** Tree-relative configuration directory, the one holding `core.extension.yml`. */
	config: string;
	/** Importer operations this call may run. Default 10. An extension change ends the call. */
	budget?: number;
}

/** What one config import call did. */
export interface ConfigStep {
	phase: 'running' | 'done' | 'failed';
	/** Operations this call ran. */
	processed: number;
	/** Operations the next call would run. */
	remaining: number;
	errors: string[];
	/** The tree after this call. Equal to the input tree when the call failed. */
	tree: TreeHandle;
}

interface PlanReport extends Omit<UpdatePlan, 'blocked'> {
	ok: boolean;
	error?: string;
	blocked: Record<string, string[]>;
}

interface ConfigReport {
	ok: boolean;
	phase: ConfigStep['phase'];
	processed: number;
	remaining: number;
	errors: string[];
}

/** The site directory and the stored manifest, after the checks every step call makes. */
async function prepare(options: StepsRun, config?: string) {
	const siteDir = siteDirOf(options.webroot, options.database);
	const manifest = await storedTree(options.host, options.tree);
	requireUpdateTree(
		new Set(manifest.entries.map((entry) => entry.path)),
		options.webroot,
		options.database,
		config
	);
	return { siteDir, manifest };
}

/**
 * Plans the pending database updates of a site without changing the tree: the hook updates in run
 * order with their dependency maps and schema preconditions, the post updates and the pending deploy
 * hooks. Call it again at any time. Throws `ExecutionRequired` when the code cannot be planned.
 */
export async function planDrupalUpdate(options: StepsRun): Promise<UpdatePlan> {
	const { siteDir } = await prepare(options);
	const label = 'the Drupal update plan';
	const outcome = await runPhp(options, {
		operation: UPDATE_OPERATION,
		script: `${HEAD}${BOOT}${PLAN_BODY}`,
		tree: options.tree,
		input: { webroot: options.webroot, siteDir },
		outputs: [PLAN_PATH],
		label
	});
	const plan = await readReport<PlanReport>(options.host, outcome, PLAN_PATH, label);
	if (!plan.ok) {
		throw new BuildsmithError('ExecutionRequired', `${label} failed: ${plan.error}`, {
			stage: 'plan',
			retrySafe: false,
			remedy: 'fix the code tree so its update functions can be listed'
		});
	}
	return {
		drupalVersion: plan.drupalVersion,
		digest: plan.digest,
		updates: plan.updates,
		postUpdates: plan.postUpdates,
		deployHooks: plan.deployHooks,
		blocked: plan.blocked
	};
}

/**
 * Runs one pass of one unit of a plan in its own PHP process. The caller stores `sandbox` and calls
 * again while `finished` is below 1. A pass that fails, is refused or aborts leaves the database as it
 * was and returns the input tree; a pass that succeeds returns the tree with the database written.
 * Throws `ExecutionRequired` when PHP exits with an error, and `IntegrityMismatch` when the run wrote
 * no report or database.
 */
export async function runDrupalUpdateUnit(options: UpdateUnitRun): Promise<UnitStep> {
	const { siteDir, manifest } = await prepare(options);
	const { host, database, unit } = options;
	const label = `the Drupal ${unit.kind} ${unit.fn}`;
	const outcome = await runPhp(options, {
		operation: UPDATE_OPERATION,
		script: `${HEAD}${BOOT}${UNIT_BODY}`,
		tree: options.tree,
		input: {
			webroot: options.webroot,
			siteDir,
			digest: options.digest,
			sandbox: options.sandbox ?? null,
			...unit
		},
		outputs: [database, UNIT_PATH],
		label
	});
	const report = await readReport<UnitReport>(host, outcome, UNIT_PATH, label);
	const kind = classifyPass(report);
	let tree = options.tree;
	if (kind === 'partial' || kind === 'done') {
		const written = outcome.result.outputs[database];
		if (written === undefined) {
			throw new BuildsmithError('IntegrityMismatch', `${label} committed no database`, {
				stage: 'execute'
			});
		}
		const updated = await overlayOutputs(host, manifest, { [database]: written });
		tree = { digest: updated.digest };
	}
	return {
		outcome: kind,
		finished: report.finished,
		sandbox: report.sandbox,
		message: report.message,
		error: report.error ?? (report.abort.length > 0 ? `${unit.fn} aborted` : null),
		tree
	};
}

/**
 * Runs one call of the configuration import from a tree directory. Each call rebuilds the changelist
 * from the directory and the active storage, runs up to `budget` operations and returns. The call
 * before a `done` or `failed` one reports what is left. An extension install or uninstall ends the call.
 * Throws `PolicyDenied` for a budget below 1.
 */
export async function runDrupalConfigStep(options: ConfigStepRun): Promise<ConfigStep> {
	const budget = options.budget ?? 10;
	if (!Number.isInteger(budget) || budget < 1) {
		throw new BuildsmithError('PolicyDenied', `the config budget ${budget} is below 1`, {
			stage: 'plan',
			remedy: 'pass a whole number of operations of 1 or more'
		});
	}
	const { siteDir, manifest } = await prepare(options, options.config);
	const label = 'the Drupal config import';
	const outcome = await runPhp(options, {
		operation: UPDATE_OPERATION,
		script: `${HEAD}${BOOT}${CONFIG_BODY}`,
		tree: options.tree,
		input: { webroot: options.webroot, siteDir, config: options.config, budget },
		outputs: [options.database, CONFIG_PATH],
		label
	});
	const report = await readReport<ConfigReport>(options.host, outcome, CONFIG_PATH, label);
	let tree = options.tree;
	if (report.ok) {
		const written = outcome.result.outputs[options.database];
		if (written === undefined) {
			throw new BuildsmithError('IntegrityMismatch', `${label} committed no database`, {
				stage: 'execute'
			});
		}
		const updated = await overlayOutputs(options.host, manifest, {
			[options.database]: written
		});
		tree = { digest: updated.digest };
	}
	return {
		phase: report.phase,
		processed: report.processed,
		remaining: report.remaining,
		errors: report.errors,
		tree
	};
}
