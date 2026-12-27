/**
 * The PHP that turns a stock Drupal install into the shipping site database, and the one that
 * compiles its Twig templates. Both run through `provisionDrupal` and `runPhp`; see `bake.ts`.
 */

/**
 * Runs after the install and cache rebuild, inside the provision entry, with Drupal booted. The
 * provision entry rewrites `settings.php` after this, so appended settings lines survive.
 */
export const SITE_POST_INSTALL = String.raw`
$configEdits = [
	'system.performance' => [
		'cache.page.max_age' => 300,
		'css.preprocess' => false,
		'js.preprocess' => false,
	],
	'automated_cron.settings' => ['interval' => 0],
	'system.image' => ['toolkit' => 'cfw_images'],
];
// only the /admin/welcome front page is replaced; /node is a 404 on a profile with no front page view
if (Drupal::config('system.site')->get('page.front') === '/admin/welcome') {
	$configEdits['system.site'] = ['page.front' => '/node'];
}
foreach ($configEdits as $name => $values) {
	$editable = Drupal::configFactory()->getEditable($name);
	foreach ($values as $key => $value) {
		$editable->set($key, $value);
	}
	$editable->save();
}
file_put_contents($settingsFile, "\n\$settings['auto_create_htaccess'] = FALSE;\n", FILE_APPEND);

$db = Drupal::database();
if ($db->schema()->tableExists('watchdog')) {
	$db->truncate('watchdog')->execute();
}

Drupal::service('twig');
$twigPrefix = Drupal::state()->get('twig_extension_hash_prefix', []);
if (!is_array($twigPrefix) || ($twigPrefix['twig_cache_prefix'] ?? '') === '') {
	fwrite(STDERR, "the twig service minted no cache prefix\n");
	exit(1);
}

$db->update('users_field_data')->fields(['pass' => ''])->condition('uid', 1)->execute();
$stillHashed = (int) $db
	->select('users_field_data', 'u')
	->condition('u.pass', '', '<>')
	->countQuery()
	->execute()
	->fetchField();
if ($stillHashed !== 0) {
	fwrite(STDERR, "a password hash survived the scrub in {$stillHashed} row(s)\n");
	exit(1);
}
Drupal::state()->delete('system.cron_key');

$db->query('DROP INDEX IF EXISTS router_alias');
$db->query('CREATE INDEX router_alias ON router (alias) WHERE alias IS NOT NULL');
$aliasIndexSql = (string) $db
	->query("SELECT sql FROM sqlite_master WHERE type='index' AND name='router_alias'")
	->fetchField();
if (!str_contains($aliasIndexSql, 'WHERE')) {
	fwrite(STDERR, "router_alias was not rebuilt partial: {$aliasIndexSql}\n");
	exit(1);
}

foreach (['access_policy', 'data', 'dynamic_page_cache', 'entity', 'page', 'render'] as $bin) {
	if ($db->schema()->tableExists('cache_' . $bin)) {
		continue;
	}
	$backend = Drupal::cache($bin);
	$backend->set('__buildsmith_touch', 1);
	$backend->delete('__buildsmith_touch');
	if (!$db->schema()->tableExists('cache_' . $bin)) {
		fwrite(STDERR, "cache_{$bin} was not created by touching its backend\n");
		exit(1);
	}
}

Drupal::service('router.route_provider')->getRouteCollectionForRequest(Request::create('/'));
$routeCacheRows = (int) $db
	->select('cache_data', 'c')
	->condition('c.cid', 'route:%', 'LIKE')
	->countQuery()
	->execute()
	->fetchField();
if ($routeCacheRows === 0) {
	fwrite(STDERR, "the RouteProvider lookup cached no collection into cache_data\n");
	exit(1);
}

$bins = $db
	->query("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'cache\\_%' ESCAPE '\\'")
	->fetchCol();
foreach ($bins as $bin) {
	if ($bin === 'cache_data') {
		continue;
	}
	foreach (['created', 'expire'] as $column) {
		$index = $bin . '_' . $column;
		$present = (int) $db
			->query("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=:n", [':n' => $index])
			->fetchField();
		if ($present > 0) {
			$db->query('DROP INDEX ' . $index);
		}
	}
}
foreach (
	[
		'node_field_data_node__vid',
		'node_field_data_node_field__uid__target_id',
		'node_field_data_node_field__created',
	]
	as $index
) {
	$present = (int) $db
		->query("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=:n", [':n' => $index])
		->fetchField();
	if ($present > 0) {
		$db->query('DROP INDEX ' . $index);
	}
}

$db->query('PRAGMA wal_checkpoint(TRUNCATE)');
$db->query('VACUUM');
`;

/** The operation a runner must list to compile the Twig templates. */
export const TWIG_BAKE_OPERATION = 'bake-drupal-twig';

/**
 * Compiles the Twig templates a set of paths and the theme registry's extra hooks load, and writes
 * them under `sites/<siteDir>/files/php/twig` with `tmp/twig-bake.json`. The job input names the
 * web root, site directory, `targetMinor` (the PHP minor the runtime runs), `paths`, `hooks` and
 * `mountRoot` (the path the runtime mounts the tree at). It writes its own `settings.php` for the
 * database the install left behind, so the install's settings file, with its hash salt, is never
 * an output. Each class name is recomputed for `targetMinor`; a template whose name the local
 * arithmetic cannot reproduce fails the job.
 */
export const TWIG_BAKE_SCRIPT = String.raw`<?php

use Drupal\Component\Utility\Crypt;
use Drupal\Core\DrupalKernel;
use Drupal\Core\Site\Settings;
use Drupal\Core\Template\TwigPhpStorageCache;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpKernel\HttpKernelInterface;
use Twig\Environment;
use Twig\Extension\EscaperExtension;
use Twig\Extension\SandboxExtension;
use Twig\Template;

$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
$required = ['targetMinor', 'webroot', 'siteDir', 'paths', 'hooks', 'mountRoot', 'database'];
if (!is_array($input) || array_diff($required, array_keys($input ?? [])) !== []) {
	fwrite(STDERR, "the job input is not a twig bake request\n");
	exit(2);
}
$projectRoot = getcwd();
$root = $input['webroot'] === '.' ? $projectRoot : $projectRoot . '/' . $input['webroot'];
$sitePath = 'sites/' . $input['siteDir'];
$absSite = $root . '/' . $sitePath;
$targetMinor = (int) $input['targetMinor'];
chdir($root);

$settingsFile = $absSite . '/settings.php';
$installedSettings = is_file($projectRoot . '/installed-settings.php') ? (string) file_get_contents($projectRoot . '/installed-settings.php') : '';
$settingsBody = function (string $salt, bool $ship = false) use ($root, $sitePath, $input, $installedSettings): string {
	// the shipped file names no driver: a consumer that finds its own there skips its override
	$base = $input['database'] !== null && !$ship
		? $installedSettings
		: file_get_contents($root . '/sites/default/default.settings.php') .
			"\n\$databases['default']['default'] = ['driver' => 'sqlite', 'database' => '" . $sitePath . "/files/.ht.sqlite', 'prefix' => '', 'namespace' => 'Drupal\\sqlite\\Driver\\Database\\sqlite', 'autoload' => 'core/modules/sqlite/src/Driver/Database/sqlite/'];\n";
	return $base .
		(is_string($input['anachronPhp'] ?? null) ? "\n" . $input['anachronPhp'] . "\n" : '') .
		"\$settings['hash_salt'] = '" . $salt . "';\n" .
		"\$settings['php_storage']['twig']['class'] = 'Drupal\\Component\\PhpStorage\\FileStorage';\n" .
		"\$settings['auto_create_htaccess'] = FALSE;\n";
};
// the packed tree's settings carry this block; it reads DRUPAL_ROOT, so only the output gets it
$cliBlock = <<<'PHP'

if (PHP_SAPI === 'cli') {
	$library = __DIR__ . '/../../libraries/drupflare-stream-http/src/';
	if (is_dir($library)) {
		$loader = require DRUPAL_ROOT . '/autoload.php';
		if (is_object($loader)) {
			$loader->addPsr4('Drupflare\\StreamHttp\\', $library);
		}
	}
}
PHP;
file_put_contents($settingsFile, $settingsBody('buildsmith-twig-bake'));
chmod($settingsFile, 0664);

$classLoader = require $root . '/autoload.php';
if (!is_object($classLoader)) {
	fwrite(STDERR, "autoload.php returned no ClassLoader\n");
	exit(1);
}
$library = $root . '/libraries/drupflare-stream-http/src/';
if (is_dir($library)) {
	$classLoader->addPsr4('Drupflare\\StreamHttp\\', $library);
}

$kernel = new DrupalKernel('prod', $classLoader);
DrupalKernel::bootEnvironment();
$kernel->setSitePath($sitePath);
Settings::initialize($root, $sitePath, $classLoader);
$kernel->boot();

// the same FNV-1a as extensionFingerprint in the worker's ops/packed-container.ts, which the runtime compares
function cfwExtensionFingerprint(string $text): string {
	if ($text === '') {
		return '';
	}
	$hash = 0x811c9dc5;
	for ($i = 0, $n = strlen($text); $i < $n; $i++) {
		$hash = (($hash ^ ord($text[$i])) * 0x01000193) & 0xffffffff;
	}
	return strlen($text) . ':' . dechex($hash);
}

$driverDigest = (string) ($input['driverDigest'] ?? '');
if ($driverDigest !== '') {
	// the boot at the runtime root leaves the one row the runtime reads; the install's row names the build path
	$db = Drupal::database();
	$db->query("DELETE FROM cache_container WHERE cid LIKE '%/./%'");
	$extensionText = (string) $db->query("SELECT data FROM config WHERE collection = '' AND name = 'core.extension'")->fetchField();
	$db->query('CREATE TABLE IF NOT EXISTS cfw_packed_container (modules TEXT PRIMARY KEY, driver TEXT NOT NULL, cid TEXT NOT NULL, data BLOB NOT NULL, expire INTEGER NOT NULL, created REAL NOT NULL, serialized INTEGER NOT NULL, tags TEXT NOT NULL, checksum TEXT NOT NULL)');
	$db->query('DELETE FROM cfw_packed_container');
	$db->query(
		"INSERT OR REPLACE INTO cfw_packed_container (modules, driver, cid, data, expire, created, serialized, tags, checksum) SELECT :modules, :driver, cid, data, expire, created, serialized, tags, checksum FROM cache_container WHERE cid LIKE '%:Linux:%' AND cid LIKE '%/drupal/sites/%'",
		[':modules' => cfwExtensionFingerprint($extensionText), ':driver' => $driverDigest]
	);
	// the pack ships with a custom driver's module off and a claim turns it on, as the worker does
	if ($input['database'] !== null) {
		$driverModule = explode('\\', (string) $input['database'])[1];
		$storage = Drupal::service('config.storage');
		$extension = $storage->read('core.extension');
		if (isset($extension['module'][$driverModule])) {
			// written to storage, so no uninstall hook runs
			unset($extension['module'][$driverModule]);
			$storage->write('core.extension', $extension);
			Drupal::keyValue('system.schema')->delete($driverModule);
			Drupal::service('extension.list.module')->reset();
			$kernel->loadLegacyIncludes();
			$kernel->rebuildContainer();
		}
	}
}

// a cached block renders without loading its template, so a warm bin drops it from the bake
foreach (['render', 'dynamic_page_cache'] as $bin) {
	Drupal::cache($bin)->deleteAll();
}

foreach ($input['paths'] as $path) {
	// a stored page answers the next path with the first one's body, so its templates never load
	Drupal::cache('page')->deleteAll();
	$response = $kernel->handle(Request::create($path, 'GET'), HttpKernelInterface::MAIN_REQUEST, false);
	if ($response->getStatusCode() !== 200) {
		fwrite(STDERR, "rendering {$path} answered " . $response->getStatusCode() . ' ' . (string) $response->headers->get('Location') . "\n" . substr(strip_tags((string) $response->getContent()), 0, 300) . "\n");
		exit(1);
	}
}

$twig = Drupal::service('twig');
$registry = Drupal::service('theme.registry')->get();
$forced = [];
foreach ($input['hooks'] as $hook) {
	if (!isset($registry[$hook]['template'])) {
		fwrite(STDERR, "hook {$hook} is not in the theme registry\n");
		exit(1);
	}
	$info = $registry[$hook];
	$dir = isset($info['path']) ? rtrim((string) $info['path'], '/') . '/' : '';
	$forced[] = $dir . $info['template'] . '.html.twig';
}
foreach ($forced as $name) {
	$twig->load($name);
}

$prefixState = Drupal::state()->get('twig_extension_hash_prefix', []);
$prefix = is_array($prefixState) ? (string) ($prefixState['twig_cache_prefix'] ?? '') : '';
if ($prefix === '') {
	fwrite(STDERR, "the twig service minted no cache prefix\n");
	exit(1);
}
$localHash = Drupal::getContainer()->getParameter('twig_extension_hash');

$modern = Environment::VERSION_ID >= 33100;
$envPrivate = fn(string $name) => (new ReflectionProperty(Environment::class, $name))->getValue($twig);
$optionsHash = function (int $minor) use ($twig, $modern, $envPrivate): string {
	$extensions = array_keys($twig->getExtensions());
	return implode(':', [
		$modern ? serialize($extensions) : json_encode($extensions),
		PHP_MAJOR_VERSION,
		$minor,
		Environment::VERSION,
		(int) $twig->isDebug(),
		(int) $twig->isStrictVariables(),
		$twig->useYield() ? '1' : '0',
		...$modern ? [$envPrivate('optimizations')] : [],
	]);
};
$localOptions = $optionsHash(PHP_MINOR_VERSION);
$targetOptions = $optionsHash($targetMinor);

$keySuffix = function (string $name) use ($twig, $modern, $envPrivate): string {
	if (!$modern) {
		return '';
	}
	$suffix = '';
	if ($twig->hasExtension(EscaperExtension::class)) {
		$strategy = $twig->getExtension(EscaperExtension::class)->getDefaultStrategy($name);
		$suffix .=
			':autoescape:' .
			match (true) {
				$strategy === false => 'false',
				is_string($strategy) => 'string:' . strlen($strategy) . ':' . $strategy,
				default => 'invalid:' . get_debug_type($strategy) . ':' . (int) (bool) $strategy,
			};
	}
	if ($twig->hasExtension(SandboxExtension::class)) {
		$suffix .= ':sandbox:' . $envPrivate('extensionSet')->getSandboxSignature();
	}
	return $suffix;
};

$templateClass = function (string $name, string $cacheKey, string $options) use ($keySuffix): string {
	$algorithm = PHP_VERSION_ID < 80100 ? 'sha256' : 'xxh128';
	return '__TwigTemplate_' . hash($algorithm, $cacheKey . $options . $keySuffix($name));
};

$storageKey = function (string $name, string $class) use ($prefix): string {
	$len = TwigPhpStorageCache::SUFFIX_SUBSTRING_LENGTH;
	if (str_starts_with($name, '{# inline_template_start #}')) {
		$name = 'inline-template';
	} else {
		$name = str_replace(':', '_', basename($name));
	}
	return $prefix . '_' . substr($name, 0, $len) . '_' . substr(Crypt::hashBase64($class), 0, $len);
};

$loaded = (new ReflectionProperty(Environment::class, 'loadedTemplates'))->getValue($twig) ?: [];
$names = [];
foreach ($loaded as $cls => $template) {
	if (!($template instanceof Template)) {
		continue;
	}
	$names[$template->getTemplateName()] = preg_replace('/___\d+$/', '', (string) $cls);
}

$files = [];
$templates = [];
$mismatched = [];
foreach ($names as $name => $localClass) {
	$cacheKey = $twig->getLoader()->getCacheKey($name);
	if ($templateClass($name, $cacheKey, $localOptions) !== $localClass) {
		$mismatched[] = $name;
		continue;
	}
	$targetClass = $templateClass($name, $cacheKey, $targetOptions);
	$body = $twig->compileSource($twig->getLoader()->getSourceContext($name));
	$body = str_replace($localClass, $targetClass, $body);
	$body = str_replace($root, $input['mountRoot'], $body);
	$key = $storageKey($name, $targetClass);
	$files[$key] = $body;
	$templates[$key] = ['name' => $name, 'cacheKey' => $cacheKey, 'class' => $targetClass];
}
if ($mismatched !== []) {
	fwrite(STDERR, 'the class-name self-check failed for ' . count($mismatched) . ' template(s), first ' . $mismatched[0] . "\n");
	exit(1);
}
if ($files === []) {
	fwrite(STDERR, "the render compiled no templates\n");
	exit(1);
}

// the renders above stored pages and fragments that the shipped database must not carry
foreach (['page', 'render', 'dynamic_page_cache'] as $bin) {
	Drupal::cache($bin)->deleteAll();
}

// the renders create two bins the reference pack never ships; the runtime creates them on first write
foreach (['cache_filter', 'cache_path'] as $table) {
	if ($db->schema()->tableExists($table)) {
		$db->schema()->dropTable($table);
	}
}

$dir = $absSite . '/files/php/twig';
if (!is_dir($dir)) {
	mkdir($dir, 0775, true);
}
foreach ($files as $key => $body) {
	file_put_contents($dir . '/' . $key, $body);
}

@mkdir($projectRoot . '/tmp', 0775, true);
$settingsOutput = $settingsBody('', true) . $cliBlock;
foreach ((array) ($input['secrets'] ?? []) as $name => $value) {
	if (is_string($value) && $value !== '' && str_contains($settingsOutput, $value)) {
		fwrite(STDERR, "the settings output holds the {$name}\n");
		exit(1);
	}
}
file_put_contents($projectRoot . '/tmp/settings.php', $settingsOutput);
file_put_contents($settingsFile, $settingsOutput);
file_put_contents(
	$projectRoot . '/tmp/twig-bake.json',
	json_encode(
		[
			'prefix' => $prefix,
			'targetPhp' => PHP_MAJOR_VERSION . '.' . $targetMinor,
			'builtByPhp' => PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION,
			'twigVersion' => Environment::VERSION,
			'extensionHash' => $localHash,
			'storageClass' => Settings::get('php_storage')['twig']['class'] ?? null,
			'templates' => $templates,
		],
		JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES,
	) . "\n",
);
`;
