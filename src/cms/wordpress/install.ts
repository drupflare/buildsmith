import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type {
	ExecutionResult,
	Host,
	Runner,
	TreeEntry,
	TreeHandle,
	TreeManifest
} from '../../core/types';
import { randomSecret, readReport, runPhp, storedTree } from '../../php/job';
import { readBytes } from '../../storage/cas';
import { STOCK_LAYOUT, type WordPressLayout } from './layout';

/** The operation the installer job runs. A runner must list it in its capabilities. */
export const INSTALL_OPERATION = 'install-wordpress';
/** The operation the activation job runs. */
export const ACTIVATE_OPERATION = 'activate-wordpress';

const INSTALL_REPORT = 'tmp/buildsmith-install.json';
const ACTIVATE_REPORT = 'tmp/buildsmith-activate.json';

/**
 * Lays a job's writes and outputs over the tree it ran on. A digest sets the file, null removes it,
 * and an output wins over a write of the same path. Directory keys and `tmp/` stay out.
 */
async function overlayJob(
	host: Pick<Host, 'blobs' | 'trees'>,
	base: TreeManifest,
	result: ExecutionResult
): Promise<TreeManifest> {
	const entries = new Map<string, TreeEntry>(base.entries.map((entry) => [entry.path, entry]));
	const changes: Record<string, Digest | null> = { ...result.writes, ...result.outputs };
	for (const [path, digest] of Object.entries(changes)) {
		if (path.endsWith('/') || path.startsWith('tmp/')) continue;
		if (digest === null) {
			entries.delete(path);
			continue;
		}
		const bytes = await readBytes(host.blobs, digest);
		if (bytes === null) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				`the output ${path} is not in the store`,
				{
					stage: 'execute'
				}
			);
		}
		entries.set(path, {
			path,
			mode: entries.get(path)?.mode ?? '100644',
			size: bytes.byteLength,
			digest
		});
	}
	return host.trees.put([...entries.values()]);
}

const DEFAULT_THEME = 'twentytwentyfive';
const THEME_STYLE = /^([^/]+)\/style\.css$/;
const TEMPLATE_HEADER = /^[ \t]*Template:[ \t]*([^\s*]+)/m;

/**
 * The theme a site switches to when core's default theme is not in the tree: the project's only
 * theme, or the one child theme over its parent. Unrelated themes are named in the error, not guessed.
 */
async function projectTheme(
	host: Pick<Host, 'blobs'>,
	entries: readonly TreeEntry[],
	layout: WordPressLayout
): Promise<string | undefined> {
	const dir = layout.content === '' ? 'themes/' : `${layout.content}/themes/`;
	const themes = entries.flatMap((entry) => {
		if (!entry.path.startsWith(dir) || entry.digest === undefined) return [];
		const slug = THEME_STYLE.exec(entry.path.slice(dir.length))?.[1];
		return slug === undefined ? [] : [{ slug, digest: entry.digest }];
	});
	const slugs = themes.map((theme) => theme.slug);
	if (slugs.length === 0 || slugs.includes(DEFAULT_THEME)) return undefined;
	if (slugs.length === 1) return slugs[0];
	const children: string[] = [];
	for (const theme of themes) {
		const head = (await readBytes(host.blobs, theme.digest)) ?? new Uint8Array();
		const template = TEMPLATE_HEADER.exec(
			new TextDecoder().decode(head.subarray(0, 8192))
		)?.[1];
		if (template !== undefined && template !== theme.slug && slugs.includes(template)) {
			children.push(theme.slug);
		}
	}
	if (children.length === 1) return children[0];
	throw new BuildsmithError(
		'Unsatisfiable',
		`the tree has several themes (${slugs.join(', ')}) and no one child theme to activate`,
		{ stage: 'execute', remedy: 'name the theme to switch to in input.theme' }
	);
}

/**
 * Each name in `input.env` is set from its secret first, since a project's config reads the
 * environment when wp-config loads.
 */
export const LOAD_ENV = String.raw`foreach ($input['env'] ?? [] as $name) {
	$value = $input['secrets'][$name];
	putenv("$name=$value");
	$_ENV[$name] = $value;
	$_SERVER[$name] = $value;
}
`;

/** Loads core from the layout's directory, after the environment is set. */
const LOAD_WORDPRESS = String.raw`${LOAD_ENV}foreach ($input['server'] ?? [] as $name => $value) {
	$_SERVER[$name] = $value;
}
$core = $input['core'] ?? '';
require_once getcwd() . '/' . ($core === '' ? '' : $core . '/') . 'wp-load.php';
buildsmith_step('core loaded');
`;

// marks each step on stderr as it starts, so an exit that prints nothing else still names the step
export const STEP_HELPER = String.raw`$step = 'start';
function buildsmith_step(string $name): void {
	global $step;
	$step = $name;
	$peak = intdiv(memory_get_peak_usage(true), 1048576);
	fwrite(STDERR, "buildsmith step: $name, peak $peak MiB\n");
}
`;

/**
 * Runs core's installer. `WP_INSTALLING` is set, as core's own install screen sets it. WordPress
 * skips loading active plugins while it is set, so activation runs in its own job.
 */
const INSTALL_SCRIPT = String.raw`<?php
${STEP_HELPER}define('WP_INSTALLING', true);
// a CLI run has no PHP_SELF; WordPress reads it while it loads
$_SERVER['PHP_SELF'] = '/index.php';
// a fatal error leaves no output when display_errors is off; plain warnings are not fatal
$reported = false;
register_shutdown_function(function () use (&$reported, &$step) {
	if ($reported) return;
	$e = error_get_last();
	$fatal = E_ERROR | E_PARSE | E_CORE_ERROR | E_COMPILE_ERROR | E_USER_ERROR | E_RECOVERABLE_ERROR;
	// error_get_last also holds plain warnings, such as a stand-in's at boot
	$why = $e !== null && ($e['type'] & $fatal)
		? 'fatal: ' . $e['message'] . ' at ' . basename($e['file']) . ':' . $e['line']
		: 'the script ended before its report was written, at step: ' . $step;
	$line = $why . "\n";
	fwrite(STDERR, $line);
	echo $line;
});
buildsmith_step('read the install request');
$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['secrets']['adminPassword'])) {
	fwrite(STDERR, "the job input is not an install request\n");
	exit(2);
}
buildsmith_step('load core');
${LOAD_WORDPRESS}require_once ABSPATH . 'wp-admin/includes/upgrade.php';
buildsmith_step('check the install state');
if (is_blog_installed()) {
	fwrite(STDERR, "refusing to install: WordPress is already installed\n");
	exit(2);
}
$multisite = is_multisite();
if ($multisite) {
	buildsmith_step('install the network');
	install_network();
}
buildsmith_step('install the site');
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
if ($multisite) {
	$domain = defined('DOMAIN_CURRENT_SITE') && DOMAIN_CURRENT_SITE
		? DOMAIN_CURRENT_SITE
		: parse_url(home_url(), PHP_URL_HOST);
	$path = defined('PATH_CURRENT_SITE') ? PATH_CURRENT_SITE : '/';
	$subdomain = defined('SUBDOMAIN_INSTALL') && SUBDOMAIN_INSTALL;
	buildsmith_step('populate the network');
	$network = populate_network(
		1,
		$domain,
		$input['adminMail'],
		$input['siteName'],
		$path,
		$subdomain
	);
	if (is_wp_error($network)) {
		fwrite(STDERR, 'populate_network: ' . $network->get_error_message() . "\n");
		exit(3);
	}
	// populate_network skips the main site when the install is already multisite
	$wpdb->insert($wpdb->blogs, [
		'site_id' => 1,
		'blog_id' => 1,
		'domain' => $domain,
		'path' => $path,
		'registered' => current_time('mysql'),
	]);
	$wpdb->insert($wpdb->sitemeta, ['site_id' => 1, 'meta_key' => 'main_site', 'meta_value' => 1]);
}
buildsmith_step('write the report');
$reported = true;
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
${STEP_HELPER}buildsmith_step('read the activation request');
$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['activate'])) {
	fwrite(STDERR, "the job input is not an activation request\n");
	exit(2);
}
// several plugins activate in this one request; wp-smushit skips its setup redirect and exit when this is set.
$_GET['activate-multi'] = 'true';
$_SERVER['PHP_SELF'] = '/index.php';
$reported = false;
register_shutdown_function(function () use (&$reported, &$step) {
	if ($reported) return;
	$e = error_get_last();
	$fatal = E_ERROR | E_PARSE | E_CORE_ERROR | E_COMPILE_ERROR | E_USER_ERROR | E_RECOVERABLE_ERROR;
	// error_get_last also holds plain warnings, such as a stand-in's at boot
	$why = $e !== null && ($e['type'] & $fatal)
		? 'fatal: ' . $e['message'] . ' at ' . basename($e['file']) . ':' . $e['line']
		: 'the script ended before its report was written, at step: ' . $step;
	$line = $why . "\n";
	fwrite(STDERR, $line);
	echo $line;
});
buildsmith_step('load core');
${LOAD_WORDPRESS}require_once ABSPATH . 'wp-admin/includes/plugin.php';
require_once ABSPATH . 'wp-admin/includes/theme.php';
$activated = [];
foreach ($input['activate'] as $plugin) {
	buildsmith_step("activate $plugin");
	include_once WP_PLUGIN_DIR . '/' . $plugin;
	$error = activate_plugin($plugin, '', false, false);
	if (is_wp_error($error)) {
		fwrite(STDERR, "activating $plugin failed: " . $error->get_error_message() . "\n");
		exit(3);
	}
	$activated[] = $plugin;
}
if (isset($input['theme'])) {
	buildsmith_step('switch the theme');
	switch_theme($input['theme']);
}
buildsmith_step('write the report');
$reported = true;
@mkdir('tmp', 0775, true);
file_put_contents('tmp/buildsmith-activate.json', json_encode([
	'activated' => $activated,
	'phpVersion' => PHP_VERSION,
	'blogInstalled' => is_blog_installed(),
	'muPlugins' => array_values(array_map('basename', wp_get_mu_plugins())),
]));
`;

/**
 * The server variables a visitor's request carries for an origin. A CLI run has none, and a
 * multisite network is found by its host, so each job sets these first, as WP-CLI does with `--url`.
 */
export function requestVariables(origin: string): Record<string, string> {
	const url = new URL(origin);
	return {
		HTTP_HOST: url.host,
		SERVER_NAME: url.hostname,
		SERVER_PORT: url.port || (url.protocol === 'https:' ? '443' : '80'),
		REQUEST_SCHEME: url.protocol.slice(0, -1),
		...(url.protocol === 'https:' ? { HTTPS: 'on' } : {}),
		REQUEST_METHOD: 'GET',
		REQUEST_URI: '/',
		SCRIPT_NAME: '/index.php',
		PHP_SELF: '/index.php',
		REMOTE_ADDR: '127.0.0.1'
	};
}

export interface InstallWordPressOptions {
	tree: TreeHandle;
	/** Plugin main files to activate, in order. `prepareWordPress` returns them dependencies first. */
	activate: readonly string[];
	/**
	 * Theme slug to switch to after the plugins. Default: keep core's default theme when the tree has
	 * it, else the project's own theme (see `projectTheme`).
	 */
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
	/** Where core and content sit. Default: the stock layout. */
	layout?: WordPressLayout;
	/**
	 * Environment both jobs set before core loads, for a project's own config. A secret: it is
	 * never in the outcome or the tree.
	 */
	env?: Readonly<Record<string, string>>;
}

/** What the two jobs report together. */
export interface WordPressInstallReport {
	userId: number;
	activated: string[];
	phpVersion: string;
	blogInstalled: boolean;
	/** The must-use plugin files WordPress loaded, by name. */
	muPlugins: string[];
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
	const layout = options.layout ?? STOCK_LAYOUT;
	const core = layout.core;
	const theme =
		options.theme ??
		(await projectTheme(host, (await storedTree(host, options.tree)).entries, layout));
	const env = options.env ?? {};
	const envNames = Object.keys(env);
	const installLabel = 'the WordPress install';
	const install = await runPhp(options, {
		operation: INSTALL_OPERATION,
		script: INSTALL_SCRIPT,
		tree: options.tree,
		input: {
			siteName: options.site.name,
			adminName: options.site.adminName ?? 'admin',
			adminMail: options.site.adminMail ?? 'admin@example.com',
			core,
			env: envNames,
			server: requestVariables(options.site.origin),
			secrets: {
				adminPassword: options.site.adminPassword ?? randomSecret(24),
				...env
			}
		},
		secrets: ['adminPassword', ...envNames],
		outputs: [INSTALL_REPORT],
		keepWrites: true,
		mount: 'assets',
		label: installLabel,
		remedy: 'read the stderr tail and fix the plugin or the install'
	});
	const { userId } = await readReport<{ userId: number }>(
		host,
		install,
		INSTALL_REPORT,
		installLabel
	);
	const installed = await overlayJob(host, await storedTree(host, options.tree), install.result);

	const activateLabel = 'the WordPress activation';
	const activate = await runPhp(options, {
		operation: ACTIVATE_OPERATION,
		script: ACTIVATE_SCRIPT,
		tree: { digest: installed.digest },
		input: {
			activate: [...options.activate],
			...(theme !== undefined ? { theme } : {}),
			core,
			env: envNames,
			server: requestVariables(options.site.origin),
			secrets: env
		},
		...(envNames.length > 0 ? { secrets: envNames } : {}),
		outputs: [ACTIVATE_REPORT],
		keepWrites: true,
		mount: 'all',
		label: activateLabel,
		remedy: 'read the stderr tail and fix the plugin or the install'
	});
	const activated = await readReport<Omit<WordPressInstallReport, 'userId'>>(
		host,
		activate,
		ACTIVATE_REPORT,
		activateLabel
	);
	const tree = await overlayJob(host, installed, activate.result);
	return {
		result: activate.result,
		calls: install.calls + activate.calls,
		report: { userId, ...activated },
		tree: { digest: tree.digest }
	};
}
