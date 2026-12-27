import { BuildsmithError } from '../core/errors';
import { sha256Hex } from '../core/hash';

/**
 * The release layout the dashboard's bundle reader takes (`engine/src/bundles/release.ts`), written
 * by its writer (`scripts/bundle-release.ts`) and by the worker's release (`writeBundles` in
 * `hosts/node/release-build.ts`). The field order and the key names are that reader's.
 */
export const RELEASE_VERSION = 1;

/** the key prefix managed bundles are published under, apart from payloads */
export const MANAGED_PREFIX = 'payloads/managed';

/** the key prefix one release's managed bundle is published under */
export function managedKeyBase(tag: string): string {
	return `${MANAGED_PREFIX}/releases/${tag.startsWith('v') ? tag : `v${tag}`}`;
}

/** the managed bundle tarball a release carries beside its payload, named by version */
export function managedBundleName(version: string): string {
	return `drupflare-managed-bundle-${version}.tar.gz`;
}

/** the box bundle tarball; the version has no `v`, the tag does */
export function boxBundleName(version: string): string {
	return `drupflare-box-bundle-${version}.tar.gz`;
}

export interface ReleaseLimits {
	maxModuleBytes: number;
	maxTotalBytes: number;
	maxAssetBytes: number;
	maxAssets: number;
}

/** The limits the dashboard engine sets (`LIMIT_*` in `engine/wrangler.jsonc`). */
export const RELEASE_LIMITS: ReleaseLimits = {
	maxModuleBytes: 64 * 1024 * 1024,
	maxTotalBytes: 64 * 1024 * 1024,
	maxAssetBytes: 25 * 1024 * 1024,
	maxAssets: 20_000
};

export const MODULE_CONTENT_TYPES = [
	'application/javascript+module',
	'application/javascript',
	'text/plain',
	'application/octet-stream',
	'application/wasm'
] as const;

export type ModuleContentType = (typeof MODULE_CONTENT_TYPES)[number];

export interface ReleaseModule {
	name: string;
	contentType: ModuleContentType;
	sha256: string;
	size: number;
}

export interface ReleaseAsset {
	path: string;
	hash: string;
	size: number;
}

export interface ReleaseManifest {
	v: typeof RELEASE_VERSION;
	releaseId: string;
	workerCommit: string;
	mainModule: string;
	modules: ReleaseModule[];
	metadata: { sha256: string; size: number };
	assets: ReleaseAsset[];
	counts: { modules: number; assets: number };
}

export interface ReleaseInput {
	releaseId: string;
	workerCommit: string;
	mainModule: string;
	modules: ReadonlyMap<string, Uint8Array>;
	metadata: Uint8Array;
	assets: ReadonlyMap<string, Uint8Array>;
}

export interface BuiltRelease {
	manifest: ReleaseManifest;
	/** every object keyed by its path under the output directory */
	files: Map<string, Uint8Array>;
}

const RELEASE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ASSET_HASH = /^[0-9a-f]{32}$/;
const MANIFEST_KEYS = [
	'v',
	'releaseId',
	'workerCommit',
	'mainModule',
	'modules',
	'metadata',
	'assets',
	'counts'
];

const CONTENT_TYPES: Record<string, ModuleContentType> = {
	js: 'application/javascript+module',
	mjs: 'application/javascript+module',
	cjs: 'application/javascript',
	wasm: 'application/wasm',
	txt: 'text/plain',
	lock: 'text/plain'
};

/** The module content type the reader accepts for a file name; octet-stream when none fits. */
export function contentTypeOf(name: string): ModuleContentType {
	const dot = name.lastIndexOf('.');
	if (dot === -1) return 'application/octet-stream';
	return CONTENT_TYPES[name.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream';
}

/** The asset key: the first 32 hex characters of the file's sha-256. */
export function assetHashOf(bytes: Uint8Array): string {
	return sha256Hex(bytes).slice(0, 32);
}

/** The release id a checkout gets: its name and the first 12 characters of its commit. */
export function releaseIdFor(name: string, commit: string): string {
	return `${name}-${commit.slice(0, 12)}`;
}

/**
 * Builds the manifest and every object a release holds, then validates the manifest against the
 * limits the reader enforces.
 *
 * @throws {BuildsmithError} Conflict when the release fails the reader's checks.
 */
export function buildRelease(
	input: ReleaseInput,
	limits: ReleaseLimits = RELEASE_LIMITS
): BuiltRelease {
	const base = `releases/${input.releaseId}`;
	const files = new Map<string, Uint8Array>();
	const modules: ReleaseModule[] = [...input.modules]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, bytes]) => {
			files.set(`${base}/modules/${name}`, bytes);
			return {
				name,
				contentType: contentTypeOf(name),
				sha256: sha256Hex(bytes),
				size: bytes.byteLength
			};
		});
	files.set(`${base}/metadata.json`, input.metadata);
	const assets: ReleaseAsset[] = [...input.assets]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([path, bytes]) => {
			const hash = assetHashOf(bytes);
			files.set(`${base}/assets/${hash}`, bytes);
			return { path, hash, size: bytes.byteLength };
		});
	const manifest: ReleaseManifest = {
		v: RELEASE_VERSION,
		releaseId: input.releaseId,
		workerCommit: input.workerCommit,
		mainModule: input.mainModule,
		modules,
		metadata: { sha256: sha256Hex(input.metadata), size: input.metadata.byteLength },
		assets,
		counts: { modules: modules.length, assets: assets.length }
	};
	validateRelease(manifest, limits);
	files.set(`${base}/manifest.json`, new TextEncoder().encode(JSON.stringify(manifest)));
	return { manifest, files };
}

/**
 * Checks a parsed manifest the way the dashboard reader does: shape, counts, duplicate names and
 * paths, the main module among the modules, and the size limits.
 *
 * @throws {BuildsmithError} Conflict naming the first field that fails.
 */
export function validateRelease(
	raw: unknown,
	limits: ReleaseLimits = RELEASE_LIMITS
): ReleaseManifest {
	const bad = (what: string) => new BuildsmithError('Conflict', `release manifest: ${what}`);
	if (!isRecord(raw)) throw bad('not an object');
	for (const key of Object.keys(raw)) {
		if (!MANIFEST_KEYS.includes(key)) throw bad(`unexpected field ${key}`);
	}
	const { v, releaseId, workerCommit, mainModule, modules, metadata, assets, counts } = raw;
	if (v !== RELEASE_VERSION) throw bad('v is not 1');
	if (!isString(releaseId, RELEASE_ID)) {
		throw bad('releaseId is not 1 to 64 of A-Z a-z 0-9 . _ -');
	}
	if (!isString(workerCommit, COMMIT)) throw bad('workerCommit is not 40 lowercase hex');
	if (typeof mainModule !== 'string' || mainModule === '') throw bad('mainModule is empty');
	if (!Array.isArray(modules)) throw bad('modules is not a list');
	if (!isRecord(metadata) || !isString(metadata.sha256, SHA256) || !isCount(metadata.size)) {
		throw bad('metadata needs a sha256 and a size');
	}
	if (!Array.isArray(assets)) throw bad('assets is not a list');
	if (!isRecord(counts) || !isCount(counts.modules) || !isCount(counts.assets)) {
		throw bad('counts needs modules and assets');
	}
	for (const module of modules) {
		if (
			!isRecord(module) ||
			typeof module.name !== 'string' ||
			module.name === '' ||
			!MODULE_CONTENT_TYPES.includes(module.contentType as ModuleContentType) ||
			!isString(module.sha256, SHA256) ||
			!isCount(module.size)
		) {
			throw bad('a module needs a name, a content type, a sha256 and a size');
		}
	}
	for (const asset of assets) {
		if (
			!isRecord(asset) ||
			typeof asset.path !== 'string' ||
			!asset.path.startsWith('/') ||
			!isString(asset.hash, ASSET_HASH) ||
			!isCount(asset.size)
		) {
			throw bad('an asset needs a path from /, a hash and a size');
		}
	}
	const moduleList = modules as ReleaseModule[];
	const assetList = assets as ReleaseAsset[];
	if (counts.modules !== moduleList.length || counts.assets !== assetList.length) {
		throw bad('counts do not match the lists');
	}
	if (!moduleList.some((module) => module.name === mainModule)) {
		throw bad(`${mainModule} is not among the modules`);
	}
	if (new Set(moduleList.map((module) => module.name)).size !== moduleList.length) {
		throw bad('a module name appears twice');
	}
	if (new Set(assetList.map((asset) => asset.path)).size !== assetList.length) {
		throw bad('an asset path appears twice');
	}
	for (const module of moduleList) {
		if (module.size > limits.maxModuleBytes) {
			throw bad(`${module.name} is over the module limit`);
		}
	}
	for (const asset of assetList) {
		if (asset.size > limits.maxAssetBytes) throw bad(`${asset.path} is over the asset limit`);
	}
	if (assetList.length > limits.maxAssets) throw bad('too many assets');
	// static assets upload on their own, under their own size and count limits
	const total =
		moduleList.reduce((sum, module) => sum + module.size, 0) + (metadata.size as number);
	if (total > limits.maxTotalBytes) throw bad(`${total} bytes is over the bundle limit`);
	return raw as unknown as ReleaseManifest;
}

/** The module name wrangler gives `main`: its basename without the extension, plus `.js`. */
export function mainModuleOf(entry: string): string {
	const base = entry.split('/').pop() ?? entry;
	return `${base.replace(/\.[cm]?[tj]s$/, '')}.js`;
}

/** Parses a wrangler config, dropping whole-line `//` comments the way the worker's reader does. */
export function parseJsonc(text: string): Record<string, unknown> {
	const stripped = text
		.split('\n')
		.map((line) => line.replace(/^\s*\/\/.*$/, ''))
		.join('\n');
	return JSON.parse(stripped) as Record<string, unknown>;
}

/** The upload metadata the release carries: the main module and the compatibility fields. */
export function uploadMetadata(config: Record<string, unknown>, mainModule: string): Uint8Array {
	return new TextEncoder().encode(
		JSON.stringify({
			main_module: mainModule,
			compatibility_date: config['compatibility_date'],
			compatibility_flags: config['compatibility_flags']
		})
	);
}

/** The config with its build command removed, so a dry run does not hydrate over the bake. */
export function configWithoutBuild(config: Record<string, unknown>): string {
	const { build: _build, ...rest } = config;
	return `${JSON.stringify(rest, null, '\t')}\n`;
}

/**
 * The asset paths an `.assetsignore` ships: each `!`-negated rule, with a trailing slash dropped,
 * except a directory the file also ignores with a `/*` rule.
 */
export function shippedAssetPaths(ignoreSource: string): string[] {
	const lines = ignoreSource
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#'));
	const ignored = new Set(lines.filter((line) => !line.startsWith('!')));
	return lines
		.filter((line) => line.startsWith('!'))
		.map((line) => line.slice(1))
		.filter((path) => !(path.endsWith('/') && ignored.has(`${path}*`)))
		.map((path) => (path.endsWith('/') ? path.slice(0, -1) : path));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown, pattern: RegExp): value is string {
	return typeof value === 'string' && pattern.test(value);
}

function isCount(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}
