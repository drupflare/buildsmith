/** The operation name a runner must list in its capabilities to compile a Symfony container. */
export const WARMUP_OPERATION = 'bake-symfony-warmup';

/** The build directory the container lands in, relative to the application root. */
export const BUILD_DIR = 'var/build/prod';

/**
 * The trusted entry script. It boots the application's own kernel for the prod environment and runs
 * cache:warmup through the console application, so the container compiles into APP_BUILD_DIR. The
 * cache pools go to tmp/, which the bake never packs. No secret is read: framework configuration
 * resolves its env placeholders when the container runs, not when it compiles.
 */
export const WARMUP_SCRIPT = String.raw`<?php
use App\Kernel;
use Symfony\Bundle\FrameworkBundle\Console\Application;
use Symfony\Component\Console\Input\ArrayInput;
use Symfony\Component\Console\Output\StreamOutput;

$root = getcwd();
$env = [
	'APP_ENV' => 'prod',
	'APP_DEBUG' => '0',
	'APP_BUILD_DIR' => $root . '/${BUILD_DIR}',
	'APP_CACHE_DIR' => $root . '/tmp/symfony-cache',
	'DEFAULT_URI' => getenv('DEFAULT_URI') ?: 'http://localhost',
];
foreach ($env as $name => $value) {
	putenv($name . '=' . $value);
	$_SERVER[$name] = $value;
	$_ENV[$name] = $value;
}
require $root . '/vendor/autoload.php';

$kernel = new Kernel('prod', false);
$application = new Application($kernel);
$application->setAutoExit(false);
$status = $application->run(
	new ArrayInput(['command' => 'cache:warmup', '--env' => 'prod', '--no-debug' => true]),
	new StreamOutput(fopen('php://stderr', 'w'))
);
exit($status);
`;
