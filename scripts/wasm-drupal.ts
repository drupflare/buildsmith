// The php-wasm side of a Drupal install for the proof scripts: the worker's interpreter over a SQLite
// file through its Durable Object bridge, the driver the install names, and the probe that reads the
// build's php version and extensions. Runs under bun only, next to a worker checkout with its .interp
// and node_modules; no php binary is involved.

import type { DatabaseSync } from 'node:sqlite';
import { overlayFiles } from '../src/bake/overlay';
import { patchDrupalCore } from '../src/cms/drupal/core-patches';
import { drupalCarryRoots, ROM_DATABASE, type DrupalDatabase } from '../src/cms/drupal/install';
import { phpOnlyTree } from '../src/composer/platform-tree';
import type { Digest } from '../src/core/hash';
import type { Host, Runner, TreeHandle, TreeManifest } from '../src/core/types';
import {
	drupalBridge,
	fiberShim,
	standIns,
	workerIni,
	workerInterpreter
} from '../src/hosts/node/worker';
import { runPhp, type PhpRun } from '../src/php/job';
import { buildPrelude, createWasmRunner, type PhpInterpreter } from '../src/php/runner';
import type { FixtureTarget } from '../src/project/fixture';
import { readBytes } from '../src/storage/cas';

const MEMORY = 1024 * 1024 * 1024;
const RUN_MS = 60 * 60_000;
const PROBE = '/.buildsmith/probe.php';
const PROBE_SOURCE = [
	'<?php',
	'$extensions = [];',
	'foreach (get_loaded_extensions() as $name) $extensions[strtolower($name)] = PHP_VERSION;',
	"echo json_encode(['phpVersion' => PHP_VERSION, 'extensions' => $extensions]);",
	''
].join('\n');

/** The driver the worker's Drupal build installs through. */
export const WORKER_DATABASE: DrupalDatabase = ROM_DATABASE;

/** The worker's interpreter, with its stand-ins and the Durable Object bridge over `db`. */
export async function wasmInterpreter(worker: string, db: DatabaseSync): Promise<PhpInterpreter> {
	const bridge = await drupalBridge(worker, db);
	const { shims, disabled } = await standIns(worker, { hostHelpers: false });
	return workerInterpreter(worker, {
		postMountShims: shims,
		shims: [await fiberShim(worker)],
		ini: await workerIni(worker, disabled),
		setup: bridge.setup
	});
}

/** The php version and loaded extensions of the interpreter, as a fixture target takes them. */
export async function probeTarget(interpreter: PhpInterpreter): Promise<FixtureTarget> {
	const session = await interpreter.boot(
		{
			tree: { digest: '' as TreeHandle['digest'] },
			mount: { directories: [], files: [], carried: [], skipped: 0 },
			read: async () => new Uint8Array(0),
			carried: [],
			removed: [],
			runFiles: [{ path: PROBE, bytes: new TextEncoder().encode(PROBE_SOURCE) }],
			memoryBytes: MEMORY
		},
		buildPrelude(PROBE)
	);
	try {
		const result = await session.run(PROBE, '', { signal: AbortSignal.timeout(120_000) });
		if (result.exit !== 0)
			throw new Error(`the php probe exited ${result.exit}: ${result.stderr}`);
		return JSON.parse(result.stdout.trim().split('\n').at(-1)!) as FixtureTarget;
	} finally {
		await session.close();
	}
}

/**
 * A runner that executes php on the interpreter, with the carry roots of a Drupal web root. Every
 * job sees the tree with {@link phpOnlyTree} applied.
 */
export function wasmRunner(
	interpreter: PhpInterpreter,
	host: Pick<Host, 'blobs' | 'trees'>
): Runner {
	const runner = createWasmRunner({
		interpreter,
		host,
		clock: Date.now,
		sliceMs: RUN_MS,
		carryRoots: drupalCarryRoots('web')
	});
	return {
		capabilities: runner.capabilities,
		async run(job, tree, signal) {
			return runner.run(job, await phpOnlyTree(await coreTree(tree, host), host), signal);
		}
	};
}

/**
 * The tree with the core patches the worker's bake applies (bakeDrupal), or the same handle when no
 * patch applies. The patches are idempotent, so a patched tree comes back unchanged.
 */
export async function coreTree(
	tree: TreeHandle,
	host: Pick<Host, 'blobs' | 'trees'>
): Promise<TreeHandle> {
	const manifest = await host.trees.get(tree.digest);
	if (manifest === null) throw new Error(`the tree ${tree.digest} is not in the store`);
	const patches = await patchDrupalCore({ tree: manifest, blobs: host.blobs });
	if (patches.files.length === 0) return tree;
	const next = await overlayFiles({ tree: manifest, blobs: host.blobs }, patches.files);
	return host.trees.put(next.tree.entries);
}

export { phpOnlyTree };

async function storedText(blobs: Host['blobs'], digest: Digest): Promise<string> {
	const bytes = await readBytes(blobs, digest);
	if (bytes === null) throw new Error(`the blob ${digest} is not in the store`);
	return new TextDecoder().decode(bytes);
}

/** The web root of a tree, the first of the usual names that holds an index.php. */
export function webrootOf(manifest: TreeManifest): string | undefined {
	return ['web', 'docroot', 'html'].find((dir) =>
		manifest.entries.some((e) => e.path === `${dir}/index.php`)
	);
}

/**
 * The tree with the install's settings served as sites/default/settings.php, as the bake does: the
 * installed-settings.php body, a hash salt and `extra` php.
 */
export async function servedTree(
	tree: TreeHandle,
	webroot: string,
	extra: string,
	host: Pick<Host, 'blobs' | 'trees'>
): Promise<TreeHandle> {
	const manifest = await host.trees.get(tree.digest);
	if (manifest === null) throw new Error(`the tree ${tree.digest} is not in the store`);
	const digest = manifest.entries.find((e) => e.path === 'installed-settings.php')?.digest;
	if (digest === undefined) throw new Error('the install wrote no installed-settings.php');
	const settings = await storedText(host.blobs, digest);
	const next = await overlayFiles({ tree: manifest, blobs: host.blobs }, [
		{
			path: `${webroot}/sites/default/settings.php`,
			bytes: new TextEncoder().encode(
				`${settings}\n$settings['hash_salt'] = 'buildsmith-proof';\n${extra}`
			)
		}
	]);
	return host.trees.put(next.tree.entries);
}

const phpString = (value: string) => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

/** The PHP that serves one GET request the way index.php does, or prints a one-time login link. */
export function pageScript(
	webroot: string,
	path: string,
	cookie: string | undefined,
	link: boolean
): string {
	return [
		'<?php',
		"$_SERVER['REQUEST_METHOD'] = 'GET';",
		`$_SERVER['REQUEST_URI'] = ${phpString(path)};`,
		"$_SERVER['SCRIPT_NAME'] = '/index.php';",
		"$_SERVER['SCRIPT_FILENAME'] = 'index.php';",
		"$_SERVER['PHP_SELF'] = '/index.php';",
		"$_SERVER['HTTP_HOST'] = '127.0.0.1';",
		"$_SERVER['SERVER_NAME'] = '127.0.0.1';",
		"$_SERVER['SERVER_PORT'] = '80';",
		"$_SERVER['REMOTE_ADDR'] = '127.0.0.1';",
		...(cookie !== undefined ? [`$_SERVER['HTTP_COOKIE'] = ${phpString(cookie)};`] : []),
		`chdir(${phpString(webroot)});`,
		"$autoloader = require_once 'autoload.php';",
		'$request = \\Symfony\\Component\\HttpFoundation\\Request::createFromGlobals();',
		"$kernel = \\Drupal\\Core\\DrupalKernel::createFromRequest($request, $autoloader, 'prod');",
		'$response = $kernel->handle($request);',
		...(link
			? [
					'$account = \\Drupal\\user\\Entity\\User::load(1);',
					"$link = \\Drupal::service(\\Drupal\\user\\OneTimeAuthentication::class)->generateOneTimeLoginUrl($account, ['absolute' => TRUE])->toString();",
					'echo "\\nBUILDSMITH_LINK " . $link . "\\n";'
				]
			: [
					'$content = $response->getContent();',
					'$page = [',
					"  'status' => $response->getStatusCode(),",
					"  'location' => $response->headers->get('Location'),",
					"  'cookies' => array_map(fn($c) => $c->getName() . '=' . $c->getValue(), $response->headers->getCookies()),",
					"  'bytes' => strlen($content),",
					"  'title' => preg_match('~<title>([^<]*)</title>~', $content, $m) ? trim($m[1]) : null,",
					"  'fatal' => (bool) preg_match('/Fatal error|Uncaught/', $content),",
					"  'body' => $response->getStatusCode() === 200 ? null : substr($content, 0, 1500),",
					'];',
					'echo "\\nBUILDSMITH_PAGE " . json_encode($page) . "\\n";'
				]),
		'$kernel->terminate($request, $response);',
		''
	].join('\n');
}

/** Runs one page script on the installed tree and returns the result line it printed. */
export async function visit(
	env: PhpRun,
	tree: TreeHandle,
	script: string
): Promise<Record<string, unknown>> {
	const { result } = await runPhp(env, {
		operation: 'serve-page',
		script,
		tree,
		outputs: [],
		label: 'the page request',
		remedy: 'read the stderr tail'
	});
	const line = (result.stdout ?? '')
		.split('\n')
		.find((l) => l.startsWith('BUILDSMITH_PAGE ') || l.startsWith('BUILDSMITH_LINK '));
	if (line === undefined) throw new Error('the page request printed no result');
	if (line.startsWith('BUILDSMITH_LINK ')) return { link: line.slice('BUILDSMITH_LINK '.length) };
	return JSON.parse(line.slice('BUILDSMITH_PAGE '.length)) as Record<string, unknown>;
}
