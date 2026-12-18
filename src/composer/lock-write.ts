import { BuildsmithError } from '../core/errors';
import { contentHash } from './content-hash';
import { isPlatformName, type SolveResult } from './solver';

/** Options for {@link writeLock}. */
export interface WriteLockOptions {
	/** The `plugin-api-version` of the Composer that would write this lock. */
	pluginApiVersion: string;
}

type Json = Record<string, unknown>;

const README = [
	'This file locks the dependencies of your project to a known state',
	'Read more about it at https://getcomposer.org/doc/01-basic-usage.md#installing-dependencies',
	'This file is @generated automatically'
];

// package key order as Composer 2.9 writes it, read from every package of a 460-package lock
const KEY_ORDER = [
	'name',
	'version',
	'source',
	'dist',
	'require',
	'conflict',
	'provide',
	'replace',
	'require-dev',
	'suggest',
	'bin',
	'default-branch',
	'type',
	'extra',
	'autoload',
	'autoload-dev',
	'notification-url',
	'include-path',
	'scripts',
	'license',
	'authors',
	'description',
	'homepage',
	'keywords',
	'support',
	'funding',
	'abandoned',
	'time',
	'published-time',
	'transport-options'
];

// registry fields Composer's dumper never writes into a lock
const DROPPED = new Set(['version_normalized', 'uid', 'installation-source']);

function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseComposerJson(composerJson: object | string): Json {
	const value = typeof composerJson === 'string' ? JSON.parse(composerJson) : composerJson;
	if (!isObject(value)) {
		throw new BuildsmithError('LockMismatch', 'composer.json must be a JSON object', {
			stage: 'inspect',
			remedy: 'Fix composer.json so its top level is an object.'
		});
	}
	return value;
}

function lockSpec(raw: Json): Json {
	const out: Json = {};
	for (const key of KEY_ORDER) if (key in raw && !DROPPED.has(key)) out[key] = raw[key];
	for (const key of Object.keys(raw)) if (!(key in out) && !DROPPED.has(key)) out[key] = raw[key];
	return out;
}

function platformLinks(links: unknown): Json {
	const out: Json = {};
	if (!isObject(links)) return out;
	for (const [name, text] of Object.entries(links)) if (isPlatformName(name)) out[name] = text;
	return out;
}

// json_encode with JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE
function encodeString(text: string): string {
	let out = '"';
	for (let i = 0; i < text.length; i++) {
		const char = text[i] as string;
		const code = text.charCodeAt(i);
		if (char === '"') out += '\\"';
		else if (char === '\\') out += '\\\\';
		else if (char === '\b') out += '\\b';
		else if (char === '\f') out += '\\f';
		else if (char === '\n') out += '\\n';
		else if (char === '\r') out += '\\r';
		else if (char === '\t') out += '\\t';
		else if (code < 0x20 || code === 0x2028 || code === 0x2029) {
			out += `\\u${code.toString(16).padStart(4, '0')}`;
		} else out += char;
	}
	return `${out}"`;
}

function encode(value: unknown, depth: number): string {
	if (value === null || value === undefined) return 'null';
	if (typeof value === 'boolean' || typeof value === 'number') return String(value);
	if (typeof value === 'string') return encodeString(value);
	const pad = '    '.repeat(depth + 1);
	const end = '    '.repeat(depth);
	if (Array.isArray(value)) {
		if (value.length === 0) return '[]';
		return `[\n${value.map((item) => pad + encode(item, depth + 1)).join(',\n')}\n${end}]`;
	}
	const entries = Object.entries(value as Json);
	if (entries.length === 0) return '{}';
	const body = entries.map(
		([key, item]) => `${pad}${encodeString(key)}: ${encode(item, depth + 1)}`
	);
	return `{\n${body.join(',\n')}\n${end}}`;
}

function byName(a: Json, b: Json): number {
	const x = a.name as string;
	const y = b.name as string;
	return x < y ? -1 : x > y ? 1 : 0;
}

function lockObject(
	result: SolveResult,
	composerJson: object | string,
	options: WriteLockOptions
): Json {
	const root = parseComposerJson(composerJson);
	const config = isObject(root.config) ? root.config : {};
	const flags: Json = {};
	for (const name of Object.keys(result.stabilityFlags).sort()) {
		flags[name] = result.stabilityFlags[name];
	}
	const lock: Json = {
		_readme: README,
		'content-hash': contentHash(root),
		packages: result.packages.map((c) => lockSpec(c.raw)).sort(byName),
		'packages-dev': result.packagesDev.map((c) => lockSpec(c.raw)).sort(byName),
		aliases: result.aliases.map((a) => ({
			package: a.package,
			version: a.version,
			alias: a.alias,
			alias_normalized: a.aliasNormalized
		})),
		'minimum-stability': result.minimumStability,
		'stability-flags': flags,
		'prefer-stable': result.preferStable,
		'prefer-lowest': result.preferLowest,
		platform: platformLinks(root.require),
		'platform-dev': platformLinks(root['require-dev'])
	};
	if (isObject(config.platform) && Object.keys(config.platform).length > 0) {
		lock['platform-overrides'] = config.platform;
	}
	lock['plugin-api-version'] = options.pluginApiVersion;
	return lock;
}

/**
 * Writes the text of a composer.lock for a solve result: four-space JSON as PHP's `json_encode`
 * prints it for Composer, packages sorted by name, each written from its registry record.
 *
 * A relaxed result writes the same way: the package set is valid even when a declared constraint
 * was widened. {@link writeBuildsmithLock} also records the relaxations.
 */
export function writeLock(
	result: SolveResult,
	composerJson: object | string,
	options: WriteLockOptions
): string {
	return `${encode(lockObject(result, composerJson, options), 0)}\n`;
}

/**
 * Writes the `buildsmith.lock.json` text for a solve result. It holds the same lock fields a
 * composer.lock would, plus the relaxations that were applied.
 */
export function writeBuildsmithLock(
	result: SolveResult,
	composerJson: object | string,
	options: WriteLockOptions
): string {
	const lock = lockObject(result, composerJson, options);
	const sidecar: Json = {
		kind: 'buildsmith-derived-lock',
		derived: result.derived,
		relaxations: result.relaxations,
		missingExtensions: result.missingExtensions,
		missingPackages: result.missingPackages,
		lock
	};
	return `${encode(sidecar, 0)}\n`;
}
