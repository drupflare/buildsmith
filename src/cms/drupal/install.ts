import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { ExecutionResult, Host, Runner, TreeHandle } from '../../core/types';
import { randomSecret, readReport, runPhp, storedTree } from '../../php/job';
import { WEB_DIRS } from './steps';

/** The operation name a runner must list in its capabilities to provision Drupal. */
export const PROVISION_OPERATION = 'provision-drupal';

const MiB = 1024 * 1024;
const RESULT_PATH = 'tmp/buildsmith-result.json';
/** The site settings with the generated hash salt and database passwords blanked. */
const REDACTED_SETTINGS_PATH = 'installed-settings.php';
const MACHINE_NAME = /^[a-z][a-z0-9_]*$/;
const DRIVER_CLASS = /^Drupal\\[a-z][a-z0-9_]*\\Driver\\Database\\[A-Za-z0-9_]+$/;
/** Lines the install script writes to stderr: the task reached, or a module or theme installed. */
const INSTALLER_MARKER = /^@buildsmith-(task|module|theme) (.*)$/gm;
const TASK_MARKER = /^(\d+)\/(\d+)(?: (.*))?$/;

/**
 * The trusted entry script. It runs Drupal's own installer with the sqlite driver against a fresh
 * site directory, installs extra modules, rebuilds caches through Drupal's API instead of drush,
 * and writes a small JSON report. It refuses a site directory that already has a database
 * configured. The shipping pack's configuration edits and uid 1 scrub are not here: a consumer
 * adds them through `postInstall`.
 */
/** Blanks every database password in a connection map. Connections are read from the live install, not parsed from text. */
export const REDACT_CONNECTIONS_PHP = String.raw`function bs_redact_connections(array $connections): array
{
	foreach ($connections as $key => $targets) {
		foreach ($targets as $target => $info) {
			if (array_key_exists('password', $info)) {
				$connections[$key][$target]['password'] = '';
			}
		}
	}
	return $connections;
}
`;

const PROVISION_SCRIPT =
	String.raw`<?php
use Drupal\Component\Serialization\Yaml;
use Drupal\Core\Database\Database;
${REDACT_CONNECTIONS_PHP}
use Drupal\Core\DrupalKernel;
use Drupal\Core\Recipe\Recipe;
use Drupal\Core\Recipe\RecipeRunner;
use Drupal\Core\Site\Settings;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;

function bs_copy_tree(string $from, string $to): void {
	mkdir($to, 0775, true);
	$items = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($from, FilesystemIterator::SKIP_DOTS), RecursiveIteratorIterator::SELF_FIRST);
	foreach ($items as $item) {
		$target = $to . '/' . substr($item->getPathname(), strlen($from) + 1);
		if ($item->isDir()) {
			mkdir($target, 0775, true);
		}
		else {
			copy($item->getPathname(), $target);
		}
	}
}

function bs_remove_tree(string $dir): void {
	$items = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($dir, FilesystemIterator::SKIP_DOTS), RecursiveIteratorIterator::CHILD_FIRST);
	foreach ($items as $item) {
		$item->isDir() ? rmdir($item->getPathname()) : unlink($item->getPathname());
	}
	rmdir($dir);
}

$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['secrets']['adminPassword'])) {
	fwrite(STDERR, "the job input is not a provision request\n");
	exit(2);
}
$secrets = $input['secrets'];
$projectRoot = getcwd();
$root = $input['webroot'] === '.' ? $projectRoot : $projectRoot . '/' . $input['webroot'];
$sitePath = 'sites/' . $input['siteDir'];
$absSite = $root . '/' . $sitePath;
$database = $input['database'] ?? null;
$dbRelative = $database === null ? $sitePath . '/files/.ht.sqlite' : '';
chdir($root);

$settingsFile = $absSite . '/settings.php';
if (is_file($settingsFile) && preg_match('/^\s*\$databases\[/m', (string) file_get_contents($settingsFile))) {
	fwrite(STDERR, "refusing to install: $sitePath/settings.php already configures a database\n");
	exit(2);
}
if ($database === null && is_file($root . '/' . $dbRelative)) {
	fwrite(STDERR, "refusing to install: $dbRelative already exists\n");
	exit(2);
}
if (!is_dir($absSite . '/files')) {
	mkdir($absSite . '/files', 0775, true);
}
if (!is_file($settingsFile)) {
	copy($root . '/sites/default/default.settings.php', $settingsFile);
	chmod($settingsFile, 0664);
}
if (isset($database['settingsPhp'])) {
	file_put_contents($settingsFile, "\n" . $database['settingsPhp'] . "\n", FILE_APPEND);
}
if (is_string($input['anachronPhp'] ?? null)) {
	file_put_contents($settingsFile, "\n" . $input['anachronPhp'] . "\n", FILE_APPEND);
}
// profiles such as social need a private path to install; it is removed after the install
$privateDir = $projectRoot . '/tmp/private';
mkdir($privateDir, 0775, true);
file_put_contents($settingsFile, "\n\$settings['file_private_path'] = '" . $privateDir . "';\n", FILE_APPEND);
$driver = $database['driver'] ?? 'Drupal\\sqlite\\Driver\\Database\\sqlite';

define('MAINTENANCE_MODE', 'install');
$classLoader = require $root . '/autoload.php';
if (!is_object($classLoader)) {
	fwrite(STDERR, "autoload.php returned no ClassLoader\n");
	exit(1);
}
// the worker's settings override registers both roots, so the install needs them too
$drupflareRoot = $root . '/modules/custom/drupflare/src/';
if (is_dir($drupflareRoot)) {
	$classLoader->addPsr4('Drupal\\drupflare\\', $drupflareRoot);
}
$library = $root . '/libraries/drupflare-stream-http/src/';
if (is_dir($library)) {
	$classLoader->addPsr4('Drupflare\\StreamHttp\\', $library);
}
require_once $root . '/core/includes/install.core.inc';

$tasksRun = 0;
$taskSeconds = [];
$parameters = ['profile' => $input['profile'], 'langcode' => 'en'];
if (isset($input['existingConfig'])) {
	$syncDir = $projectRoot . '/tmp/config-sync';
	bs_copy_tree($projectRoot . '/' . $input['existingConfig'], $syncDir);
	$extension = Yaml::decode((string) file_get_contents($syncDir . '/core.extension.yml'));
	if (($extension['profile'] ?? null) !== $input['profile']) {
		fwrite(STDERR, 'the configuration installs profile ' . ($extension['profile'] ?? 'none') . ', not ' . $input['profile'] . "\n");
		exit(2);
	}
	$extension['module'][explode('\\', $driver)[1]] ??= 0;
	file_put_contents($syncDir . '/core.extension.yml', Yaml::encode($extension));
	file_put_contents($settingsFile, "\n\$settings['config_sync_directory'] = '" . $syncDir . "';\n", FILE_APPEND);
	$parameters['existing_config'] = TRUE;
}

	$_SERVER['HTTP_HOST'] ??= 'localhost';
$mark = hrtime(true);
install_drupal($classLoader, [
	'interactive' => false,
	'site_path' => $sitePath,
	'parameters' => $parameters,
	'forms' => array_replace_recursive($input['forms'], [
		'install_settings_form' => ['driver' => $driver, $driver => $database['form'] ?? ['database' => $dbRelative]],
		'install_configure_form' => [
			'site_name' => $input['siteName'],
			'site_mail' => $input['siteMail'],
			'account' => [
				'name' => $input['adminName'],
				'mail' => $input['adminMail'],
				'pass' => ['pass1' => $secrets['adminPassword'], 'pass2' => $secrets['adminPassword']],
			],
			'enable_update_status_module' => false,
			'enable_update_status_emails' => null,
		],
	]),
], function (array $state) use (&$tasksRun, &$taskSeconds, &$mark) {
	// the position among all tasks, skipped ones included, so it only moves forward; one more step is the rebuild
	$tasks = install_tasks($state);
	$names = array_keys($tasks);
	$label = trim(preg_replace('/\s+/', ' ', (string) ($tasks[$state['active_task']]['display_name'] ?? '')));
	fwrite(STDERR, '@buildsmith-task ' . (array_search($state['active_task'], $names) + 1) . '/' . (count($names) + 1) . ($label === '' ? '' : ' ' . $label) . "\n");
	$tasksRun++;
	$now = hrtime(true);
	$taskSeconds[$state['active_task']] = round(($now - $mark) / 1e9, 3);
	$mark = $now;
});
if (isset($input['existingConfig'])) {
	bs_remove_tree($syncDir);
}
bs_remove_tree($privateDir);
if ($database === null && !is_file($root . '/' . $dbRelative)) {
	fwrite(STDERR, "install reported success but $dbRelative does not exist\n");
	exit(1);
}

$request = Request::create('/', 'GET');
$kernel = new DrupalKernel('prod', $classLoader);
DrupalKernel::bootEnvironment();
$kernel->setSitePath($sitePath);
Settings::initialize($root, $sitePath, $classLoader);
$kernel->boot();
$kernel->preHandle($request);

$extraInstalled = [];
foreach ($input['modules'] as $module) {
	if (!Drupal::moduleHandler()->moduleExists($module)) {
		fwrite(STDERR, '@buildsmith-module ' . $module . "\n");
		Drupal::service('module_installer')->install([$module]);
		$extraInstalled[] = $module;
	}
}
foreach ($input['themes'] as $index => $theme) {
	fwrite(STDERR, '@buildsmith-theme ' . $theme . "\n");
	Drupal::service('theme_installer')->install([$theme]);
	if ($index === 0) {
		Drupal::configFactory()->getEditable('system.theme')->set('default', $theme)->save();
	}
}
foreach ($input['recipes'] as $recipe) {
	RecipeRunner::processRecipe(Recipe::createFromDirectory($projectRoot . '/' . $recipe));
}
Drupal::state()->set('system.cron_key', $secrets['cronKey']);
drupal_flush_all_caches();

/*POST_INSTALL*/

$settingsSource = (string) file_get_contents($settingsFile);
$settingsSource = preg_replace('/^\s*\$settings\[.hash_salt.\]\s*=.*$/m', '', $settingsSource);
$settingsSource = preg_replace('/^\s*\$settings\[.config_sync_directory.\]\s*=.*$/m', '', $settingsSource);
$settingsSource = preg_replace('/^\s*\$settings\[.file_private_path.\]\s*=.*$/m', '', $settingsSource);
chmod($settingsFile, 0664);
file_put_contents($settingsFile, rtrim($settingsSource) . "\n\$settings['hash_salt'] = '" . $secrets['hashSalt'] . "';\n");

$db = Drupal::database();
if ($database === null) {
	$tables = (int) $db->query("SELECT COUNT(*) FROM sqlite_master WHERE type='table'")->fetchField();
	$db->query('PRAGMA wal_checkpoint(TRUNCATE)');
}
else {
	$tables = count($db->schema()->findTables('%'));
}
$kernel->terminate($request, new Response());

@mkdir($projectRoot . '/tmp', 0775, true);
$redacted = bs_redact_connections(Database::getAllConnectionInfo());
if ($redacted === []) {
	fwrite(STDERR, "refusing to write the redacted settings: no database connection\n");
	exit(1);
}
foreach ($redacted as $targets) {
	foreach ($targets as $info) {
		if (($info['password'] ?? '') !== '') {
			fwrite(STDERR, "refusing to write the redacted settings: a password survived\n");
			exit(1);
		}
	}
}
file_put_contents($projectRoot . '/installed-settings.php', file_get_contents($root . '/sites/default/default.settings.php') . "\n" . ($database['settingsPhp'] ?? '') . "\n\$databases = " . var_export($redacted, true) . ";\n");
file_put_contents($projectRoot . '/` +
	RESULT_PATH +
	String.raw`', json_encode([
	'phpVersion' => PHP_VERSION,
	'tables' => $tables,
	'installTasks' => $tasksRun,
	'taskSeconds' => $taskSeconds,
	'extraModules' => $extraInstalled,
	'database' => $dbRelative,
], JSON_UNESCAPED_SLASHES));
`;

/** What the entry script reported about the install. */
export interface ProvisionReport {
	phpVersion: string;
	/** Tables in the installed database. */
	tables: number;
	installTasks: number;
	/** Seconds each installer task took, by task name. Zero where the clock stands still. */
	taskSeconds?: Record<string, number>;
	/** Modules installed after the profile, from the `modules` option. */
	extraModules: string[];
	/** The database path relative to the web root, or `''` with the `database` option. */
	database: string;
}

/** A database driver other than core's sqlite, one that writes no database file. */
export interface DrupalDatabase {
	/** The driver's namespace and class, such as `Drupal\\mymodule\\Driver\\Database\\mydriver`. */
	driver: string;
	/** Values of the driver's own fields in the install settings form. */
	form: Record<string, string>;
	/** PHP appended to `settings.php` before the install, such as the autoload lines it needs. */
	settingsPhp?: string;
}

/**
 * The driver `drupflare/rom` ships, for an install into a Durable Object's SQLite. Its settings find
 * the module wherever the project's installer paths put it.
 *
 * @example
 * ```ts
 * declare const host: { drupalDatabase?: DrupalDatabase };
 * host.drupalDatabase = ROM_DATABASE;
 * ```
 */
export const ROM_DATABASE: DrupalDatabase = {
	driver: 'Drupal\\cfw_do_sqlite\\Driver\\Database\\cfw_do_sqlite',
	form: { database: 'durable-object' },
	settingsPhp: String.raw`$class_loader->addPsr4('Drupal\\sqlite\\Driver\\Database\\sqlite\\', $app_root . '/core/modules/sqlite/src/Driver/Database/sqlite/');
foreach (['/modules/contrib', '/modules', '/modules/custom'] as $rom) {
	if (is_file($app_root . $rom . '/cfw_do_sqlite/src/pdo-shim.php')) {
		require_once $app_root . $rom . '/cfw_do_sqlite/src/pdo-shim.php';
		break;
	}
}`
};

/** Options for {@link provisionDrupal}. */
export interface ProvisionDrupalOptions {
	tree: TreeHandle;
	/** Machine name of the install profile. */
	profile: string;
	site: {
		name: string;
		mail?: string;
		adminName?: string;
		adminMail?: string;
		/** Directory under `sites/`. Default `default`, which is where production carries writes. */
		dir?: string;
		/** Replaces the generated admin password. Still a secret: it never appears in the outcome. */
		adminPassword?: string;
	};
	/**
	 * Secrets to use instead of generating them. A bake passes its own so it can scan the output
	 * for them. They are never written to an output.
	 */
	secrets?: ProvisionSecrets;
	/** Installs through this driver instead of core's sqlite. Its module must be in the tree. */
	database?: DrupalDatabase;
	/** PHP appended to `settings.php` after the database's `settingsPhp`, loading the mounted anachron. */
	anachronPhp?: string;
	/** Machine names of modules to install after the profile. */
	modules?: readonly string[];
	/** Machine names of themes to install after the modules. The first becomes the default. */
	themes?: readonly string[];
	/** Tree-relative directories of Drupal recipes, applied after the modules. Each needs a `recipe.yml`. */
	recipes?: readonly string[];
	/**
	 * Install form values by form ID and field, as drush's `form.field=value` arguments name them.
	 * The installer's own settings and configure forms are set after these.
	 */
	forms?: Readonly<Record<string, Readonly<Record<string, string>>>>;
	/**
	 * Tree-relative configuration directory to install from instead of the profile's own. Its
	 * `core.extension.yml` names the profile, which must equal `profile`. The job copies it, adds
	 * the sqlite driver to the module list and reads it from the site's `files` directory.
	 */
	existingConfig?: string;
	runner: Runner;
	host: Pick<Host, 'blobs' | 'trees'>;
	meter: BudgetMeter;
	limits?: { memoryBytes?: number; cpuMs?: number; deadlineMs?: number };
	/**
	 * PHP statements run after the install and cache rebuild, before the report is written. They
	 * see `$projectRoot`, `$root`, `$sitePath`, `$classLoader`, `$kernel`, `$request` and `$input`,
	 * with Drupal booted. Pass the shipping pack's configuration edits here, not in the entry.
	 */
	postInstall?: string;
	/**
	 * Reports each installer task PHP reaches, with its display name, between slices of a runner
	 * that slices. It is awaited before the next slice.
	 */
	onProgress?: (done: number, total: number, task?: string) => unknown;
	/** Reports each module or theme PHP installs after the profile, between slices. */
	onLog?: (message: string) => unknown;
	/** Most runner calls before giving up. Default 100000. */
	maxCalls?: number;
	signal?: AbortSignal;
}

/** What {@link provisionDrupal} produced. Secret values are not part of it. */
/** The generated secrets. They stay in memory: the job's outputs and the tree never hold them. */
export interface ProvisionSecrets {
	adminPassword: string;
	hashSalt: string;
	cronKey: string;
}

export interface ProvisionOutcome {
	/** The last runner result. */
	result: ExecutionResult;
	/** Runner calls it took: more than one means the job was cut and resumed. */
	calls: number;
	report: ProvisionReport;
	/** Tree-relative web root, or `.` when the tree root is the web root. */
	webroot: string;
	siteDir: string;
	/** Tree-relative path of the site's files directory. */
	filesRoot: string;
	/** Tree-relative path of the sqlite database, a key of `result.outputs`. `''` without one. */
	databasePath: string;
	scriptDigest: Digest;
}

/**
 * The carry roots a provisioning run needs: the site's files directory, its settings file and the
 * guest temp directory. Give them to a runner built with `carryRoots`.
 */
export function drupalCarryRoots(webroot: string, siteDir = 'default'): string[] {
	const base = webroot === '.' ? `sites/${siteDir}` : `${webroot}/sites/${siteDir}`;
	return [`${base}/files`, `${base}/settings.php`, '/tmp'];
}

/** A relative path with no empty, `.` or `..` segment, so it cannot leave the tree. */
const isTreePath = (path: string) =>
	path !== '' &&
	!path.startsWith('/') &&
	path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

const refuse = (field: string) =>
	new BuildsmithError('PolicyDenied', `the provision option ${field} is not valid`, {
		stage: 'plan',
		remedy: `correct ${field}`
	});

/**
 * Installs Drupal into a prepared tree by running a trusted PHP entry through `runner`, resuming
 * the job each time the runner cuts it. The admin password, hash salt and cron key come from
 * `crypto.getRandomValues`, travel by name in `job.secrets` and by value in the input file, and
 * are not returned. The audit and PHP version steps the Dashboard runs are not fatal here either:
 * the PHP version comes from the same run, and advisories are the caller's to read.
 *
 * Throws `PolicyDenied` for a profile, module or directory that is not a machine name,
 * `Unsatisfiable` when the tree has no Drupal web root, `BudgetExhausted` past `maxCalls` or the
 * meter's limits, and `ExecutionRequired` when PHP exits with an error.
 */
export async function provisionDrupal(options: ProvisionDrupalOptions): Promise<ProvisionOutcome> {
	const { tree, host, runner, meter } = options;
	const siteDir = options.site.dir ?? 'default';
	const modules = [...(options.modules ?? [])];
	if (!MACHINE_NAME.test(options.profile)) throw refuse('profile');
	if (!MACHINE_NAME.test(siteDir) && siteDir !== 'default') throw refuse('site.dir');
	if (!modules.every((name) => MACHINE_NAME.test(name))) throw refuse('modules');
	const themes = [...(options.themes ?? [])];
	if (!themes.every((name) => MACHINE_NAME.test(name))) throw refuse('themes');
	if (options.site.name === '') throw refuse('site.name');
	if (options.site.adminPassword === '') throw refuse('site.adminPassword');
	const { database } = options;
	if (database !== undefined && !DRIVER_CLASS.test(database.driver)) {
		throw refuse('database.driver');
	}
	const recipes = [...(options.recipes ?? [])];
	if (!recipes.every(isTreePath)) throw refuse('recipes');
	if (options.existingConfig !== undefined && !isTreePath(options.existingConfig)) {
		throw refuse('existingConfig');
	}
	const forms = { ...options.forms };
	const formsOk = Object.entries(forms).every(
		([id, fields]) =>
			MACHINE_NAME.test(id) &&
			Object.entries(fields).every(
				([name, value]) => MACHINE_NAME.test(name) && typeof value === 'string'
			)
	);
	if (!formsOk) throw refuse('forms');

	const manifest = await storedTree(host, tree);
	const paths = new Set(manifest.entries.map((entry) => entry.path));
	const INSTALLER = 'core/includes/install.core.inc';
	const webroot = paths.has(INSTALLER)
		? '.'
		: WEB_DIRS.find((dir) => paths.has(`${dir}/${INSTALLER}`));
	if (webroot === undefined) {
		throw new BuildsmithError('Unsatisfiable', 'the tree has no Drupal web root', {
			stage: 'plan',
			remedy: `put Drupal core under one of ${WEB_DIRS.join(', ')}`
		});
	}
	if (!paths.has(`${webroot === '.' ? '' : `${webroot}/`}autoload.php`)) {
		throw new BuildsmithError('Unsatisfiable', 'the web root has no autoload.php', {
			stage: 'plan',
			remedy: 'run composer install and the Drupal scaffold before provisioning'
		});
	}

	for (const dir of recipes) {
		if (!paths.has(`${dir}/recipe.yml`)) {
			throw new BuildsmithError('Unsatisfiable', `the tree has no recipe at ${dir}`, {
				stage: 'plan',
				remedy: 'put a recipe.yml in that directory or drop it from recipes'
			});
		}
	}
	const { existingConfig } = options;
	if (existingConfig !== undefined && !paths.has(`${existingConfig}/core.extension.yml`)) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`the tree has no configuration at ${existingConfig}`,
			{
				stage: 'plan',
				remedy: 'put core.extension.yml and the rest of the configuration in that directory'
			}
		);
	}
	const filesRoot = `${webroot === '.' ? '' : `${webroot}/`}sites/${siteDir}/files`;
	const secretNames = ['adminPassword', 'hashSalt', 'cronKey'] as const;
	const secrets = {
		adminPassword:
			options.site.adminPassword ?? options.secrets?.adminPassword ?? randomSecret(24),
		hashSalt: options.secrets?.hashSalt ?? randomSecret(55),
		cronKey: options.secrets?.cronKey ?? randomSecret(32)
	};
	const label = 'the Drupal install';
	const input = {
		webroot,
		siteDir,
		profile: options.profile,
		siteName: options.site.name,
		siteMail: options.site.mail ?? 'admin@example.com',
		adminName: options.site.adminName ?? 'admin',
		adminMail: options.site.adminMail ?? 'admin@example.com',
		modules,
		themes,
		recipes,
		forms,
		existingConfig: existingConfig ?? null,
		database: database ?? null,
		anachronPhp: options.anachronPhp ?? null,
		secrets
	};
	const script = PROVISION_SCRIPT.replace('/*POST_INSTALL*/', options.postInstall ?? '');
	let reported = 0;
	let slices = 0;
	const { onProgress, onLog } = options;
	const outcome = await runPhp(options, {
		...(onProgress || onLog
			? {
					onSlice: async ({ stderr }: { stderr: string }) => {
						// a slice is a heartbeat, so a long installer step is never silent
						await onLog?.(`Drupal installer running, slice ${++slices}`);
						for (const [, kind, rest = ''] of stderr.matchAll(INSTALLER_MARKER)) {
							if (kind === 'module' || kind === 'theme') {
								await onLog?.(`Installing ${rest} ${kind}`);
								continue;
							}
							const [, done, total, task] = TASK_MARKER.exec(rest) ?? [];
							if (done === undefined || Number(done) <= reported) continue;
							reported = Number(done);
							await onProgress?.(reported, Number(total), task || undefined);
						}
					}
				}
			: {}),
		operation: PROVISION_OPERATION,
		script,
		tree,
		input,
		secrets: secretNames,
		outputs: [`${filesRoot}/`, REDACTED_SETTINGS_PATH, RESULT_PATH],
		// core's media icons are .png files, which the default rule leaves out
		mount: 'assets',
		label,
		remedy: 'read the stderr tail and the install log'
	});
	const { result, calls, scriptDigest } = outcome;
	meter.spend('files', Object.keys(result.outputs).filter((key) => !key.endsWith('/')).length);

	const report = await readReport<ProvisionReport>(host, outcome, RESULT_PATH, label);
	const databasePath =
		database === undefined ? `${webroot === '.' ? '' : `${webroot}/`}${report.database}` : '';
	if (database === undefined && result.outputs[databasePath] === undefined) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			'the install reported a database it did not output',
			{
				stage: 'execute'
			}
		);
	}
	return {
		result,
		calls,
		report,
		webroot,
		siteDir,
		filesRoot,
		databasePath,
		scriptDigest
	};
}
