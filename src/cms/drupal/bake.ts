import type { BakedFile } from '../../bake/types';
import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { Host, Runner, TreeHandle } from '../../core/types';
import { overlayOutputs, randomSecret, runPhp, storedTree } from '../../php/job';
import { readBytes } from '../../storage/cas';
import { SITE_POST_INSTALL, TWIG_BAKE_OPERATION, TWIG_BAKE_SCRIPT } from './bake-scripts';
import { type DrupalDatabase, type ProvisionSecrets, provisionDrupal } from './install';
import { WEB_DIRS } from './steps';

/** The modules the shipping database enables beyond the `standard` profile. */
export const SHIPPING_MODULES = ['update', 'media', 'drupflare'] as const;

/** The shipping modules that remain after `skip` is taken out of them. */
export function shippingModulesFor(skip: readonly string[] = []): string[] {
	return SHIPPING_MODULES.filter((name) => !skip.includes(name));
}

/** Recipes the shipping database applies, tree-relative. `page` comes from the first. */
export const SHIPPING_RECIPES = ['core/recipes/page_content_type'] as const;

/** Paths the Twig bake renders, so their templates are compiled. */
export const RENDER_PATHS = ['/', '/user/login', '/filter/tips'] as const;

/** Theme hooks compiled whether or not a rendered path loads them. */
export const EXTRA_HOOKS = ['menu_local_task', 'menu_local_tasks'] as const;

const SUFFIX_LENGTH = 25;
const PHP_MAJOR = 8;
const INSTALLER = 'core/includes/install.core.inc';
const ENCODER = new TextEncoder();
const TWIG_DIR = 'sites/default/files/php/twig/';

/** Options for {@link bakeDrupalSite}. Unlike a `BakeInput`, it runs PHP, so it needs a runner. */
export interface BakeDrupalSiteOptions {
	/** A Drupal tree with core, its autoloader and its modules. */
	tree: TreeHandle;
	runner: Runner;
	host: Pick<Host, 'blobs' | 'trees'>;
	meter: BudgetMeter;
	/** PHP minor the runtime runs, such as 5 for 8.5. The Twig class names are computed for it. */
	targetPhpMinor: number;
	/** Where the runtime mounts the tree. Replaces the build root inside compiled Twig. */
	mountRoot?: string;
	/** Installed site name. Default `CFW Bench`. */
	siteName?: string;
	/** The install profile, such as `thunder`. The profile must be in the tree. Default `standard`. */
	profile?: string;
	/** Modules enabled after the shipping list. Each must be in the tree; {@link missingModules} names any that are not. */
	modules?: readonly string[];
	/** Shipping modules the install leaves out, such as `media` for the minimal profile. */
	skipModules?: readonly string[];
	/**
	 * A database driver other than core's sqlite, such as the worker's durable-object driver. The
	 * Twig bake keeps the settings the install wrote instead of its own sqlite block.
	 */
	database?: DrupalDatabase;
	/** Reads the database bytes when `database` writes no file into the tree. */
	readDatabase?: () => Promise<Uint8Array>;
	/**
	 * The driver digest the packed container is keyed to. Given, the bake records the container the
	 * boot rebuilt in `cfw_packed_container`, keyed by the site's module set. With `database`, the
	 * driver's module is then turned off in the shipped site, so the recorded set is the claimed one.
	 * Omit it to record none.
	 */
	driverDigest?: string;
	/**
	 * PHP the site's `settings.php` loads anachron with, for a tree that mounts it. The mount itself
	 * must already be in `tree`. Omit it for a site that does not load anachron.
	 */
	anachronPhp?: string;
	renderPaths?: readonly string[];
	limits?: { memoryBytes?: number; cpuMs?: number; deadlineMs?: number };
	maxCalls?: number;
	signal?: AbortSignal;
	onProgress?: (done: number, total: number) => unknown;
	/** Receives the wall time in milliseconds of `install` (provision and post-install) and `twig`. */
	onStage?: (stage: string, ms: number) => unknown;
}

/** Throws when an output holds a generated secret. The error names the kind, never the value. */
function refuseSecrets(secrets: [string, string][], outputs: [string, Uint8Array][]): void {
	for (const [where, bytes] of outputs) {
		for (const [kind, value] of secrets) {
			const needle = ENCODER.encode(value);
			if (needle.length > 0 && containsBytes(bytes, needle)) {
				throw new BuildsmithError('PolicyDenied', `${where} holds the ${kind}`, {
					stage: 'execute',
					remedy: 'the install must not write a generated secret into a baked output'
				});
			}
		}
	}
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
	for (let at = 0; at + needle.length <= haystack.length; at++) {
		let match = true;
		for (let j = 0; j < needle.length && match; j++) match = haystack[at + j] === needle[j];
		if (match) return true;
	}
	return false;
}

const refuse = (field: string) =>
	new BuildsmithError('PolicyDenied', `the bake option ${field} is not valid`, {
		stage: 'plan',
		remedy: `correct ${field}`
	});

/** Mirrors `Crypt::hashBase64()`: SHA-256, URL-safe base64 without padding. */
async function hashBase64(text: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', ENCODER.encode(text)));
	let binary = '';
	for (const byte of digest) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The file name Drupal's `TwigPhpStorageCache` gives a compiled template: the prefix, the template
 * base name and the class-name hash, each cut to 25 characters. Mirrors `storageKey` in the twig
 * script, and the worker's `twig-bake.spec.ts` checks the same formula.
 */
export async function twigStorageKey(
	prefix: string,
	name: string,
	className: string
): Promise<string> {
	const base = name.split('/').pop() ?? name;
	const label = base.replace(/:/g, '_').slice(0, SUFFIX_LENGTH);
	const hash = (await hashBase64(className)).slice(0, SUFFIX_LENGTH);
	return `${prefix}_${label}_${hash}`;
}

/** One template record in `twig-bake.json`. */
export interface TwigTemplateRecord {
	name: string;
	cacheKey: string;
	class: string;
}

/** The record the twig script writes beside the compiled files. */
export interface TwigManifest {
	prefix: string;
	targetPhp: string;
	builtByPhp: string;
	twigVersion: string;
	extensionHash: string;
	storageClass: string | null;
	templates: Record<string, TwigTemplateRecord>;
}

/**
 * Checks a twig manifest against the compiled files it describes. Each key must be the formula's
 * name for its template and class, each file must declare its class, and `targetPhp` must name the
 * minor the bake was asked for. Throws `IntegrityMismatch` on the first disagreement.
 */
export async function checkTwigBake(
	manifest: TwigManifest,
	files: readonly BakedFile[],
	targetPhp: string
): Promise<void> {
	const byPath = new Map(files.map((file) => [file.path, new TextDecoder().decode(file.bytes)]));
	const fail = (why: string) =>
		new BuildsmithError(
			'IntegrityMismatch',
			`the twig bake disagrees with its record: ${why}`,
			{
				stage: 'execute'
			}
		);
	if (manifest.targetPhp !== targetPhp) throw fail(`targetPhp is ${manifest.targetPhp}`);
	const keys = Object.keys(manifest.templates);
	if (keys.length !== files.length)
		throw fail(`${keys.length} records for ${files.length} files`);
	for (const key of keys) {
		const record = manifest.templates[key];
		if (record === undefined) throw fail(`no record for ${key}`);
		const want = await twigStorageKey(manifest.prefix, record.name, record.class);
		if (key !== want) throw fail(`key ${key} is not the formula's ${want}`);
		const body = byPath.get(`${TWIG_DIR}${key}`);
		if (body === undefined) throw fail(`no file for ${key}`);
		if (!body.includes(`class ${record.class} `))
			throw fail(`${key} does not declare ${record.class}`);
	}
}

/**
 * The shipping recipes a profile installs, tree-relative to the web root. Only `standard` takes them:
 * a distribution already creates the content types the recipe would add, and the recipe then fails
 * on the configuration it finds.
 */
export function recipesFor(profile: string, webroot: string): string[] {
	if (profile !== 'standard') return [];
	return SHIPPING_RECIPES.map((recipe) => (webroot === '.' ? recipe : `${webroot}/${recipe}`));
}

/**
 * The names in `names` that no `.info.yml` under a `modules/` directory of `paths` declares. A module
 * is found at `modules/<any depth>/<name>/<name>.info.yml`, as Drupal lays them out.
 */
export function missingModules(paths: readonly string[], names: readonly string[]): string[] {
	const present = new Set(
		paths.flatMap((path) => {
			const found = /(?:^|\/)modules\/(?:.+\/)?([a-z0-9_]+)\/\1\.info\.yml$/.exec(path);
			return found ? [found[1]!] : [];
		})
	);
	return names.filter((name) => !present.has(name));
}

/** The web root `provisionDrupal` finds: the tree root, or the first web directory holding core. */
async function detectWebroot(host: Pick<Host, 'trees'>, tree: TreeHandle): Promise<string> {
	const paths = new Set((await storedTree(host, tree)).entries.map((entry) => entry.path));
	if (paths.has(INSTALLER)) return '.';
	return WEB_DIRS.find((dir) => paths.has(`${dir}/${INSTALLER}`)) ?? '.';
}

/** The bytes a job wrote at `path`, or null when it wrote none. */
async function readOutput(
	host: Pick<Host, 'blobs'>,
	outputs: Record<string, Digest>,
	path: string
): Promise<Uint8Array | null> {
	const digest = outputs[path];
	return digest === undefined ? null : readBytes(host.blobs, digest);
}

function underWebroot(path: string, webroot: string): string {
	return webroot === '.' ? path : path.slice(`${webroot}/`.length);
}

/**
 * Builds the shipping Drupal site database and its compiled Twig from a Drupal tree. It provisions
 * a standard install with the shipping modules and recipe, runs the post-install steps, then
 * compiles the Twig templates against the database that install left. Returns `site.sqlite`,
 * `sites/default/files/php/twig/<key>` files and `twig-bake.json`, all tree-relative to the web
 * root. The container cache row is not here: it needs a workerd boot.
 */
export async function bakeDrupalSite(options: BakeDrupalSiteOptions): Promise<BakedFile[]> {
	const { tree, host, runner, meter, targetPhpMinor } = options;
	if (!Number.isInteger(targetPhpMinor) || targetPhpMinor < 0 || targetPhpMinor > 99) {
		throw refuse('targetPhpMinor');
	}
	const mountRoot = options.mountRoot ?? '/drupal';
	if (!mountRoot.startsWith('/')) throw refuse('mountRoot');
	const renderPaths = [...(options.renderPaths ?? RENDER_PATHS)];
	const limits = options.limits;
	const runOptions = {
		runner,
		host,
		meter,
		limits,
		maxCalls: options.maxCalls,
		signal: options.signal
	};

	const secrets: ProvisionSecrets = {
		adminPassword: randomSecret(24),
		hashSalt: randomSecret(55),
		cronKey: randomSecret(32)
	};
	const scanned: [string, string][] = [
		['admin password', secrets.adminPassword],
		['hash salt', secrets.hashSalt],
		['cron key', secrets.cronKey],
		['database password', options.database?.form.password ?? '']
	];
	const liveSecrets: Record<string, string> = {
		adminPassword: secrets.adminPassword,
		hashSalt: secrets.hashSalt,
		cronKey: secrets.cronKey
	};
	const databasePassword = options.database?.form.password ?? '';
	if (databasePassword !== '') liveSecrets.databasePassword = databasePassword;
	const webroot = await detectWebroot(host, tree);
	const missing = missingModules(
		(await storedTree(host, tree)).entries.map((entry) => entry.path),
		options.modules ?? []
	);
	if (missing.length > 0)
		throw new BuildsmithError(
			'Unsatisfiable',
			`the tree holds no module ${missing.join(', ')}`,
			{
				stage: 'plan',
				remedy: 'add the module to the tree, or leave it out of --module'
			}
		);
	const installStarted = performance.now();
	const install = await provisionDrupal({
		tree,
		host,
		runner,
		meter,
		profile: options.profile ?? 'standard',
		site: { name: options.siteName ?? 'CFW Bench', mail: 'drupal@example.com' },
		modules: [
			...new Set([...shippingModulesFor(options.skipModules), ...(options.modules ?? [])])
		],
		recipes: recipesFor(options.profile ?? 'standard', webroot),
		postInstall: SITE_POST_INSTALL,
		secrets,
		database: options.database,
		anachronPhp: options.anachronPhp,
		limits,
		maxCalls: options.maxCalls,
		signal: options.signal,
		onProgress: options.onProgress
	});
	options.onStage?.('install', performance.now() - installStarted);
	const { databasePath } = install;
	const prefix = webroot === '.' ? '' : `${webroot}/`;
	const source = await storedTree(host, tree);
	// a tree built before keeps its compiled templates, which would count as this run's
	const installed = await overlayOutputs(
		host,
		{
			...source,
			entries: source.entries.filter((e) => !e.path.startsWith(`${prefix}${TWIG_DIR}`))
		},
		install.result.outputs
	);

	const twigStarted = performance.now();
	const twig = await runPhp(runOptions, {
		operation: TWIG_BAKE_OPERATION,
		script: TWIG_BAKE_SCRIPT,
		tree: { digest: installed.digest },
		input: {
			webroot,
			siteDir: install.siteDir,
			targetMinor: targetPhpMinor,
			paths: renderPaths,
			hooks: [...EXTRA_HOOKS],
			mountRoot,
			database: options.database?.driver ?? null,
			driverDigest: options.driverDigest ?? null,
			anachronPhp: options.anachronPhp ?? null,
			secrets: liveSecrets
		},
		secrets: Object.keys(liveSecrets),
		outputs: [`${prefix}${TWIG_DIR}`, 'tmp/twig-bake.json', 'tmp/settings.php'],
		label: 'the Drupal Twig bake',
		remedy: 'read the stderr tail and the render it names'
	});

	options.onStage?.('twig', performance.now() - twigStarted);
	const manifestBytes = await readOutput(host, twig.result.outputs, 'tmp/twig-bake.json');
	if (manifestBytes === null) {
		throw new BuildsmithError('IntegrityMismatch', 'the Twig bake wrote no manifest', {
			stage: 'execute'
		});
	}
	const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as TwigManifest;

	const databaseBytes =
		databasePath === ''
			? ((await options.readDatabase?.()) ?? null)
			: await readOutput(host, install.result.outputs, databasePath);
	if (databaseBytes === null) {
		throw new BuildsmithError('IntegrityMismatch', 'the install wrote no database', {
			stage: 'execute'
		});
	}

	const twigFiles: BakedFile[] = [];
	for (const [path, digest] of Object.entries(twig.result.outputs)) {
		if (!path.startsWith(`${prefix}${TWIG_DIR}`) || path.endsWith('/.htaccess')) continue;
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
		twigFiles.push({ path: underWebroot(path, webroot), bytes });
	}
	await checkTwigBake(manifest, twigFiles, `${PHP_MAJOR}.${targetPhpMinor}`);

	const settingsBytes = await readOutput(host, twig.result.outputs, 'tmp/settings.php');
	if (settingsBytes === null) {
		throw new BuildsmithError('IntegrityMismatch', 'the Twig bake wrote no settings', {
			stage: 'execute'
		});
	}
	refuseSecrets(scanned, [
		['the database', databaseBytes],
		['the settings', settingsBytes]
	]);

	return [
		{ path: 'site.sqlite', bytes: databaseBytes },
		{ path: 'sites/default/settings.php', bytes: settingsBytes },
		...twigFiles,
		{ path: 'twig-bake.json', bytes: manifestBytes }
	];
}
