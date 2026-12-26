import type { BudgetMeter } from '../../core/budget';
import type { ExecutionResult, Host, Runner, TreeHandle } from '../../core/types';
import { overlayOutputs, randomSecret, readReport, runPhp, storedTree } from '../../php/job';

/** The operation the installer job runs. A runner must list it in its capabilities. */
export const INSTALL_OPERATION = 'install-wordpress';
/** The operation the activation job runs. */
export const ACTIVATE_OPERATION = 'activate-wordpress';

const INSTALL_REPORT = 'tmp/buildsmith-install.json';
const ACTIVATE_REPORT = 'tmp/buildsmith-activate.json';

/**
 * Runs core's installer. `WP_INSTALLING` is set, as core's own install screen sets it. WordPress
 * skips loading active plugins while it is set, so activation runs in its own job.
 */
const INSTALL_SCRIPT = String.raw`<?php
define('WP_INSTALLING', true);
$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['secrets']['adminPassword'])) {
	fwrite(STDERR, "the job input is not an install request\n");
	exit(2);
}
require_once getcwd() . '/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
if (is_blog_installed()) {
	fwrite(STDERR, "refusing to install: WordPress is already installed\n");
	exit(2);
}
$installed = wp_install(
	$input['siteName'],
	$input['adminName'],
	$input['adminMail'],
	true,
	'',
	wp_slash($input['secrets']['adminPassword']),
	'en_US'
);
if (!is_array($installed) || !isset($installed['user_id'])) {
	fwrite(STDERR, "wp_install did not return a user\n");
	exit(3);
}
@mkdir('tmp', 0775, true);
file_put_contents('tmp/buildsmith-install.json', json_encode(['userId' => (int) $installed['user_id']]));
`;

/**
 * Activates plugins through `activate_plugin`, so each activation hook runs, then switches to the
 * theme when one is named. A WordPress error stops the job with exit 3. Each main file is included
 * first: `register_activation_hook` only registers its callback when the file loads, and a plugin
 * that is not active yet is not loaded at bootstrap.
 */
const ACTIVATE_SCRIPT = String.raw`<?php
$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['activate'])) {
	fwrite(STDERR, "the job input is not an activation request\n");
	exit(2);
}
// several plugins activate in this one request; wp-smushit skips its setup redirect and exit when this is set.
$_GET['activate-multi'] = 'true';
require_once getcwd() . '/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/plugin.php';
require_once ABSPATH . 'wp-admin/includes/theme.php';
$activated = [];
foreach ($input['activate'] as $plugin) {
	include_once WP_PLUGIN_DIR . '/' . $plugin;
	$error = activate_plugin($plugin, '', false, false);
	if (is_wp_error($error)) {
		fwrite(STDERR, "activating $plugin failed: " . $error->get_error_message() . "\n");
		exit(3);
	}
	$activated[] = $plugin;
}
if (isset($input['theme'])) {
	switch_theme($input['theme']);
}
@mkdir('tmp', 0775, true);
file_put_contents('tmp/buildsmith-activate.json', json_encode([
	'activated' => $activated,
	'phpVersion' => PHP_VERSION,
	'blogInstalled' => is_blog_installed(),
]));
`;

export interface InstallWordPressOptions {
	tree: TreeHandle;
	/** Plugin main files to activate, in order. `prepareWordPress` returns them dependencies first. */
	activate: readonly string[];
	/** Theme slug to switch to after the plugins. Default: keep core's default theme. */
	theme?: string;
	site: {
		name: string;
		/** The site address. Must match the origin given to `prepareWordPress`. */
		origin: string;
		adminName?: string;
		adminMail?: string;
		/** Replaces the generated password. Still a secret: it never appears in the outcome. */
		adminPassword?: string;
	};
	runner: Runner;
	host: Pick<Host, 'blobs' | 'trees'>;
	meter: BudgetMeter;
	limits?: { memoryBytes?: number; cpuMs?: number; deadlineMs?: number };
	/** Most runner calls per job before giving up. Default 100000. */
	maxCalls?: number;
	signal?: AbortSignal;
}

/** What the two jobs report together. */
export interface WordPressInstallReport {
	userId: number;
	activated: string[];
	phpVersion: string;
	blogInstalled: boolean;
}

export interface InstallWordPressOutcome {
	/** The activation job's result. Its `outputs` hold the database as it ended. */
	result: ExecutionResult;
	/** Runner calls across both jobs. */
	calls: number;
	report: WordPressInstallReport;
	/** The installed site as a tree: the prepared tree with the database written over it. */
	tree: TreeHandle;
}

/**
 * Installs WordPress into a prepared tree in two jobs: core's installer, then plugin and theme
 * activation in a normal WordPress context. Each job resumes when the runner cuts it. The admin
 * password is generated here from `crypto.getRandomValues`, travels by name in `job.secrets`, and
 * is not returned. The outputs of the first job become the tree the second one runs on.
 *
 * Throws `ExecutionRequired` when a script exits with an error and `IntegrityMismatch` when a job
 * wrote no report.
 */
export async function installWordPress(
	options: InstallWordPressOptions
): Promise<InstallWordPressOutcome> {
	const { host } = options;
	const installLabel = 'the WordPress install';
	const install = await runPhp(options, {
		operation: INSTALL_OPERATION,
		script: INSTALL_SCRIPT,
		tree: options.tree,
		input: {
			siteName: options.site.name,
			adminName: options.site.adminName ?? 'admin',
			adminMail: options.site.adminMail ?? 'admin@example.com',
			secrets: { adminPassword: options.site.adminPassword ?? randomSecret(24) }
		},
		secrets: ['adminPassword'],
		outputs: ['wp-content/database/', INSTALL_REPORT],
		label: installLabel,
		remedy: 'read the stderr tail and fix the plugin or the install'
	});
	const { userId } = await readReport<{ userId: number }>(
		host,
		install,
		INSTALL_REPORT,
		installLabel
	);
	const installed = await overlayOutputs(
		host,
		await storedTree(host, options.tree),
		install.result.outputs
	);

	const activateLabel = 'the WordPress activation';
	const activate = await runPhp(options, {
		operation: ACTIVATE_OPERATION,
		script: ACTIVATE_SCRIPT,
		tree: { digest: installed.digest },
		input: {
			activate: [...options.activate],
			...(options.theme !== undefined ? { theme: options.theme } : {})
		},
		outputs: ['wp-content/database/', ACTIVATE_REPORT],
		label: activateLabel,
		remedy: 'read the stderr tail and fix the plugin or the install'
	});
	const activated = await readReport<Omit<WordPressInstallReport, 'userId'>>(
		host,
		activate,
		ACTIVATE_REPORT,
		activateLabel
	);
	const tree = await overlayOutputs(host, installed, activate.result.outputs);
	return {
		result: activate.result,
		calls: install.calls + activate.calls,
		report: { userId, ...activated },
		tree: { digest: tree.digest }
	};
}
