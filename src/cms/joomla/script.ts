/**
 * The trusted entry script. It runs in two phases from one file. The site phase boots the
 * installation application the way its CLI entry does, then runs the models the installer command
 * runs in the same order. The extension phase runs in a second process, because the installer
 * application cannot load plugins; it boots the console application the way the CLI front
 * controller does and calls `Installer::install()` for each package. Each package must write the
 * directories it declares. A root with a configuration file is refused.
 */
export const JOOMLA_INSTALL_SCRIPT = String.raw`<?php
$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['secrets']['adminPassword'], $input['secrets']['dbPassword'])) {
	fwrite(STDERR, "the job input is not a Joomla install request\n");
	exit(2);
}
$secrets = $input['secrets'];
$root = getcwd();

function bs_fail(string $message): void {
	fwrite(STDERR, $message . "\n");
	exit(1);
}

if (getenv('BS_PHASE') === 'extensions') {
	define('_JEXEC', 1);
	$_SERVER += ['HTTP_HOST' => 'localhost', 'SERVER_NAME' => 'localhost', 'SERVER_PORT' => 80, 'REQUEST_METHOD' => 'GET', 'REQUEST_URI' => '/administrator/index.php', 'SCRIPT_NAME' => '/administrator/index.php', 'SCRIPT_FILENAME' => $root . '/administrator/index.php'];
	define('JPATH_BASE', $root . '/administrator');
	require_once JPATH_BASE . '/includes/defines.php';
	require_once JPATH_BASE . '/includes/framework.php';
	$container = \Joomla\CMS\Factory::getContainer();
	$container->alias('session.web', 'session.web.administrator')->alias('session', 'session.web.administrator')->alias('JSession', 'session.web.administrator')->alias(\Joomla\CMS\Session\Session::class, 'session.web.administrator')->alias(\Joomla\Session\Session::class, 'session.web.administrator')->alias(\Joomla\Session\SessionInterface::class, 'session.web.administrator');
	$app = $container->get(\Joomla\CMS\Application\AdministratorApplication::class);
	\Joomla\CMS\Factory::$application = $app;
	// execute() is what loads the psr-4 map, and this process never calls it
	$app->createExtensionNamespaceMap();
	$installer = \Joomla\CMS\Installer\Installer::getInstance();
	$installed = [];
	foreach ($input['extensions'] as $extension) {
		$ok = (bool) $installer->install($root . '/' . $extension['path']);
		(new \JNamespacePsr4Map())->create();
		$present = true;
		foreach ($extension['roots'] as $dir) {
			if (!is_dir($root . '/' . $dir)) $present = false;
		}
		$installed[] = [
			'path' => $extension['path'],
			'installed' => $ok,
			'present' => $present,
			'roots' => $extension['roots'],
			'messages' => array_map(fn($m) => $m['message'], $app->getMessageQueue()),
		];
	}
	file_put_contents($root . '/tmp/buildsmith-extensions.json', json_encode($installed, JSON_UNESCAPED_SLASHES));
	exit(0);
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

$log = $root . '/tmp/buildsmith-extensions';
$process = proc_open(
	[PHP_BINARY, '-d', 'memory_limit=' . ini_get('memory_limit'), '-d', 'auto_prepend_file=' . ini_get('auto_prepend_file'), __FILE__],
	[0 => ['file', '/dev/null', 'r'], 1 => ['file', $log . '.out', 'w'], 2 => ['file', $log . '.err', 'w']],
	$pipes,
	$root,
	['BS_PHASE' => 'extensions', 'PATH' => getenv('PATH') ?: '/usr/bin:/bin']
);
if (!is_resource($process)) bs_fail('the extension process did not start');
$status = proc_close($process);
$installed = is_file($log . '.json') ? json_decode((string) file_get_contents($log . '.json'), true) : [];
if ($status !== 0 || count($installed) !== count($input['extensions'])) {
	fwrite(STDERR, (string) @file_get_contents($log . '.err'));
	bs_fail('the extensions did not install: exit ' . $status);
}

$tables = 0;
foreach ($dbo->getTableList() as $table) {
	if (strpos($table, $database['prefix']) === 0) $tables++;
}
$report = [
	'joomla' => (new \Joomla\CMS\Version())->getShortVersion(),
	'phpVersion' => PHP_VERSION,
	'tables' => $tables,
	'extensions' => $installed,
];
file_put_contents($root . '/tmp/buildsmith-result.json', json_encode($report, JSON_UNESCAPED_SLASHES));
foreach ($installed as $extension) {
	if (!$extension['installed'] || !$extension['present']) {
		fwrite(STDERR, 'the package ' . $extension['path'] . ' did not install: ' . implode('; ', $extension['messages']) . "\n");
		exit(1);
	}
}
`;
