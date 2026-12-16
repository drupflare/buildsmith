/**
 * Writes `vendor/composer/installed.json` and `vendor/composer/installed.php`, the files
 * `Composer\InstalledVersions` reads at runtime.
 *
 * Key order follows Composer 2.9.8's `ArrayDumper::dump` and `FilesystemRepository::write`, checked
 * against the oracle install in the corpus tree. The lock does not record the installation source,
 * so the caller supplies it.
 * @module
 */
import { compareBytes, naturalCaseCompare } from './autoload';
import type { LockAlias, LockedPackage } from './lock';
import { normalizeVersion } from './version';

/** One locked package as it sits in the vendor tree. */
export interface InstalledPackage {
	/** The lock entry. Its raw object supplies the fields the dump copies. */
	pkg: LockedPackage;
	/** Project-relative install directory from `installPath`, or null for a metapackage. */
	installPath: string | null;
	/**
	 * Where the files came from. Composer records `dist` when a dist exists and the install did not
	 * prefer source. Null for a metapackage, which installs no files.
	 */
	installationSource: 'dist' | 'source' | null;
}

/** The root project, which the lock does not describe. */
export interface InstalledRoot {
	name: string;
	prettyVersion: string;
	version: string;
	reference?: string | null;
	type: string;
	/** Relative to `vendor/composer`, with a trailing slash, as Composer writes it (`../../`). */
	installPath: string;
}

/** What one `installed.json` and `installed.php` pair describes. */
export interface InstalledInput {
	root: InstalledRoot;
	packages: readonly InstalledPackage[];
	/** Names of packages from `packages-dev`. Empty when the install did not record them. */
	devPackageNames?: readonly string[];
	/** Whether the install included dev packages. */
	devMode: boolean;
	/** Lock aliases, which Composer lists as `aliases` on the aliased package. */
	aliases?: readonly LockAlias[];
	/** The vendor directory name. Defaults to `vendor`. */
	vendorDir?: string;
}

/** The two generated files, as text. */
export interface InstalledFiles {
	json: string;
	php: string;
}

type Json = Record<string, unknown>;

// BasePackage::$supportedLinkTypes after require, in order; require-dev comes last.
const LINK_KEYS = ['conflict', 'provide', 'replace'] as const;

// PlatformRepository::PLATFORM_PACKAGE_REGEX. Platform targets are not written to installed.php.
const PLATFORM_PACKAGE =
	/^(?:php(?:-64bit|-ipv6|-zts|-debug)?|hhvm|(?:ext|lib)-[a-z0-9](?:[_.-]?[a-z0-9]+)*|composer(?:-(?:plugin|runtime)-api)?)$/i;

// json_encode escapes these two line separators; JSON.stringify does not.
const LINE_SEPARATORS = [
	[String.fromCharCode(0x2028), '\\u2028'],
	[String.fromCharCode(0x2029), '\\u2029']
] as const;

function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** PHP's empty(): null, an empty array, or an empty map. Strings and booleans are kept. */
function isEmptyValue(value: unknown): boolean {
	if (value === null || value === undefined) return true;
	if (Array.isArray(value)) return value.length === 0;
	if (isObject(value)) return Object.keys(value).length === 0;
	return false;
}

/** A string-to-string map sorted by key, as `ksort` leaves it. */
function sortedMap(map: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of Object.keys(map).sort(compareBytes)) out[key] = map[key] as string;
	return out;
}

function stringMapOf(value: unknown): Record<string, string> | undefined {
	if (!isObject(value)) return undefined;
	const out: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === 'string') out[key] = entry;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The install path Composer writes into installed.json and installed.php: relative to
 * `vendor/composer`. A path inside that directory gets a `./` prefix, as `findShortestPath` gives it.
 */
function fromVendorComposer(projectPath: string, vendorDir: string): string {
	const from = [vendorDir, 'composer'];
	const to = projectPath.split('/').filter((segment) => segment !== '' && segment !== '.');
	let shared = 0;
	while (shared < from.length && shared < to.length && from[shared] === to[shared]) shared++;
	if (shared === from.length) return `./${to.slice(shared).join('/')}`;
	return [...Array<string>(from.length - shared).fill('..'), ...to.slice(shared)].join('/');
}

/** Composer's `ArrayDumper::dump` for a locked package, plus `install-path`. */
function dumpPackage(item: InstalledPackage, vendorDir: string): Json {
	const { pkg, installPath, installationSource } = item;
	const raw = pkg.raw;
	const out: Json = {
		name: pkg.name,
		version: pkg.version,
		version_normalized: normalizeVersion(pkg.version)
	};
	if (typeof raw['target-dir'] === 'string') out['target-dir'] = raw['target-dir'];
	if (pkg.source) {
		out.source = {
			type: pkg.source.type,
			url: pkg.source.url,
			reference: pkg.source.reference
		};
	}
	if (pkg.dist) {
		out.dist = {
			type: pkg.dist.type,
			url: pkg.dist.url,
			...(pkg.dist.reference !== undefined ? { reference: pkg.dist.reference } : {}),
			...(pkg.dist.shasum !== undefined ? { shasum: pkg.dist.shasum } : {})
		};
	}

	const links: [string, Record<string, string> | undefined][] = [
		['require', pkg.require],
		...LINK_KEYS.map((key): [string, Record<string, string> | undefined] => [
			key,
			stringMapOf(raw[key])
		]),
		['require-dev', pkg.requireDev]
	];
	for (const [key, map] of links) {
		if (map && Object.keys(map).length > 0) out[key] = sortedMap(map);
	}
	const suggest = stringMapOf(raw.suggest);
	if (suggest) out.suggest = sortedMap(suggest);

	if (typeof raw.time === 'string') out.time = raw.time;
	if (typeof raw['published-time'] === 'string') out['published-time'] = raw['published-time'];
	if (raw['default-branch'] === true) out['default-branch'] = true;

	if (pkg.bin.length > 0) out.bin = pkg.bin;
	out.type = pkg.type;
	if (!isEmptyValue(pkg.extra)) out.extra = pkg.extra;
	if (installationSource !== null) out['installation-source'] = installationSource;
	if (!isEmptyValue(pkg.autoload)) out.autoload = pkg.autoload;
	if (!isEmptyValue(pkg.autoloadDev)) out['autoload-dev'] = pkg.autoloadDev;
	if (pkg.notificationUrl !== undefined) out['notification-url'] = pkg.notificationUrl;
	if (!isEmptyValue(raw['include-path'])) out['include-path'] = raw['include-path'];
	if (!isEmptyValue(raw['php-ext'])) out['php-ext'] = raw['php-ext'];

	for (const key of ['scripts', 'license', 'authors', 'description', 'homepage', 'keywords'])
		if (!isEmptyValue(raw[key])) out[key] = raw[key];
	if (Array.isArray(out.keywords))
		out.keywords = [...(out.keywords as string[])].sort(compareBytes);
	for (const key of ['repositories', 'support', 'funding'])
		if (!isEmptyValue(raw[key])) out[key] = raw[key];

	const abandoned = raw.abandoned;
	if (typeof abandoned === 'string' && abandoned !== '') out.abandoned = abandoned;
	else if (abandoned === true) out.abandoned = true;

	if (!isEmptyValue(raw['transport-options']))
		out['transport-options'] = raw['transport-options'];
	out['install-path'] = installPath === null ? null : fromVendorComposer(installPath, vendorDir);
	return out;
}

/** The `installed.php` entry for one package, as `dumpInstalledPackage` builds it. */
function dumpInstalledEntry(
	item: InstalledPackage,
	devNames: ReadonlySet<string>,
	vendorDir: string
): Json {
	const { pkg, installPath, installationSource } = item;
	const source = pkg.source?.reference;
	const dist = pkg.dist?.reference;
	let reference: string | null = null;
	if (installationSource !== null) {
		reference = (installationSource === 'source' ? source : dist) ?? null;
	}
	if (reference === null) reference = source || dist || null;
	return {
		pretty_version: pkg.version,
		version: normalizeVersion(pkg.version),
		reference,
		type: pkg.type,
		install_path: installPath === null ? null : fromVendorComposer(installPath, vendorDir),
		aliases: [],
		dev_requirement: devNames.has(pkg.name)
	};
}

/** The `installed.php` version map, built in the order `generateInstalledVersions` builds it. */
function buildVersions(
	input: InstalledInput,
	devNames: ReadonlySet<string>,
	vendorDir: string
): Record<string, Json> {
	const versions: Record<string, Json> = {};
	for (const item of input.packages) {
		versions[item.pkg.name] = dumpInstalledEntry(item, devNames, vendorDir);
	}
	const root = input.root;
	versions[root.name] = {
		pretty_version: root.prettyVersion,
		version: root.version,
		reference: root.reference ?? null,
		type: root.type,
		install_path: root.installPath,
		aliases: [],
		dev_requirement: devNames.has(root.name)
	};
	for (const item of input.packages) {
		const { pkg } = item;
		const isDev = devNames.has(pkg.name);
		const links: [Record<string, string> | undefined, 'replaced' | 'provided'][] = [
			[stringMapOf(pkg.raw.replace), 'replaced'],
			[stringMapOf(pkg.raw.provide), 'provided']
		];
		for (const [map, key] of links) {
			for (const [target, constraint] of Object.entries(map ?? {})) {
				if (PLATFORM_PACKAGE.test(target)) continue;
				const entry = (versions[target] ??= {});
				if (entry.dev_requirement === undefined) entry.dev_requirement = isDev;
				else if (!isDev) entry.dev_requirement = false;
				const value = constraint === 'self.version' ? pkg.version : constraint;
				const list = (entry[key] ??= []) as string[];
				if (!list.includes(value)) list.push(value);
			}
		}
	}
	for (const alias of input.aliases ?? []) {
		const entry = (versions[alias.package] ??= {});
		const list = (entry.aliases ??= []) as string[];
		list.push(alias.alias);
	}
	const sorted: Record<string, Json> = {};
	for (const name of Object.keys(versions).sort(compareBytes)) {
		const entry = versions[name] as Json;
		for (const key of ['aliases', 'replaced', 'provided'] as const) {
			if (Array.isArray(entry[key])) {
				entry[key] = [...(entry[key] as string[])].sort(naturalCaseCompare);
			}
		}
		sorted[name] = entry;
	}
	return sorted;
}

/** A PHP single-quoted string, as var_export prints it. */
function phpString(value: string): string {
	return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/**
 * PHP's `appendPhpCode` layout. Entries sit one 4-space level under `depth`, and the closing
 * parenthesis sits at `depth`. The caller adds the comma after a nested array.
 */
function phpArray(
	entries: readonly (readonly [string | number, unknown])[],
	depth: number
): string {
	let out = 'array(\n';
	for (const [key, value] of entries) {
		const label = typeof key === 'number' ? `${key}` : phpString(key);
		out += `${'    '.repeat(depth + 1)}${label} => ${phpValue(key, value, depth + 1)}`;
	}
	return `${out}${'    '.repeat(depth)})`;
}

function phpValue(key: string | number, value: unknown, depth: number): string {
	if (value === null || value === undefined) return 'null,\n';
	if (typeof value === 'boolean') return `${value ? 'true' : 'false'},\n`;
	if (typeof value === 'string') {
		if (key === 'install_path') {
			return value.startsWith('/')
				? `${phpString(value)},\n`
				: `__DIR__ . ${phpString(`/${value}`)},\n`;
		}
		return `${phpString(value)},\n`;
	}
	if (Array.isArray(value)) {
		if (value.length === 0) return 'array(),\n';
		return `${phpArray(
			value.map((item, i) => [i, item] as const),
			depth
		)},\n`;
	}
	if (isObject(value)) {
		const entries = Object.entries(value);
		if (entries.length === 0) return 'array(),\n';
		return `${phpArray(entries, depth)},\n`;
	}
	throw new TypeError(`Unexpected value in installed.php: ${typeof value}`);
}

/**
 * Generates `vendor/composer/installed.json` and `installed.php` for a set of locked packages.
 *
 * @param input - The installed packages, the root project, and the dev flags.
 * @returns The two file texts, each ending with a newline.
 * @throws {BuildsmithError} `UnsupportedFeature` from `normalizeVersion` when a version is malformed.
 */
export function generateInstalled(input: InstalledInput): InstalledFiles {
	const vendorDir = input.vendorDir ?? 'vendor';
	const devNames = new Set(input.devPackageNames ?? []);
	const packages = [...input.packages].sort((a, b) => compareBytes(a.pkg.name, b.pkg.name));
	const installedDev = packages
		.map((item) => item.pkg.name)
		.filter((name) => devNames.has(name))
		.sort(compareBytes);

	let json = JSON.stringify(
		{
			packages: packages.map((item) => dumpPackage(item, vendorDir)),
			dev: input.devMode,
			'dev-package-names': installedDev
		},
		null,
		4
	);
	for (const [raw, escaped] of LINE_SEPARATORS) json = json.split(raw).join(escaped);

	const root: Json = {
		name: input.root.name,
		pretty_version: input.root.prettyVersion,
		version: input.root.version,
		reference: input.root.reference ?? null,
		type: input.root.type,
		install_path: input.root.installPath,
		aliases: [],
		dev: input.devMode
	};
	const versions = buildVersions(input, devNames, vendorDir);
	const php = `<?php return ${phpArray(
		[
			['root', root],
			['versions', versions]
		],
		0
	)};\n`;

	return { json: `${json}\n`, php };
}
