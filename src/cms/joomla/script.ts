/**
 * The trusted entry script. It runs in two phases, selected by `input.phase`, one job each. The
 * install phase boots the installation application the way its CLI entry does, then runs the models
 * the installer command runs in the same order. The extensions phase runs on the installed tree
 * and boots the administrator application, because the installer application cannot load plugins;
 * it runs anachron's rewriter on a copy of each package and calls `Installer::install()` for it.
 * Each package must write the directories it declares. A root with a configuration file is refused
 * by the install phase, and a root without one by the extensions phase.
 */
export const JOOMLA_INSTALL_SCRIPT = String.raw`<?php
$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['secrets']['adminPassword'], $input['secrets']['dbPassword'])) {
	fwrite(STDERR, "the job input is not a Joomla install request\n");
	exit(2);
}
$secrets = $input['secrets'];
$root = getcwd();
$_SERVER['argv'] = ['joomla'];

function bs_fail(string $message): void {
	$GLOBALS['bsFailed'] = true;
	// the runner reads a failed job's reason from stdout when stderr is not open
	echo $message . "\n";
	fwrite(STDERR, $message . "\n");
	@mkdir(getcwd() . '/tmp', 0777, true);
	@file_put_contents(getcwd() . '/tmp/buildsmith-fail.txt', $message . "\n");
	exit(1);
}

function bs_script_loaded(string $file): bool {
	if (!is_file($file)) return false;
	// an anonymous install class has no name to scan for; the include is the proof it ran
	if (in_array(realpath($file), get_included_files(), true)) return true;
	$tokens = token_get_all((string) file_get_contents($file));
	$namespace = '';
	$classes = [];
	$count = count($tokens);
	for ($i = 0; $i < $count; $i++) {
		if (!is_array($tokens[$i])) continue;
		if ($tokens[$i][0] === T_NAMESPACE) {
			$namespace = '';
			for ($j = $i + 1; $j < $count && $tokens[$j] !== ';' && $tokens[$j] !== '{'; $j++) {
				if (is_array($tokens[$j]) && in_array($tokens[$j][0], [T_STRING, T_NAME_QUALIFIED], true)) $namespace = $tokens[$j][1];
			}
		}
		$scoped = is_array($tokens[$i - 1] ?? null) && $tokens[$i - 1][0] === T_DOUBLE_COLON;
		if ($tokens[$i][0] !== T_CLASS || $scoped) continue;
		$j = $i + 1;
		while ($j < $count && is_array($tokens[$j]) && in_array($tokens[$j][0], [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)) $j++;
		if ($j < $count && is_array($tokens[$j]) && $tokens[$j][0] === T_STRING) {
			$classes[] = ($namespace === '' ? '' : $namespace . '\\') . $tokens[$j][1];
		}
	}
	foreach ($classes as $class) {
		if (class_exists($class, false)) return true;
	}
	return false;
}

if (!is_file($root . '/cfw/Joomla/autoload.php')) bs_fail('the tree has no cfw/Joomla driver');
$cfwLoader = require $root . '/cfw/Joomla/autoload.php';
$cfwLoader->addPsr4('Drupal\\drupflare\\', $root . '/cfw/lib');

// the stand-in aliases these at boot, when nothing can load its classes yet, so the aliases are made here
if (function_exists('mysqli_init')) {
	foreach (['mysqli' => 'Connection', 'mysqli_stmt' => 'Statement', 'mysqli_result' => 'Result', 'mysqli_driver' => 'Driver', 'mysqli_sql_exception' => 'SqlException', 'mysqli_warning' => 'Warning'] as $name => $class) {
		if (!class_exists($name, false)) class_alias('Drupal\\drupflare\\Shim\\Mysqli\\' . $class, $name);
	}
}

function bs_scan_for_secret($db, string $root, string $prefix): void {
	if (!preg_match('/public \$secret = \'([^\']+)\'/', (string) file_get_contents($root . '/configuration.php'), $match)) {
		bs_fail('the installer wrote no site secret');
	}
	$like = $db->quote('%' . $match[1] . '%');
	foreach ($db->getTableList() as $table) {
		if (strpos($table, $prefix) !== 0) continue;
		foreach (array_keys($db->getTableColumns($table, false)) as $column) {
			$hits = (int) $db->setQuery('SELECT COUNT(*) FROM ' . $db->quoteName($table) . ' WHERE ' . $db->quoteName($column) . ' LIKE ' . $like)->loadResult();
			if ($hits > 0) bs_fail('the site secret is in the table ' . $table);
		}
	}
}

if (($input['phase'] ?? 'install') === 'extensions') {
	if (!is_file($root . '/configuration.php')) bs_fail('the extensions phase needs an installed site');
	// a fatal error or an exit leaves no output unless it is echoed here
	$stage = 'start';
	register_shutdown_function(function () use ($root, &$stage) {
		if ($stage === 'done' || !empty($GLOBALS['bsFailed'])) return;
		$e = error_get_last();
		// error_get_last also holds plain warnings, such as a stand-in's at boot
		$fatal = E_ERROR | E_PARSE | E_CORE_ERROR | E_COMPILE_ERROR | E_USER_ERROR | E_RECOVERABLE_ERROR;
		$why = $e !== null && ($e['type'] & $fatal) ? 'fatal: ' . $e['message'] . ' at ' . basename($e['file']) . ':' . $e['line'] : 'the script ended early';
		$line = $why . ' after ' . $stage . "\n";
		echo $line;
		@mkdir($root . '/tmp', 0777, true);
		@file_put_contents($root . '/tmp/buildsmith-fail.txt', $line);
	});
	try {
	define('_JEXEC', 1);
	$_SERVER += ['HTTP_HOST' => 'localhost', 'SERVER_NAME' => 'localhost', 'SERVER_PORT' => 80, 'REQUEST_METHOD' => 'GET', 'REQUEST_URI' => '/administrator/index.php', 'SCRIPT_NAME' => '/administrator/index.php', 'SCRIPT_FILENAME' => $root . '/administrator/index.php'];
	define('JPATH_BASE', $root . '/administrator');
	$stage = 'defines';
	require_once JPATH_BASE . '/includes/defines.php';
	$stage = 'framework';
	require_once JPATH_BASE . '/includes/framework.php';
	$stage = 'the anachron bootstrap';
	require_once $root . '/' . $input['rewriter'] . '/src/Joomla/bootstrap.php';
	$stage = 'the application';
	$container = \Joomla\CMS\Factory::getContainer();
	$container->alias('session.web', 'session.web.administrator')->alias('session', 'session.web.administrator')->alias('JSession', 'session.web.administrator')->alias(\Joomla\CMS\Session\Session::class, 'session.web.administrator')->alias(\Joomla\Session\Session::class, 'session.web.administrator')->alias(\Joomla\Session\SessionInterface::class, 'session.web.administrator');
	$app = $container->get(\Joomla\CMS\Application\AdministratorApplication::class);
	\Joomla\CMS\Factory::$application = $app;
	// execute() is what loads the psr-4 map, and this process never calls it
	$app->createExtensionNamespaceMap();
	// execute() sets this too; install scripts call $app->getLanguage(), and without the file the
	// installer queues bare keys
	$app->loadLanguage();
	$app->getLanguage()->load('lib_joomla', JPATH_ADMINISTRATOR);
	$installer = \Joomla\CMS\Installer\Installer::getInstance();
	$sqlMode = 'set';
	try {
		\Joomla\CMS\Factory::getDbo()->setQuery("SET SESSION sql_mode = ''")->execute();
	} catch (\Throwable $e) {
		$sqlMode = $e->getMessage();
	}
	$installed = [];
	foreach ($input['extensions'] as $index => $extension) {
		$source = $root . '/' . $extension['path'];
		$copy = $root . '/tmp/buildsmith-extensions-rw/' . $index;
		$argv = ['rewrite-syntax.php', $source, $copy, '--joomla'];
		$stage = 'rewriting ' . $extension['path'];
		ob_start();
		include $root . '/' . $input['rewriter'] . '/bin/rewrite-syntax.php';
		$rewritten = json_decode((string) ob_get_clean(), true);
		if (!is_array($rewritten)) bs_fail('the rewriter did not run on ' . $extension['path']);
		$stage = 'loading system plugins before ' . $extension['path'];
		// an admin request loads them, and an earlier package's framework registers itself there
		$cached = new \ReflectionProperty(\Joomla\CMS\Plugin\PluginHelper::class, 'plugins');
		$cached->setValue(null, null);
		\Joomla\CMS\Plugin\PluginHelper::importPlugin('system', null, true, $app->getDispatcher());
		$stage = 'installing ' . $extension['path'];
		$ok = (bool) $installer->install($copy);
		(new \JNamespacePsr4Map())->create();
		$present = true;
		foreach ($extension['roots'] as $dir) {
			if (!is_dir($root . '/' . $dir)) $present = false;
		}
		$scripts = [];
		foreach ($extension['scripts'] as $script) {
			$scripts[] = ['path' => $script, 'ran' => bs_script_loaded($copy . '/' . $script)];
		}
		$messages = array_map(fn($m) => $m['message'], $app->getMessageQueue());
		if ($sqlMode !== 'set') $messages[] = 'the session sql mode was not set: ' . $sqlMode;
		$installed[] = [
			'path' => $extension['path'],
			'installed' => $ok,
			'present' => $present,
			'roots' => $extension['roots'],
			'messages' => $messages,
			'scripts' => $scripts,
			'notes' => $extension['notes'],
			'rewrite' => ['changed' => count($rewritten['changed']), 'refused' => $rewritten['refused']],
		];
	}
	file_put_contents($root . '/tmp/buildsmith-result.json', json_encode(['extensions' => $installed], JSON_UNESCAPED_SLASHES));
	$stage = 'done';
	// exit() here reaches joomla's shutdown handlers and the job ends with status 1
	return;
	} catch (\Throwable $e) {
		while (ob_get_level() > 0) ob_end_clean();
		bs_fail('the extensions phase threw ' . get_class($e) . ': ' . $e->getMessage() . ' at ' . basename($e->getFile()) . ':' . $e->getLine());
	}
}

if (is_file($root . '/configuration.php')) {
	fwrite(STDERR, "refusing to install: configuration.php already exists\n");
	exit(2);
}

define('_JEXEC', 1);
define('_JCLI_INSTALLATION', 1);
define('JPATH_BASE', $root . '/installation');
require_once JPATH_BASE . '/includes/defines.php';
require_once JPATH_BASE . '/includes/framework.php';
JLoader::registerNamespace('Joomla\\CMS\\Installation', JPATH_INSTALLATION . '/src', false, false);
$container = \Joomla\CMS\Factory::getContainer();
$container->registerServiceProvider(new \Joomla\CMS\Installation\Service\Provider\Application());
$container->alias('session', 'session.cli')->alias('JSession', 'session.cli')->alias(\Joomla\CMS\Session\Session::class, 'session.cli')->alias(\Joomla\Session\Session::class, 'session.cli')->alias(\Joomla\Session\SessionInterface::class, 'session.cli');
$app = $container->get(\Joomla\CMS\Installation\Application\CliInstallationApplication::class);
\Joomla\CMS\Factory::$application = $app;

$mvc = $app->getMVCFactory();
$checks = $mvc->createModel('Checks', 'Installation');
if (!$checks->getPhpOptionsSufficient()) {
	foreach ($checks->getPhpOptions() as $option) {
		if (!$option->state) bs_fail($option->notice);
	}
}

$site = $input['site'];
$database = $input['database'];
$cfg = [
	'site_name' => $site['name'],
	'admin_user' => $site['adminName'],
	'admin_username' => $site['adminUser'],
	'admin_email' => $site['adminEmail'],
	'admin_password' => $secrets['adminPassword'],
	'admin_password_plain' => $secrets['adminPassword'],
	'db_type' => $database['type'],
	'db_host' => $database['host'],
	'db_user' => $database['user'],
	'db_pass' => $secrets['dbPassword'],
	'db_pass_plain' => $secrets['dbPassword'],
	'db_name' => $database['name'],
	'db_prefix' => $database['prefix'],
	'db_encryption' => 0,
	'db_sslverifyservercert' => false,
	'db_sslkey' => '',
	'db_sslcert' => '',
	'db_sslca' => '',
	'db_sslcipher' => '',
	'language' => 'en-GB',
	'helpurl' => 'https://help.joomla.org/proxy?keyref=Help{major}{minor}:{keyref}&lang={langcode}',
	'public_folder' => '',
];

try {
	$mvc->createModel('Setup', 'Installation')->validateDbConnection($cfg);
} catch (\Exception $e) {
	bs_fail('the database connection failed: ' . $e->getMessage());
}
$databaseModel = $mvc->createModel('Database', 'Installation');
$databaseModel->createDatabase($cfg);
$dbo = $databaseModel->initialise($cfg);
try {
	$dbo->alterDbCharacterSet($cfg['db_name']);
} catch (\RuntimeException $e) {
}
if (!$databaseModel->backupDatabase($dbo, $cfg['db_prefix'])) {
	bs_fail('the existing tables could not be backed up');
}
foreach (['populate1' => 'base', 'populate2' => 'supports', 'populate3' => 'extensions', 'custom1' => 'localise', 'custom2' => 'custom'] as $step => $schema) {
	if (in_array($step, ['custom1', 'custom2'], true) && !is_file(JPATH_INSTALLATION . '/sql/' . $dbo->getServerType() . '/' . $schema . '.sql')) {
		continue;
	}
	$databaseModel->createTables($schema, $cfg);
}
$mvc->createModel('Configuration', 'Installation')->setup($cfg);
if (!(new \Joomla\CMS\Version())->isInDevelopmentState()) {
	if (!$mvc->createModel('Cleanup', 'Installation')->deleteInstallationFolder()) {
		bs_fail('the installation folder could not be deleted');
	}
}

bs_scan_for_secret($dbo, $root, $database['prefix']);

$tables = 0;
foreach ($dbo->getTableList() as $table) {
	if (strpos($table, $database['prefix']) === 0) $tables++;
}
$report = [
	'joomla' => (new \Joomla\CMS\Version())->getShortVersion(),
	'phpVersion' => PHP_VERSION,
	'tables' => $tables,
	'extensions' => [],
];
file_put_contents($root . '/tmp/buildsmith-result.json', json_encode($report, JSON_UNESCAPED_SLASHES));
`;
