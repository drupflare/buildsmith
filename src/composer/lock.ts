import { BuildsmithError } from '../core/errors';

/** One package from a composer.lock, with the fields replay reads and the original object in `raw`. */
export interface LockedPackage {
	name: string;
	version: string;
	type: string;
	dist?: { type: string; url: string; reference?: string; shasum?: string };
	source?: { type: string; url: string; reference: string };
	require: Record<string, string>;
	requireDev?: Record<string, string>;
	autoload: Record<string, unknown>;
	autoloadDev?: Record<string, unknown>;
	/** `extra.installer-name`, which replaces `{$name}` in installer paths. */
	installerName?: string;
	bin: string[];
	extra: Record<string, unknown>;
	notificationUrl?: string;
	raw: Record<string, unknown>;
}

/** One entry of the lock's `aliases` list. */
export interface LockAlias {
	package: string;
	version: string;
	alias: string;
	aliasNormalized: string;
}

/** A composer.lock read into typed fields. */
export interface ParsedLock {
	contentHash: string;
	pluginApiVersion?: string;
	minimumStability: string;
	preferStable: boolean;
	platform: Record<string, string>;
	platformDev: Record<string, string>;
	stabilityFlags: Record<string, number>;
	packages: LockedPackage[];
	packagesDev: LockedPackage[];
	aliases: LockAlias[];
}

/** A package that replay cannot install as plain files. `handled` marks names a declarative handler covers. */
export interface LockSkip {
	name: string;
	version: string;
	type: string;
	dev: boolean;
	reason: string;
	handled?: 'declarative';
}

// Composer's package name rule; lock names are always lowercase.
// composer's own rule; npm-asset names carry a double hyphen (npm-asset/yaireo--tagify)
const PACKAGE_NAME = /^[a-z0-9]([_.-]?[a-z0-9]+)*\/[a-z0-9](([_.]|-{1,2})?[a-z0-9]+)*$/;

// Composer plugins whose behaviour is planned as declarative handlers instead of PHP at install time.
const DECLARATIVE_PLUGINS = new Set([
	'composer/installers',
	'cweagans/composer-patches',
	'drupal/core-composer-scaffold',
	'symfony/runtime'
]);

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mismatch(message: string, cause?: unknown): BuildsmithError {
	return new BuildsmithError('LockMismatch', message, {
		stage: 'inspect',
		remedy: 'Regenerate composer.lock with composer update --lock, then retry.',
		cause
	});
}

/** Composer writes an empty PHP array as `[]`, so an empty list stands for an empty map. */
function objectOf(value: unknown, where: string): Json {
	if (value === undefined || value === null) return {};
	if (Array.isArray(value) && value.length === 0) return {};
	if (!isObject(value)) throw mismatch(`${where} must be an object`);
	return value;
}

function stringMap(value: unknown, where: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, entry] of Object.entries(objectOf(value, where))) {
		if (typeof entry !== 'string') throw mismatch(`${where}.${key} must be a string`);
		out[key] = entry;
	}
	return out;
}

function parseDist(value: unknown, name: string): NonNullable<LockedPackage['dist']> {
	if (!isObject(value) || typeof value.type !== 'string' || typeof value.url !== 'string') {
		throw mismatch(`${name} dist needs a string type and url`);
	}
	return {
		type: value.type,
		url: value.url,
		...(typeof value.reference === 'string' ? { reference: value.reference } : {}),
		...(typeof value.shasum === 'string' ? { shasum: value.shasum } : {})
	};
}

function parseSource(value: unknown, name: string): NonNullable<LockedPackage['source']> {
	if (
		!isObject(value) ||
		typeof value.type !== 'string' ||
		typeof value.url !== 'string' ||
		typeof value.reference !== 'string'
	) {
		throw mismatch(`${name} source needs a string type, url and reference`);
	}
	return { type: value.type, url: value.url, reference: value.reference };
}

function parsePackage(entry: unknown, where: string): LockedPackage {
	if (!isObject(entry)) throw mismatch(`${where} is not an object`);
	const { name, version } = entry;
	if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) {
		throw mismatch(`${where} has no valid vendor/name`);
	}
	if (typeof version !== 'string') throw mismatch(`${name} has no version`);
	const type = entry.type ?? 'library';
	if (typeof type !== 'string') throw mismatch(`${name} type must be a string`);

	const extra = objectOf(entry.extra, `${name} extra`);
	const installerName = extra['installer-name'];
	const bin = entry.bin ?? [];
	if (!Array.isArray(bin) || bin.some((path) => typeof path !== 'string')) {
		throw mismatch(`${name} bin must be a list of paths`);
	}
	const requireDev = entry['require-dev'];
	const autoloadDev = entry['autoload-dev'];
	const notificationUrl = entry['notification-url'];

	return {
		name,
		version,
		type,
		...(entry.dist ? { dist: parseDist(entry.dist, name) } : {}),
		...(entry.source ? { source: parseSource(entry.source, name) } : {}),
		require: stringMap(entry.require, `${name} require`),
		...(requireDev !== undefined
			? { requireDev: stringMap(requireDev, `${name} require-dev`) }
			: {}),
		autoload: objectOf(entry.autoload, `${name} autoload`),
		...(autoloadDev !== undefined
			? { autoloadDev: objectOf(autoloadDev, `${name} autoload-dev`) }
			: {}),
		...(typeof installerName === 'string' && installerName !== '' ? { installerName } : {}),
		bin: bin as string[],
		extra,
		...(typeof notificationUrl === 'string' ? { notificationUrl } : {}),
		raw: entry
	};
}

function packageList(value: unknown, where: string): LockedPackage[] {
	if (!Array.isArray(value)) throw mismatch(`${where} must be a list`);
	return value.map((entry, i) => parsePackage(entry, `${where}[${i}]`));
}

function parseAliases(value: unknown): LockAlias[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw mismatch('aliases must be a list');
	return value.map((alias, i) => {
		if (
			!isObject(alias) ||
			typeof alias.package !== 'string' ||
			typeof alias.version !== 'string' ||
			typeof alias.alias !== 'string' ||
			typeof alias.alias_normalized !== 'string'
		) {
			throw mismatch(`aliases[${i}] needs package, version, alias and alias_normalized`);
		}
		return {
			package: alias.package,
			version: alias.version,
			alias: alias.alias,
			aliasNormalized: alias.alias_normalized
		};
	});
}

/**
 * Reads a composer.lock, from its text or from an already parsed object, into typed fields.
 * Accepts any number of packages. Throws `LockMismatch` for malformed input and
 * `UnsupportedFeature` for a Composer 1 lock.
 */
export function parseLock(input: string | object): ParsedLock {
	let data: unknown = input;
	if (typeof input === 'string') {
		try {
			data = JSON.parse(input);
		} catch (cause) {
			throw mismatch('composer.lock is not valid JSON', cause);
		}
	}
	if (!isObject(data)) throw mismatch('composer.lock must be a JSON object');

	const contentHash = data['content-hash'];
	if (typeof contentHash !== 'string') throw mismatch('composer.lock has no content-hash');

	const pluginApiVersion = data['plugin-api-version'];
	if (typeof pluginApiVersion === 'string' && pluginApiVersion.startsWith('1.')) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`composer.lock is a Composer 1 lock (plugin-api-version ${pluginApiVersion})`,
			{
				stage: 'inspect',
				remedy: 'Run composer update --lock with Composer 2 to rewrite the lock.'
			}
		);
	}

	const packages = packageList(data.packages, 'packages');
	const packagesDev =
		data['packages-dev'] === undefined || data['packages-dev'] === null
			? []
			: packageList(data['packages-dev'], 'packages-dev');

	const names = new Set<string>();
	for (const pkg of [...packages, ...packagesDev]) {
		if (names.has(pkg.name)) throw mismatch(`composer.lock lists ${pkg.name} twice`);
		names.add(pkg.name);
	}

	const stabilityFlags: Record<string, number> = {};
	for (const [name, flag] of Object.entries(
		objectOf(data['stability-flags'], 'stability-flags')
	)) {
		if (typeof flag !== 'number') throw mismatch(`stability-flags.${name} must be a number`);
		stabilityFlags[name] = flag;
	}

	return {
		contentHash,
		...(typeof pluginApiVersion === 'string' ? { pluginApiVersion } : {}),
		minimumStability:
			typeof data['minimum-stability'] === 'string' ? data['minimum-stability'] : 'stable',
		preferStable: data['prefer-stable'] === true,
		platform: stringMap(data.platform, 'platform'),
		platformDev: stringMap(data['platform-dev'], 'platform-dev'),
		stabilityFlags,
		packages,
		packagesDev,
		aliases: parseAliases(data.aliases)
	};
}

/** The packages of the lock's `packages` list, or of `packages-dev` when `dev` is set. */
export function lockedPackages(lock: ParsedLock, options: { dev?: boolean } = {}): LockedPackage[] {
	return options.dev ? lock.packagesDev : lock.packages;
}

/** Every locked package keyed by name. Parsing rejects a name listed twice, so the key is unique. */
export function lockIndex(lock: ParsedLock): Map<string, LockedPackage> {
	return new Map([...lock.packages, ...lock.packagesDev].map((pkg) => [pkg.name, pkg]));
}

function skipOf(pkg: LockedPackage): Pick<LockSkip, 'reason' | 'handled'> | undefined {
	if (pkg.type === 'metapackage') return { reason: 'metapackage has no files' };
	if (pkg.type === 'composer-plugin') {
		return DECLARATIVE_PLUGINS.has(pkg.name)
			? { reason: 'composer-plugin needs PHP at install time', handled: 'declarative' }
			: { reason: 'composer-plugin needs PHP at install time' };
	}
	if (pkg.dist?.type === 'path') return { reason: 'path dist needs a host path' };
	if (!pkg.dist && !pkg.source) return { reason: 'no dist and no source' };
	return undefined;
}

/** The locked packages that replay cannot install as files, each with the reason. */
export function describeSkips(lock: ParsedLock): LockSkip[] {
	const skips: LockSkip[] = [];
	for (const dev of [false, true]) {
		for (const pkg of lockedPackages(lock, { dev })) {
			const skip = skipOf(pkg);
			if (skip) {
				skips.push({ name: pkg.name, version: pkg.version, type: pkg.type, dev, ...skip });
			}
		}
	}
	return skips;
}
