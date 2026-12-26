import { tarStream, type TarWriteEntry } from '@drupflare/untarl';
import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { gzip } from '../../src/archive/gzip';
import {
	installWordPress,
	prepareWordPress,
	WORDPRESS_CORE,
	wordpressArchiveUrl,
	wordpressMetadataUrl,
	type WordPressSource
} from '../../src/cms/wordpress';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import type { Digest } from '../../src/core/hash';
import { digestOf } from '../../src/core/hash';
import type { ExecutionJob, ExecutionResult, Runner, TreeHandle } from '../../src/core/types';
import { createMemoryBlobStore, putBytes, readBytes } from '../../src/storage/cas';
import { createMemoryTreeStore } from '../../src/storage/manifest';

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array | null) => new TextDecoder().decode(bytes ?? new Uint8Array());

const zipOf = (files: Record<string, string>) =>
	zipSync(Object.fromEntries(Object.entries(files).map(([p, t]) => [p, enc(t)])));

const CORE_VERSION = '6.9';
const ORIGIN = 'https://example.test';

/** A plugin main file with the given header lines (each ends in a newline). */
const header = (name: string, extra = '') =>
	`<?php\n/**\n * Plugin Name: ${name}\n * Version: 1.0.0\n${extra} */\n`;

/** A core source tarball, gzipped, with its one top folder as GitHub writes it. */
async function coreTarball(version: string): Promise<Uint8Array> {
	const files: Record<string, string> = {
		'WordPress-x/wp-load.php': '<?php // load',
		'WordPress-x/wp-settings.php': '<?php // settings',
		'WordPress-x/wp-includes/version.php': `<?php\n$wp_version = '${version}';\n`,
		'WordPress-x/wp-content/index.php': '<?php // silence',
		'WordPress-x/wp-content/themes/twentytwentyfive/style.css': '/*\nTheme Name: Twenty\n*/',
		'WordPress-x/wp-content/themes/twentytwentyfive/index.php': '<?php // theme'
	};
	const entries: TarWriteEntry[] = Object.entries(files).map(([path, text]) => {
		const body = enc(text);
		return { path, mode: 0o644, size: body.byteLength, body };
	});
	return new Uint8Array(await new Response(gzip(tarStream(entries))).arrayBuffer());
}
const CORE = await coreTarball(CORE_VERSION);
const CORE_TARBALL = 'https://codeload.github.com/WordPress/WordPress/tar.gz/core-test';
const CORE_PIN = {
	version: CORE_VERSION,
	tarball: CORE_TARBALL,
	digest: digestOf('sha256', CORE)
} as const;

const SQLITE = zipOf({
	'sqlite-database-integration/load.php': header('SQLite Integration'),
	'sqlite-database-integration/db.copy': "<?php // drop-in\nrequire_once 'x';\n",
	'sqlite-database-integration/wp-includes/sqlite/db.php': '<?php // impl'
});
const SQLITE_URL = wordpressArchiveUrl('plugin', 'sqlite-database-integration', '3.2.1');
const SQLITE_SOURCE: WordPressSource = {
	from: 'wporg',
	type: 'plugin',
	slug: 'sqlite-database-integration',
	version: '3.2.1'
};

const ALPHA = zipOf({
	'alpha/alpha.php': header(
		'Alpha',
		' * Requires PHP: 7.4\n * Requires at least: 6.0\n * Requires Plugins: beta\n'
	),
	'alpha/includes/run.php': '<?php // run'
});
const ALPHA_URL = wordpressArchiveUrl('plugin', 'alpha', '1.0.0');
const BETA = zipOf({ 'beta/beta.php': header('Beta') });
const BETA_URL = wordpressArchiveUrl('plugin', 'beta', '1.0.0');
const NEW = zipOf({
	'newer/newer.php': header('Newer', ' * Requires PHP: 8.9\n * Requires at least: 7.0\n')
});
const NEW_URL = wordpressArchiveUrl('plugin', 'newer', '1.0.0');

/** A fake network that serves bodies by URL and answers 404 for the rest. */
function fakeWeb(served: Record<string, Uint8Array | string>) {
	const hits: string[] = [];
	const fetch = async (input: string | URL | Request) => {
		const url = String(input);
		hits.push(url);
		const body = served[url];
		if (body === undefined) return new Response('missing', { status: 404 });
		return new Response(body as BodyInit, { status: 200 });
	};
	return { fetch: fetch as unknown as typeof fetch, hits };
}

function hostOver(served: Record<string, Uint8Array | string>) {
	const web = fakeWeb({ [CORE_TARBALL]: CORE, [SQLITE_URL]: SQLITE, ...served });
	const blobs = createMemoryBlobStore();
	return {
		host: {
			fetch: web.fetch,
			blobs,
			credentials: { lease: async () => null }
		} as never as Parameters<typeof prepareWordPress>[0]['host'],
		blobs,
		hits: web.hits
	};
}

const bytesOf = (
	prepared: { entries: { path: string; digest?: Digest }[] },
	blobs: ReturnType<typeof createMemoryBlobStore>,
	path: string
) => readBytes(blobs, prepared.entries.find((e) => e.path === path)!.digest!);

describe('wordpress urls', () => {
	it('builds pinned WordPress extension archive URLs', () => {
		expect(wordpressArchiveUrl('plugin', 'akismet', '5.3.1')).toBe(
			'https://downloads.wordpress.org/plugin/akismet.5.3.1.zip'
		);
		expect(wordpressArchiveUrl('theme', 'twentytwentyfour', '1.2')).toBe(
			'https://downloads.wordpress.org/theme/twentytwentyfour.1.2.zip'
		);
		expect(() => wordpressArchiveUrl('plugin', '../x', '1')).toThrow(TypeError);
	});

	it('pins the core release the worker pins', () => {
		expect(WORDPRESS_CORE.version).toBe('7.1.4');
		expect(WORDPRESS_CORE.tarball).toContain('db96f5eaa77a8d3e8eec8923a518fa2326f0d46a');
		expect(WORDPRESS_CORE.digest).toBe(
			'sha256:050814351b0dd7c57a6753e1f02d56774349cfcaa55dc5164583f67b316d705c'
		);
	});

	it('builds the metadata URLs', () => {
		expect(wordpressMetadataUrl('plugin', 'alpha')).toBe(
			'https://api.wordpress.org/plugins/info/1.0/alpha.json'
		);
		expect(wordpressMetadataUrl('theme', 'alpha')).toBe(
			'https://api.wordpress.org/themes/info/1.2/?action=theme_information&request%5Bslug%5D=alpha'
		);
	});
});

describe('prepareWordPress', () => {
	it('lays out core, packages and the drop-in, and writes a salted config', async () => {
		const { host, blobs } = hostOver({
			[wordpressMetadataUrl('plugin', 'alpha')]: JSON.stringify({ version: '1.0.0' }),
			[ALPHA_URL]: ALPHA,
			[BETA_URL]: BETA
		});
		const prepared = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			sqlite: SQLITE_SOURCE,
			packages: [{ from: 'wporg', type: 'plugin', slug: 'alpha' }],
			catalog: { beta: { from: 'url', type: 'plugin', slug: 'beta', url: BETA_URL } },
			php: '8.5',
			host
		});
		const paths = prepared.entries.map((e) => e.path);
		expect(paths).toContain('wp-load.php');
		expect(paths).toContain('wp-content/themes/twentytwentyfive/style.css');
		expect(paths).toContain('wp-content/plugins/alpha/alpha.php');
		expect(paths).toContain('wp-content/plugins/alpha/includes/run.php');
		expect(paths).toContain('wp-content/plugins/beta/beta.php');
		expect(paths).toContain('wp-content/plugins/sqlite-database-integration/db.copy');
		expect(paths).toContain('wp-content/db.php');
		expect(paths).toContain('wp-config.php');
		expect(prepared.activate).toEqual(['beta/beta.php', 'alpha/alpha.php']);
		expect(prepared.warnings).toEqual([]);
	});

	it('copies the drop-in from its db.copy file unchanged', async () => {
		const { host, blobs } = hostOver({});
		const prepared = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			sqlite: SQLITE_SOURCE,
			php: '8.5',
			host
		});
		expect(dec(await bytesOf(prepared, blobs, 'wp-content/db.php'))).toBe(
			"<?php // drop-in\nrequire_once 'x';\n"
		);
		expect(prepared.activate).toEqual([]);
	});

	it('writes eight distinct 64-character salts and draws them fresh each time', async () => {
		const salts = async () => {
			const { host, blobs } = hostOver({});
			const prepared = await prepareWordPress({
				origin: ORIGIN,
				core: CORE_PIN,
				sqlite: SQLITE_SOURCE,
				php: '8.5',
				host
			});
			const config = dec(await bytesOf(prepared, blobs, 'wp-config.php'));
			expect(config).toContain(`define( 'WP_HOME', '${ORIGIN}' );`);
			expect(config).toContain("$table_prefix = 'wp_';");
			return [...config.matchAll(/define\( '[A-Z_]+', '([^']*)' \);/g)]
				.map((m) => m[1]!)
				.filter((v) => v.length === 64);
		};
		const first = await salts();
		const second = await salts();
		expect(first).toHaveLength(8);
		expect(new Set(first).size).toBe(8);
		expect(first.some((v, i) => v === second[i])).toBe(false);
	});

	it('refuses a dependency that no source supplies', async () => {
		const { host } = hostOver({ [ALPHA_URL]: ALPHA });
		const error = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			sqlite: SQLITE_SOURCE,
			packages: [{ from: 'url', type: 'plugin', slug: 'alpha', url: ALPHA_URL }],
			php: '8.5',
			host
		}).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'Unsatisfiable')).toBe(true);
		expect((error as Error).message).toContain('beta');
	});

	it('records a PHP or core requirement the target misses as a warning', async () => {
		const { host } = hostOver({ [NEW_URL]: NEW });
		const prepared = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			sqlite: SQLITE_SOURCE,
			packages: [{ from: 'url', type: 'plugin', slug: 'newer', url: NEW_URL }],
			php: '8.5',
			host
		});
		expect(prepared.activate).toEqual(['newer/newer.php']);
		expect(prepared.warnings.map((w) => w.package)).toEqual(['newer', 'newer']);
		expect(prepared.warnings[0]!.reason).toContain('PHP 8.9');
		expect(prepared.warnings[1]!.reason).toContain('7.0');
	});

	it('refuses a core tarball that does not match its pinned digest', async () => {
		const { host } = hostOver({});
		const error = await prepareWordPress({
			origin: ORIGIN,
			core: { ...CORE_PIN, digest: digestOf('sha256', enc('other')) },
			sqlite: SQLITE_SOURCE,
			php: '8.5',
			host
		}).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'IntegrityMismatch')).toBe(true);
	});

	it('refuses a core tarball that holds another version than the pin names', async () => {
		const other = await coreTarball('6.8');
		const { host } = hostOver({ [CORE_TARBALL]: other });
		const error = await prepareWordPress({
			origin: ORIGIN,
			core: { ...CORE_PIN, digest: digestOf('sha256', other) },
			sqlite: SQLITE_SOURCE,
			php: '8.5',
			host
		}).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'IntegrityMismatch')).toBe(true);
		expect((error as Error).message).toContain('6.8');
	});

	it('refuses a pinned archive whose digest does not match', async () => {
		const { host } = hostOver({ [ALPHA_URL]: ALPHA });
		const error = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			sqlite: SQLITE_SOURCE,
			packages: [
				{
					from: 'url',
					type: 'plugin',
					slug: 'alpha',
					url: ALPHA_URL,
					digest: digestOf('sha256', enc('not the archive'))
				}
			],
			catalog: { beta: { from: 'url', type: 'plugin', slug: 'beta', url: BETA_URL } },
			php: '8.5',
			host
		}).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'IntegrityMismatch')).toBe(true);
	});

	it('takes a local directory as a package without a fetch', async () => {
		const { host, hits } = hostOver({});
		const before = hits.length;
		const prepared = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			sqlite: SQLITE_SOURCE,
			packages: [
				{
					from: 'local',
					type: 'plugin',
					slug: 'gamma',
					files: [{ path: 'gamma.php', bytes: enc(header('Gamma')), mode: '100644' }]
				}
			],
			php: '8.5',
			host
		});
		expect(prepared.entries.map((e) => e.path)).toContain('wp-content/plugins/gamma/gamma.php');
		expect(prepared.activate).toEqual(['gamma/gamma.php']);
		expect(hits.slice(before).some((url) => url.includes('gamma'))).toBe(false);
	});
});

describe('installWordPress', () => {
	const DB = 'wp-content/database/.ht.abc/.ht.sqlite';

	/**
	 * A runner that writes the report and database each script would. With `cut`, the first call
	 * of the first job stops early and hands back a cursor.
	 */
	function fakeRunner(
		blobs: ReturnType<typeof createMemoryBlobStore>,
		options: { cut?: boolean; exitCode?: number } = {}
	) {
		const jobs: { job: ExecutionJob; tree: TreeHandle; resume?: string; script: string }[] = [];
		const runner: Runner = {
			capabilities: [{ language: 'php', operations: ['*'] }],
			async run(job, tree): Promise<ExecutionResult> {
				jobs.push({
					job,
					tree,
					resume: job.resume,
					script: dec(await readBytes(blobs, job.scriptDigest))
				});
				if (options.cut && jobs.length === 1) {
					return {
						exitCode: 0,
						done: false,
						cursor: '{"v":1}',
						outputs: {},
						wallMs: 1,
						limits: { memoryBytes: 1 }
					};
				}
				const installing = job.operation === 'install-wordpress';
				const report = installing
					? { userId: 1 }
					: { activated: ['beta/beta.php'], phpVersion: '8.5.12', blogInstalled: true };
				return {
					exitCode: options.exitCode ?? 0,
					done: true,
					outputs: {
						[installing
							? 'tmp/buildsmith-install.json'
							: 'tmp/buildsmith-activate.json']: await putBytes(
							blobs,
							enc(JSON.stringify(report))
						),
						[DB]: await putBytes(blobs, enc(`database after ${job.operation}`))
					},
					wallMs: 1,
					limits: { memoryBytes: 1 },
					stderr: options.exitCode ? 'activation failed' : ''
				};
			}
		};
		return { runner, jobs };
	}

	async function setup(options: { cut?: boolean; exitCode?: number } = {}) {
		const blobs = createMemoryBlobStore();
		const trees = createMemoryTreeStore();
		const prepared = await trees.put([
			{
				path: 'wp-load.php',
				mode: '100644',
				size: 3,
				digest: await putBytes(blobs, enc('<?p'))
			}
		]);
		const tree: TreeHandle = { digest: prepared.digest };
		const { runner, jobs } = fakeRunner(blobs, options);
		const run = () =>
			installWordPress({
				tree,
				activate: ['beta/beta.php', 'alpha/alpha.php'],
				site: { name: 'Example', origin: ORIGIN, adminName: 'owner' },
				host: { blobs, trees },
				runner,
				meter: new BudgetMeter(defaultBudget('economy'))
			});
		return { run, jobs, trees };
	}

	it('installs with a generated password, then activates in order on the installed tree', async () => {
		const { run, jobs, trees } = await setup();
		const outcome = await run();
		expect(jobs.map((j) => j.job.operation)).toEqual([
			'install-wordpress',
			'activate-wordpress'
		]);
		const install = jobs[0]!.job;
		expect(install.secrets).toEqual(['adminPassword']);
		const installInput = install.input as {
			adminName: string;
			secrets: { adminPassword: string };
		};
		expect(installInput.adminName).toBe('owner');
		expect(installInput.secrets.adminPassword.length).toBeGreaterThanOrEqual(24);
		const activate = jobs[1]!.job;
		expect(activate.secrets).toBeUndefined();
		const script = jobs[1]!.script;
		expect(script.indexOf("$_GET['activate-multi']")).toBeGreaterThan(-1);
		expect(script.indexOf("$_GET['activate-multi']")).toBeLessThan(
			script.indexOf('activate_plugin(')
		);
		expect((activate.input as { activate: string[] }).activate).toEqual([
			'beta/beta.php',
			'alpha/alpha.php'
		]);
		expect(outcome.calls).toBe(2);
		expect(outcome.report).toEqual({
			userId: 1,
			activated: ['beta/beta.php'],
			phpVersion: '8.5.12',
			blogInstalled: true
		});
		const installed = await trees.get(jobs[1]!.tree.digest);
		expect(installed?.entries.map((e) => e.path)).toContain(DB);
		expect(outcome.tree.digest).not.toBe(jobs[1]!.tree.digest);
	});

	it('resumes a cut job with the cursor the runner returned', async () => {
		const { run, jobs } = await setup({ cut: true });
		const outcome = await run();
		expect(outcome.calls).toBe(3);
		expect(jobs[1]!.resume).toBe('{"v":1}');
	});

	it('refuses a non-zero exit as an execution failure', async () => {
		const { run } = await setup({ exitCode: 3 });
		const error = await run().catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'ExecutionRequired')).toBe(true);
	});
});
