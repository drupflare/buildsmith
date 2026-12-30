import { tokenize } from '@drupflare/anachron';
import { entryBytes, isRegularFile } from '../../bake/assets';
import { bakeDriver, driverIdentity, type DriverSources } from '../../bake/driver';
import { overlayFiles, under } from '../../bake/overlay';
import { perFilePack } from '../../bake/pack';
import { scrubSecrets } from '../../bake/scrub';
import { bakeSql, type SqlReader } from '../../bake/sql';
import type { BakeInput, BakedFile } from '../../bake/types';
import { BuildsmithError } from '../../core/errors';
import { buildManifest } from '../../storage/manifest';
import { bakeAggregates, bakeDrupalStatic } from './aggregates';
import { bakeAnachronAsset } from './anachron-asset';
import { drupalFullSet, drupalTraceSet } from './pack-rules';
import { drupalSqlRules } from './sql-rules';

const DRIVER_MODULE = 'modules/custom/drupflare';
const AUTOLOAD_FILES = 'vendor/composer/autoload_files.php';
const COMPILED_TWIG = /(?:^|\/)sites\/[^/]+\/files\/php\/twig\//;
const SETTINGS_FILE = /(?:^|\/)sites\/[^/]+\/settings\.php$/;
// the value runs to the end of its expression, so a fallback on the next line is part of it
const PASSWORD_VALUE =
	/['"]password['"]\s*(?:\]\s*)?(?:=>?|\.=|\?\?=)\s*([^,;\]]*(?:\[[^\]]*\][^,;\]]*)*)/gi;
// an empty string, null, or a bare environment lookup with no fallback but empty
const NO_PASSWORD =
	/^(?:''|""|null|(?:\(string\)\s*)?getenv\(\s*(['"])\w+\1\s*\)(?:\s*(?:\?:|\?\?)\s*(?:''|""))?|\$_(?:ENV|SERVER)\[\s*(['"])\w+\2\s*\](?:\s*\?\?\s*(?:''|""))?)[\s)]*$/i;

/** Whether PHP source gives a `password` key anything that could be one. Comments do not count. */
function holdsPassword(source: string): boolean {
	const code = tokenize(source)
		.filter((token) => token.t !== 'T_COMMENT' && token.t !== 'T_DOC_COMMENT')
		.map((token) => token.s)
		.join('');
	return [...code.matchAll(PASSWORD_VALUE)].some(([, value]) => !NO_PASSWORD.test(value!.trim()));
}

export interface BakeDrupalRuntimeOptions {
	/** The Drupal tree with its settings.php, without the driver modules. */
	tree: BakeInput;
	driver: DriverSources;
	/** What `bakeDrupalSite` returned: `site.sqlite`, the compiled Twig and `twig-bake.json`. */
	site: readonly BakedFile[];
	/** Opens the site database for reading; `openSqliteReader` from `hosts/node` does. */
	openDatabase: (bytes: Uint8Array) => Promise<SqlReader & { close?(): void }>;
	/** Paths a traced run opened. Without one, every file PHP can open ships. */
	trace?: readonly string[];
	/** The digest the packed containers were baked with. Default: the driver's digest. */
	containerDigest?: string;
	/** The installed `@drupflare/anachron` package. With it, the runtime carries `anachron.json`. */
	anachron?: BakeInput;
	/**
	 * The package files a bake loaded into the site, at their tree paths. They ship whether or not a
	 * trace opened them. Omit when the site does not load anachron.
	 */
	anachronMount?: readonly BakedFile[];
	/** Receives each stage's wall time in milliseconds, in the order the stages run. */
	onStage?: (stage: string, ms: number) => unknown;
}

async function timedStage<T>(
	onStage: BakeDrupalRuntimeOptions['onStage'],
	stage: string,
	work: () => Promise<T>
): Promise<T> {
	const started = performance.now();
	try {
		return await work();
	} finally {
		onStage?.(stage, performance.now() - started);
	}
}

/** The tree without compiled Twig from an earlier bake, which would otherwise ship beside this run's. */
async function withoutCompiledTwig(input: BakeInput): Promise<BakeInput> {
	const kept = input.tree.entries.filter((entry) => !COMPILED_TWIG.test(entry.path));
	if (kept.length === input.tree.entries.length) return input;
	return { tree: await buildManifest(kept), blobs: input.blobs };
}

/**
 * Builds the files a Drupal worker loads, at the paths a release payload carries them: the driver,
 * the code pack, the browser assets and aggregates, and the database chunks. The boot image is not
 * among them. Refuses a set that still carries a hash salt.
 */
export async function bakeDrupalRuntime(options: BakeDrupalRuntimeOptions): Promise<BakedFile[]> {
	const database = options.site.find((file) => file.path === 'site.sqlite');
	if (!database) {
		throw new BuildsmithError('Unsatisfiable', 'the site bake has no site.sqlite', {
			stage: 'plan',
			remedy: 'pass what bakeDrupalSite returned'
		});
	}
	const twig = options.site.filter((file) => file.path.startsWith('sites/'));
	const records = options.site.filter((file) => file.path === 'twig-bake.json');

	const driver = await timedStage(options.onStage, 'driver', () =>
		bakeDriver(options.driver, { cms: 'drupal' })
	);
	const driverJson = driver[0]!.bytes;
	const driverMap = JSON.parse(new TextDecoder().decode(driverJson)) as Record<string, string>;
	const encoder = new TextEncoder();
	const modules = Object.entries(driverMap).map(([path, text]) => ({
		path,
		bytes: encoder.encode(text)
	}));
	const browser: BakedFile[] = [];
	for (const entry of options.driver.drupflare.tree.entries) {
		if (!isRegularFile(entry) || !/\.(css|js)$/.test(entry.path)) continue;
		browser.push({
			path: `${DRIVER_MODULE}/${entry.path}`,
			bytes: await entryBytes(options.driver.drupflare, entry)
		});
	}
	const mount = options.anachronMount ?? [];
	const mounted = await timedStage(options.onStage, 'mount', async () =>
		overlayFiles(await withoutCompiledTwig(options.tree), [
			...modules,
			...browser,
			...twig,
			...mount
		])
	);

	const paths = mounted.tree.entries.filter(isRegularFile).map((entry) => entry.path);
	const byPath = new Map(mounted.tree.entries.map((entry) => [entry.path, entry] as const));
	const read = async (path: string) => {
		const entry = byPath.get(path);
		return entry ? entryBytes(mounted, entry) : null;
	};
	const autoload = await read(AUTOLOAD_FILES);
	const included = new Set([
		...(await timedStage(options.onStage, 'file set', async () =>
			options.trace
				? drupalTraceSet(
						paths,
						[...options.trace, ...twig.map((file) => file.path)],
						autoload ? new TextDecoder().decode(autoload) : undefined
					)
				: drupalFullSet(paths)
		)),
		...mount.map((file) => file.path)
	]);

	const blanked: BakedFile[] = await timedStage(options.onStage, 'secret scan', async () => {
		const found: BakedFile[] = [];
		for (const path of included) {
			const bytes = await read(path);
			if (!bytes) continue;
			if (SETTINGS_FILE.test(path) && holdsPassword(new TextDecoder().decode(bytes))) {
				throw new BuildsmithError('PolicyDenied', `${path} holds a database password`, {
					stage: 'transform',
					remedy: 'read the password at run time; the pack is served publicly'
				});
			}
			const outcome = scrubSecrets([{ path, bytes }]);
			if (outcome.scrubbed.length > 0) found.push(...outcome.files);
		}
		return found;
	});
	const shipped = await timedStage(options.onStage, 'mount shipped', () =>
		overlayFiles(mounted, blanked)
	);

	const reader = await timedStage(options.onStage, 'sqlite open', () =>
		options.openDatabase(database.bytes)
	);
	let chunks: BakedFile[];
	try {
		const installSource = driverMap[`${DRIVER_MODULE}/drupflare.install`] ?? '';
		const containerDigest = options.containerDigest ?? driverIdentity(driverJson).digest;
		chunks = await timedStage(options.onStage, 'sql chunks', () =>
			bakeSql(reader, {
				rules: drupalSqlRules({ driverDigest: containerDigest, installSource }),
				sourceBytes: database.bytes.byteLength
			})
		);
	} finally {
		reader.close?.();
	}

	const files = [
		...driver,
		...(await timedStage(options.onStage, 'pack', () =>
			perFilePack(shipped, 'drupal-pf/core', {
				include: (path) => included.has(path)
			})
		)),
		...(await timedStage(options.onStage, 'static', () => bakeDrupalStatic(mounted))),
		...(await timedStage(options.onStage, 'aggregates', () => bakeAggregates(mounted))),
		...under('drupal-sql', chunks),
		...under('drupal', records),
		...(options.anachron ? [await bakeAnachronAsset(options.anachron)] : [])
	];
	return under(
		'assets',
		(await timedStage(options.onStage, 'scrub', async () => scrubSecrets(files))).files
	);
}
