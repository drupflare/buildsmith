/**
 * The trusted install script. It runs anachron's rewriter over the phpBB tree and copies the changed
 * files back in place, then runs phpBB's own CLI installer with the configuration the caller wrote.
 * The rewriter's polyfills load first, as the auto-prepend file does in the worker.
 */
export const PHPBB_INSTALL_SCRIPT = String.raw`<?php
$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
if (!is_array($input) || !isset($input['secrets']['config'], $input['rewriter'])) {
	fwrite(STDERR, "the job input is not a phpBB install request\n");
	exit(2);
}
$root = getcwd();
$anachron = $root . '/' . $input['rewriter'];
$stage = 'the anachron polyfills';
require_once $anachron . '/src/Php/polyfills.php';

function bs_fail(string $message): void {
	echo $message . "\n";
	fwrite(STDERR, $message . "\n");
	@mkdir(getcwd() . '/tmp', 0777, true);
	@file_put_contents(getcwd() . '/tmp/buildsmith-fail.txt', $message . "\n");
	exit(1);
}

$stage = 'rewriting the tree';
$copy = $root . '/tmp/buildsmith-phpbb-rewrite';
$argv = ['rewrite-syntax.php', $root, $copy, '--php-only'];
ob_start();
include $anachron . '/bin/rewrite-syntax.php';
$rewritten = json_decode((string) ob_get_clean(), true);
if (!is_array($rewritten)) bs_fail('the rewriter did not run on the phpBB tree');

$stage = 'copying the rewritten files back';
$copied = 0;
$walk = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($copy, FilesystemIterator::SKIP_DOTS));
foreach ($walk as $file) {
	$from = $file->getPathname();
	$rel = substr($from, strlen($copy) + 1);
	if (strpos($rel, $input['rewriter'] . '/') === 0) continue;
	$to = $root . '/' . $rel;
	if (is_file($to) && md5_file($to) === md5_file($from)) continue;
	@mkdir(dirname($to), 0777, true);
	if (!copy($from, $to)) bs_fail('could not copy the rewritten ' . $rel);
	$copied++;
}

$constants = (string) file_get_contents($root . '/includes/constants.php');
preg_match("/PHPBB_VERSION', '([^']+)'/", $constants, $version);
$report = [
	'phpbb' => $version[1] ?? 'unknown',
	'phpVersion' => PHP_VERSION,
	'anachron' => ['copied' => $copied, 'refused' => $rewritten['refused'] ?? []],
];
file_put_contents($root . '/tmp/buildsmith-result.json', json_encode($report, JSON_UNESCAPED_SLASHES));

$cfg = $root . '/tmp/buildsmith-phpbb.yml';
// runs on exit() and on a fatal error too, so neither file outlives the job
register_shutdown_function(static function () use ($cfg, $root): void {
	@unlink($cfg);
	@unlink($root . '/config.php');
});
$stage = 'the phpBB installer';
$previousUmask = umask(0077);
file_put_contents($cfg, $input['secrets']['config']);
umask($previousUmask);
$_SERVER['argv'] = ['phpbbcli.php', 'install', $cfg];
$argv = $_SERVER['argv'];
include $root . '/install/phpbbcli.php';
if (!is_file($root . '/config.php')) bs_fail('the phpBB installer wrote no config.php');
`;
