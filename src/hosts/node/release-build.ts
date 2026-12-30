import { tarStream, type TarWriteEntry } from '@drupflare/untarl';
import { execFileSync } from 'node:child_process';
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { appStaticPlan } from '../../apps/static';
import { gzip } from '../../archive/gzip';
import {
	buildPayload,
	formatSums,
	parseSums,
	payloadPlanFor,
	type PayloadCms,
	type PayloadManifest
} from '../../bake/payload';
import {
	boxBundleName,
	buildRelease,
	mainModuleOf,
	managedBundleName,
	parseJsonc,
	RELEASE_LIMITS,
	shippedAssetPaths,
	uploadMetadata,
	type BuiltRelease
} from '../../bake/release';
import type { BakedFile } from '../../bake/types';
import { BuildsmithError } from '../../core/errors';
import { sha256Hex } from '../../core/hash';
import { FRAMEWORKS } from '../../frameworks/index';

/** the CMSes a release payload carries, one tarball for all three */
export const RELEASE_CMSES: readonly PayloadCms[] = FRAMEWORKS;

const CANONICAL_CONFIG = 'wrangler.jsonc';
const MANAGED_CONFIG = 'wrangler.managed.jsonc';

/** paths a payload carries that the edge never serves: build records and the site trees */
const RECORDS: readonly string[] = [
	'assets/drupal/twig-bake.json',
	'assets/wordpress-site',
	'assets/joomla-site'
];

/** the box reads the top level only, and loads a file only when it ends in one of these */
export const BOX_SUFFIXES = ['.js', '.mjs', '.wasm', '.json', '.txt', '.bin', '.lock'] as const;

/** conventional entry names a box infers, in its order, when the bundle does not state one */
export const BOX_ENTRYPOINTS = [
	'index.js',
	'index.mjs',
	'worker.js',
	'main.js',
	'site.js'
] as const;

/** the file a box reads the asset checksums from; no loadable ending on purpose */
export const BOX_ASSETS_MANIFEST = 'assets.manifest';

/** the file a box reads the site's vars from; no loadable ending on purpose */
export const BOX_VARS_FILE = 'box.vars';

/** payload folders a box never reads, because nothing in the canonical config turns them on */
const BOX_WITHHELD = 'assets/bootimage';

export type BoxVars = Record<string, string | number | boolean>;

export type BoxAssetManifest = {
	name: 'drupflare-box-bundle';
	version: 1;
	release: string;
	files: { path: string; bytes: number; sha256: string }[];
	totals: { files: number; bytes: number };
};

/** sha256 of a file on disk, lowercase hex */
export function sha256File(path: string): string {
	return sha256Hex(new Uint8Array(readFileSync(path)));
}

/** every file under `dir` (relative to `root`), sorted, so a payload's order is stable */
function walkFiles(root: string, dir: string): string[] {
	return readdirSync(join(root, dir), { withFileTypes: true })
		.sort((a, b) => (a.name < b.name ? -1 : 1))
		.flatMap((entry) => {
			const rel = posix.join(dir, entry.name);
			return entry.isDirectory() ? walkFiles(root, rel) : [rel];
		});
}

function readConfig(checkout: string, config: string): Record<string, unknown> {
	return parseJsonc(readFileSync(join(checkout, config), 'utf8'));
}

/** the interpreter files the canonical config's php-binary seam imports, under `.interp/` */
export function interpreterFiles(root: string): string[] {
	const alias = (readConfig(root, CANONICAL_CONFIG)['alias'] ?? {}) as Record<string, string>;
	const seam = Object.values(alias).find((target) => target.includes('php-binary'));
	if (!seam) {
		throw new BuildsmithError(
			'Conflict',
			`${CANONICAL_CONFIG} has no php-binary alias, so which interpreter ships is undecided`,
			{ stage: 'plan' }
		);
	}
	const seamPath = resolve(root, seam);
	const specifiers = [...readFileSync(seamPath, 'utf8').matchAll(/from\s+'([^']+)'/g)]
		.map((m) => m[1])
		.filter((s): s is string => s !== undefined);
	const fromVendor = specifiers.filter((s) => s.includes('vendor/'));
	if (fromVendor.length) {
		throw new BuildsmithError(
			'Conflict',
			`${seam} imports ${fromVendor.join(', ')} from vendor/, which holds hand-built binaries ` +
				'that exist on one machine. A payload cannot carry them; point the alias at a seam ' +
				'whose imports all resolve under .interp/.',
			{ stage: 'plan' }
		);
	}
	return specifiers
		.filter((s) => s.includes('.interp/'))
		.map((s) => relative(root, resolve(seamPath, '..', s)))
		.sort();
}

/** the unified module, its glue and its layout, as `config/unified.lock.json` names them */
export function unifiedFiles(root: string): string[] {
	const lock = JSON.parse(readFileSync(join(root, 'config/unified.lock.json'), 'utf8')) as {
		module: { path: string };
		glue: { path: string };
		layout: { path: string };
	};
	return [lock.module.path, lock.glue.path, lock.layout.path];
}

/** the files `assets/.assetsignore` serves, repo-relative (`assets/...`) and sorted */
export function shippedFiles(root: string): string[] {
	const assetsDir = join(root, 'assets');
	const ignore = readFileSync(join(assetsDir, '.assetsignore'), 'utf8');
	const out: string[] = [];
	for (const path of shippedAssetPaths(ignore)) {
		const rel = posix.normalize(path.replace(/^\/+/, ''));
		if (rel.startsWith('..')) {
			throw new BuildsmithError('Conflict', `${path} leaves the assets directory`, {
				stage: 'plan'
			});
		}
		const abs = join(assetsDir, rel);
		if (!existsSync(abs)) continue;
		if (statSync(abs).isDirectory()) out.push(...walkFiles(assetsDir, rel));
		else out.push(rel);
	}
	return [...new Set(out)].sort().map((rel) => posix.join('assets', rel));
}

/**
 * Asserts the payload plan and `assets/.assetsignore` name the same served files.
 *
 * A file the ignore file serves and the plan lacks would be missing from every payload; one the plan
 * carries and the ignore file withholds would be uploaded and never served.
 *
 * @throws {BuildsmithError} Conflict naming each path on either side that the other does not have.
 */
export function assertPlanMatchesAssetsIgnore(
	root: string,
	cms: readonly PayloadCms[] = RELEASE_CMSES
): void {
	const ignore = readFileSync(join(root, 'assets/.assetsignore'), 'utf8');
	const served = new Set(shippedAssetPaths(ignore).map((p) => posix.join('assets', p)));
	const planned = new Set(
		[...payloadPlanFor(cms), ...appStaticPlan(ignore)]
			.map((e) => e.path)
			.filter((p) => p.startsWith('assets/') && !RECORDS.includes(p))
	);
	const missing = [...served].filter((p) => !planned.has(p));
	const extra = [...planned].filter((p) => !served.has(p));
	if (missing.length || extra.length) {
		throw new BuildsmithError(
			'Conflict',
			'the payload plan and assets/.assetsignore disagree:\n' +
				[
					...missing.map((p) => `  ${p} is served and is not in the payload plan`),
					...extra.map((p) => `  ${p} is in the payload plan and is not served`)
				].join('\n'),
			{ stage: 'plan', remedy: 'update PAYLOAD_PLANS in src/bake/payload.ts to match' }
		);
	}
}

/**
 * What Workers Static Assets refuses at upload: a file count and a per-file size.
 *
 * Counted over the served files, not the directory, because `assets/` holds build inputs the edge
 * never receives.
 */
export function assetProblems(root: string, served: readonly string[]): string[] {
	const problems: string[] = [];
	if (served.length > RELEASE_LIMITS.maxAssets) {
		problems.push(
			`${served.length} asset files against the ${RELEASE_LIMITS.maxAssets} per-deploy limit`
		);
	}
	for (const path of served) {
		const bytes = statSync(join(root, path)).size;
		if (bytes > RELEASE_LIMITS.maxAssetBytes) {
			problems.push(
				`${path} is ${bytes} bytes, over the ${RELEASE_LIMITS.maxAssetBytes} per-file limit`
			);
		}
	}
	return problems;
}

/** the payload's bytes: every planned path that exists, plus the interpreter files */
function planFiles(
	root: string,
	cms: readonly PayloadCms[],
	interpreter: readonly string[]
): BakedFile[] {
	const paths = new Set(interpreter);
	const ignore = readFileSync(join(root, 'assets/.assetsignore'), 'utf8');
	for (const entry of [...payloadPlanFor(cms), ...appStaticPlan(ignore)]) {
		if (!existsSync(join(root, entry.path))) continue;
		if (entry.dir) for (const file of walkFiles(root, entry.path)) paths.add(file);
		else paths.add(entry.path);
	}
	return [...paths].map((path) => ({
		path,
		bytes: new Uint8Array(readFileSync(join(root, path)))
	}));
}

export interface PayloadWriteInput {
	/** the built worker checkout */
	checkout: string;
	/** the release version, without a leading v */
	version: string;
	commit: string;
	/** receives the tarball, manifest.json and SHA256SUMS */
	out: string;
	cms?: readonly PayloadCms[];
	allowSeededCredentials?: boolean;
}

export interface PayloadWriteReport {
	name: string;
	manifest: PayloadManifest;
	sha256: string;
}

/**
 * Cuts the payload tarball for a checkout and writes it with its manifest and a fresh SHA256SUMS.
 *
 * @throws {BuildsmithError} Conflict when the plan and `.assetsignore` disagree, the interpreter is
 *   undecided, or the assets exceed the upload limits; PolicyDenied when a seeded credential is found.
 */
export async function writePayloadFiles(input: PayloadWriteInput): Promise<PayloadWriteReport> {
	const cms = input.cms ?? RELEASE_CMSES;
	const interpreter = [
		...new Set([...interpreterFiles(input.checkout), ...unifiedFiles(input.checkout)])
	].sort();
	assertPlanMatchesAssetsIgnore(input.checkout, cms);
	const problems = assetProblems(input.checkout, shippedFiles(input.checkout));
	if (problems.length) {
		throw new BuildsmithError(
			'Conflict',
			`the assets would not upload:\n  ${problems.join('\n  ')}`,
			{
				stage: 'plan',
				remedy: 'shrink the asset tree or split the file'
			}
		);
	}
	const built = await buildPayload({
		release: input.version,
		commit: input.commit,
		cms,
		interpreter,
		files: planFiles(input.checkout, cms, interpreter),
		allowSeededCredentials: input.allowSeededCredentials
	});
	mkdirSync(input.out, { recursive: true });
	writeFileSync(join(input.out, built.name), built.tarball);
	writeFileSync(
		join(input.out, 'manifest.json'),
		JSON.stringify(built.manifest, null, '\t') + '\n'
	);
	writeFileSync(join(input.out, 'SHA256SUMS'), built.sums);
	return { name: built.name, manifest: built.manifest, sha256: parseSums(built.sums).sha256 };
}

/** runs the checkout's wrangler as a dry run and hands the output directory to `read` */
function withDryRun<T>(checkout: string, config: string, read: (outdir: string) => T): T {
	const work = mkdtempSync(join(tmpdir(), 'release-build-'));
	try {
		execFileSync(
			join(checkout, 'node_modules/.bin/wrangler'),
			['deploy', '--dry-run', `--outdir=${join(work, 'wrangler')}`, '-c', config],
			{
				cwd: checkout,
				env: { ...process.env, DRUPFLARE_HYDRATING: '1' },
				maxBuffer: 64 * 1024 * 1024
			}
		);
		return read(join(work, 'wrangler'));
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** every file under the dry-run output, slash-separated and sorted, minus the README and source maps */
function readModules(outdir: string, dir = outdir): Map<string, Uint8Array> {
	const modules = new Map<string, Uint8Array>();
	for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
		a.name < b.name ? -1 : 1
	)) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			for (const [name, bytes] of readModules(outdir, path)) modules.set(name, bytes);
			continue;
		}
		const name = relative(outdir, path).split(sep).join('/');
		if (name === 'README.md' || name.endsWith('.map')) continue;
		modules.set(name, new Uint8Array(readFileSync(path)));
	}
	return modules;
}

/**
 * The top-level modules a box can load, refusing a nested folder or an ending the box would drop.
 *
 * @throws {Error} naming the first module the box would not load.
 */
export function readBoxModules(outdir: string): Map<string, Uint8Array> {
	const modules = new Map<string, Uint8Array>();
	for (const entry of readdirSync(outdir, { withFileTypes: true })) {
		if (entry.name === 'README.md' || entry.name.endsWith('.map')) continue;
		if (entry.isDirectory()) {
			throw new Error(`${entry.name}/ is nested; the box lists the top level only`);
		}
		if (!BOX_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
			throw new Error(
				`${entry.name} has an ending the box does not load (${BOX_SUFFIXES.join(' ')})`
			);
		}
		modules.set(entry.name, new Uint8Array(readFileSync(join(outdir, entry.name))));
	}
	return modules;
}

/**
 * The relative modules a script imports by name.
 *
 * A check, not a parser: a module it misses is one the dry-run output already holds, and a name it
 * reads that is absent is refused by `boxProblems`.
 */
export function importsOf(source: string): string[] {
	const found = new Set<string>();
	for (const match of source.matchAll(/(?:\bfrom|\bimport)\s*["'](\.{1,2}\/[^"']+)["']/g)) {
		found.add(match[1] as string);
	}
	return [...found].sort();
}

/** what is wrong with this module set as a box bundle; empty when a box can run it */
export function boxProblems(modules: Map<string, Uint8Array>, entry: string): string[] {
	const problems: string[] = [];
	if (!modules.has(entry)) {
		problems.push(`${entry} is not among the modules wrangler wrote`);
	} else if (!entry.endsWith('.js') && !entry.endsWith('.mjs')) {
		problems.push(`${entry} is not a script`);
	}
	if (!BOX_ENTRYPOINTS.includes(entry as (typeof BOX_ENTRYPOINTS)[number])) {
		problems.push(`${entry} is not a name the box infers, so a site would have to name it`);
	}
	const source = modules.get(entry);
	if (source !== undefined) {
		for (const specifier of importsOf(new TextDecoder().decode(source))) {
			const name = specifier.replace(/^\.\//, '');
			if (specifier.startsWith('../') || name.includes('/') || !modules.has(name)) {
				problems.push(`${entry} imports ${specifier} and the bundle has no such module`);
			}
		}
	}
	return problems;
}

/** the box's vars, read from the canonical config so a bundle cannot drift from it */
export function boxVars(config: Record<string, unknown>): BoxVars {
	const vars = config['vars'];
	if (typeof vars !== 'object' || vars === null || Array.isArray(vars)) {
		throw new Error(`${CANONICAL_CONFIG} has no vars block`);
	}
	const found: BoxVars = {};
	for (const [name, value] of Object.entries(vars)) {
		if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
			throw new Error(`${CANONICAL_CONFIG} var ${name} is not a string, number or boolean`);
		}
		found[name] = value;
	}
	return found;
}

/** the box archive's bytes and the assets manifest it carries */
export async function buildBoxArchive(input: {
	release: string;
	entry: string;
	modules: Map<string, Uint8Array>;
	/** repo-relative asset paths and their bytes, as the payload names them */
	assets: { path: string; bytes: Uint8Array }[];
	vars: BoxVars;
}): Promise<{ archive: Uint8Array; manifest: BoxAssetManifest }> {
	const problems = boxProblems(input.modules, input.entry);
	if (problems.length) {
		throw new BuildsmithError(
			'Conflict',
			`not a bundle a box can run:\n  ${problems.join('\n  ')}`,
			{
				stage: 'plan'
			}
		);
	}
	const files = [...input.assets].sort((a, b) => (a.path < b.path ? -1 : 1));
	const manifest: BoxAssetManifest = {
		name: 'drupflare-box-bundle',
		version: 1,
		release: input.release,
		files: files.map((f) => ({
			path: f.path,
			bytes: f.bytes.byteLength,
			sha256: sha256Hex(f.bytes)
		})),
		totals: {
			files: files.length,
			bytes: files.reduce((n, f) => n + f.bytes.byteLength, 0)
		}
	};
	const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest) + '\n');
	const varsBytes = new TextEncoder().encode(JSON.stringify(input.vars) + '\n');
	const entries: TarWriteEntry[] = [
		...[...input.modules]
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([path, body]) => ({ path, body })),
		...files.map((f) => ({ path: f.path, body: f.bytes })),
		{ path: BOX_ASSETS_MANIFEST, body: manifestBytes },
		{ path: BOX_VARS_FILE, body: varsBytes }
	].map(({ path, body }) => ({ path, size: body.byteLength, body, mode: 0o644 }));
	return { archive: await gzipTar(entries), manifest };
}

async function gzipTar(entries: TarWriteEntry[]): Promise<Uint8Array> {
	return new Uint8Array(await new Response(gzip(tarStream(entries))).arrayBuffer());
}

/** the managed release's files, keyed `/assets/...` as the dashboard's reader names them */
function managedAssets(checkout: string, served: readonly string[]): Map<string, Uint8Array> {
	const assets = new Map<string, Uint8Array>();
	for (const path of served) {
		assets.set(
			`/${path.slice('assets/'.length)}`,
			new Uint8Array(readFileSync(join(checkout, path)))
		);
	}
	return assets;
}

export interface BundleWriteInput {
	checkout: string;
	/** the release tag; a leading v is added when missing */
	tag: string;
	commit: string;
	/** receives `managed/releases/<tag>/`, the managed tarball and the box tarball; SHA256SUMS gets their lines */
	out: string;
}

export interface BundleWriteReport {
	release: string;
	managed: BuiltRelease['manifest'];
	managedTarball: string;
	boxTarball: string;
}

/**
 * Writes the managed release and the box bundle for a checkout, and appends their lines to the
 * SHA256SUMS that `writePayloadFiles` wrote. Both run the checkout's wrangler as a dry run.
 *
 * @throws {BuildsmithError} Conflict when the release fails the reader's checks, the box cannot run
 *   the bundle, or `writePayloadFiles` has not written SHA256SUMS yet.
 */
export async function writeBundles(input: BundleWriteInput): Promise<BundleWriteReport> {
	const release = input.tag.startsWith('v') ? input.tag : `v${input.tag}`;
	const version = release.slice(1);
	const sumsPath = join(input.out, 'SHA256SUMS');
	if (!existsSync(sumsPath)) {
		throw new BuildsmithError('Conflict', `${sumsPath} is missing`, {
			stage: 'plan',
			remedy: 'write the payload first; the bundle lines join its SHA256SUMS'
		});
	}
	const target = join(input.out, 'managed', 'releases', release);
	if (existsSync(target) && readdirSync(target).length > 0) {
		throw new BuildsmithError('Conflict', `${target} already has files`, {
			stage: 'plan',
			remedy: 'choose an empty output directory'
		});
	}

	const served = shippedFiles(input.checkout);
	const managedConfig = readConfig(input.checkout, MANAGED_CONFIG);
	const managedMain = mainModuleOf(String(managedConfig['main']));
	const managed = withDryRun(input.checkout, MANAGED_CONFIG, (outdir) =>
		buildRelease(
			{
				releaseId: release,
				workerCommit: input.commit,
				mainModule: managedMain,
				modules: readModules(outdir),
				metadata: uploadMetadata(managedConfig, managedMain),
				assets: managedAssets(input.checkout, served)
			},
			RELEASE_LIMITS
		)
	);
	for (const [key, bytes] of managed.files) {
		const path = join(input.out, 'managed', key);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, bytes);
	}
	const managedName = managedBundleName(version);
	const managedArchive = await gzipTar(
		[...managed.files].map(([path, body]) => ({
			path,
			size: body.byteLength,
			body,
			mode: 0o644
		}))
	);
	writeFileSync(join(input.out, managedName), managedArchive);

	const boxConfig = readConfig(input.checkout, CANONICAL_CONFIG);
	const entry = mainModuleOf(String(boxConfig['main']));
	const modules = withDryRun(input.checkout, CANONICAL_CONFIG, (outdir) =>
		readBoxModules(outdir)
	);
	const boxAssets = served
		.filter((path) => path !== BOX_WITHHELD && !path.startsWith(`${BOX_WITHHELD}/`))
		.map((path) => ({ path, bytes: new Uint8Array(readFileSync(join(input.checkout, path))) }));
	const box = await buildBoxArchive({
		release: version,
		entry,
		modules,
		assets: boxAssets,
		vars: boxVars(boxConfig)
	});
	const boxName = boxBundleName(version);
	writeFileSync(join(input.out, boxName), box.archive);

	appendFileSync(
		sumsPath,
		formatSums(managedName, sha256Hex(managedArchive)) +
			formatSums(boxName, sha256Hex(box.archive))
	);
	return {
		release,
		managed: managed.manifest,
		managedTarball: join(input.out, managedName),
		boxTarball: join(input.out, boxName)
	};
}
