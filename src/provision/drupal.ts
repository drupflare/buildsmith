import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import type { Digest } from '../core/hash';
import type { ExecutionJob, ExecutionResult, Host, Runner, TreeHandle } from '../core/types';
import { putBytes, readBytes } from '../storage/cas';
import { WEB_DIRS } from './steps';

/** The operation name a runner must list in its capabilities to provision Drupal. */
export const PROVISION_OPERATION = 'provision-drupal';

const MiB = 1024 * 1024;
const RESULT_PATH = 'tmp/buildsmith-result.json';
const MACHINE_NAME = /^[a-z][a-z0-9_]*$/;
const ENCODER = new TextEncoder();

/**
 * The trusted entry script. It runs Drupal's own installer with the sqlite driver against a fresh
 * site directory, installs extra modules, rebuilds caches through Drupal's API instead of drush,
 * and writes a small JSON report. It refuses a site directory that already has a database
 * configured. The shipping pack's configuration edits and uid 1 scrub are not here: a consumer
 * adds them through `postInstall`.
 */
const PROVISION_SCRIPT =
	String.raw`<?php
use Drupal\Core\DrupalKernel;
use Drupal\Core\Site\Settings;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;

$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['secrets']['adminPassword'])) {
	fwrite(STDERR, "the job input is not a provision request\n");
	exit(2);
}
$secrets = $input['secrets'];
$projectRoot = getcwd();
$root = $projectRoot . '/' . $input['webroot'];
$sitePath = 'sites/' . $input['siteDir'];
$absSite = $root . '/' . $sitePath;
$dbRelative = $sitePath . '/files/.ht.sqlite';
chdir($root);

$settingsFile = $absSite . '/settings.php';
if (is_file($settingsFile) && preg_match('/^\s*\$databases\[/m', (string) file_get_contents($settingsFile))) {
	fwrite(STDERR, "refusing to install: $sitePath/settings.php already configures a database\n");
	exit(2);
}
if (is_file($root . '/' . $dbRelative)) {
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

define('MAINTENANCE_MODE', 'install');
$classLoader = require $root . '/autoload.php';
if (!is_object($classLoader)) {
	fwrite(STDERR, "autoload.php returned no ClassLoader\n");
	exit(1);
}
require_once $root . '/core/includes/install.core.inc';

$driver = 'Drupal\\sqlite\\Driver\\Database\\sqlite';
$tasksRun = 0;
install_drupal($classLoader, [
	'interactive' => false,
	'site_path' => $sitePath,
	'parameters' => ['profile' => $input['profile'], 'langcode' => 'en'],
	'forms' => [
		'install_settings_form' => ['driver' => $driver, $driver => ['database' => $dbRelative]],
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
	],
], function () use (&$tasksRun) {
	$tasksRun++;
});
if (!is_file($root . '/' . $dbRelative)) {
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
		Drupal::service('module_installer')->install([$module]);
		$extraInstalled[] = $module;
	}
}
Drupal::state()->set('system.cron_key', $secrets['cronKey']);
drupal_flush_all_caches();

/*POST_INSTALL*/

$settingsSource = (string) file_get_contents($settingsFile);
$settingsSource = preg_replace('/^\s*\$settings\[.hash_salt.\]\s*=.*$/m', '', $settingsSource);
chmod($settingsFile, 0664);
file_put_contents($settingsFile, rtrim($settingsSource) . "\n\$settings['hash_salt'] = '" . $secrets['hashSalt'] . "';\n");

$db = Drupal::database();
$tables = (int) $db->query("SELECT COUNT(*) FROM sqlite_master WHERE type='table'")->fetchField();
$db->query('PRAGMA wal_checkpoint(TRUNCATE)');
$kernel->terminate($request, new Response());

@mkdir($projectRoot . '/tmp', 0775, true);
file_put_contents($projectRoot . '/` +
	RESULT_PATH +
	String.raw`', json_encode([
	'phpVersion' => PHP_VERSION,
	'tables' => $tables,
	'installTasks' => $tasksRun,
	'extraModules' => $extraInstalled,
	'database' => $dbRelative,
], JSON_UNESCAPED_SLASHES));
`;

/** What the entry script reported about the install. */
export interface ProvisionReport {
	phpVersion: string;
	/** Tables in the installed sqlite database. */
	tables: number;
	installTasks: number;
	/** Modules installed after the profile, from the `modules` option. */
	extraModules: string[];
	/** The database path relative to the web root. */
	database: string;
}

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
	};
	/** Machine names of modules to install after the profile. */
	modules?: readonly string[];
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
	/** Most runner calls before giving up. Default 100000. */
	maxCalls?: number;
	signal?: AbortSignal;
}

/** What {@link provisionDrupal} produced. Secret values are not part of it. */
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
	/** Tree-relative path of the sqlite database, a key of `result.outputs`. */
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

const refuse = (field: string) =>
	new BuildsmithError('PolicyDenied', `the provision option ${field} is not valid`, {
		stage: 'plan',
		remedy: `correct ${field}`
	});

function randomSecret(bytes: number): string {
	const raw = crypto.getRandomValues(new Uint8Array(bytes));
	let text = '';
	for (const byte of raw) text += String.fromCharCode(byte);
	return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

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
	if (options.site.name === '') throw refuse('site.name');

	const manifest = await host.trees.get(tree.digest);
	if (manifest === null) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`the tree ${tree.digest} is not in the store`,
			{
				stage: 'plan'
			}
		);
	}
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

	const script = PROVISION_SCRIPT.replace('/*POST_INSTALL*/', options.postInstall ?? '');
	const scriptBytes = ENCODER.encode(script);
	const scriptDigest = await putBytes(host.blobs, scriptBytes);
	const filesRoot = `${webroot === '.' ? '' : `${webroot}/`}sites/${siteDir}/files`;
	const secretNames = ['adminPassword', 'hashSalt', 'cronKey'] as const;
	const secrets = {
		adminPassword: randomSecret(24),
		hashSalt: randomSecret(55),
		cronKey: randomSecret(32)
	};
	const job: ExecutionJob = {
		operation: PROVISION_OPERATION,
		language: 'php',
		target: { os: 'any', arch: 'any', runtime: { name: 'php', version: '*' } },
		scriptDigest,
		input: {
			webroot,
			siteDir,
			profile: options.profile,
			siteName: options.site.name,
			siteMail: options.site.mail ?? 'admin@example.com',
			adminName: options.site.adminName ?? 'admin',
			adminMail: options.site.adminMail ?? 'admin@example.com',
			modules,
			secrets
		},
		secrets: secretNames,
		limits: {
			memoryBytes: options.limits?.memoryBytes ?? 512 * MiB,
			cpuMs: options.limits?.cpuMs,
			deadlineMs: options.limits?.deadlineMs ?? 25_000
		},
		outputs: [`${filesRoot}/`, RESULT_PATH]
	};

	const signal = options.signal ?? new AbortController().signal;
	const maxCalls = options.maxCalls ?? 100_000;
	let resume: string | undefined;
	let calls = 0;
	let result: ExecutionResult;
	for (;;) {
		meter.checkDeadline();
		result = await runner.run({ ...job, resume }, tree, signal);
		calls++;
		if (result.done) break;
		if (result.cursor === undefined) {
			throw new BuildsmithError(
				'ExecutionRequired',
				'the runner stopped early without a cursor',
				{
					stage: 'execute',
					retrySafe: false
				}
			);
		}
		if (calls >= maxCalls) {
			throw new BuildsmithError(
				'BudgetExhausted',
				`the install needed more than ${maxCalls} runner calls`,
				{
					stage: 'execute',
					remedy: 'raise maxCalls or lengthen the runner slice'
				}
			);
		}
		resume = result.cursor;
	}
	if (result.exitCode !== 0) {
		const tail = (result.stderr ?? '').trim().split('\n').slice(-8).join('\n');
		throw new BuildsmithError(
			'ExecutionRequired',
			`the Drupal install exited with code ${result.exitCode}: ${tail}`,
			{
				stage: 'execute',
				retrySafe: false,
				remedy: 'read the stderr tail and the install log'
			}
		);
	}
	meter.spend('files', Object.keys(result.outputs).filter((key) => !key.endsWith('/')).length);

	const reportDigest = result.outputs[RESULT_PATH];
	const reportBytes = reportDigest ? await readBytes(host.blobs, reportDigest) : null;
	if (reportBytes === null) {
		throw new BuildsmithError('IntegrityMismatch', 'the install wrote no report', {
			stage: 'execute'
		});
	}
	const report = JSON.parse(new TextDecoder().decode(reportBytes)) as ProvisionReport;
	const databasePath = `${webroot === '.' ? '' : `${webroot}/`}${report.database}`;
	if (result.outputs[databasePath] === undefined) {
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
