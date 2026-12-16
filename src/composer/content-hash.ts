import { md5 } from '@noble/hashes/legacy.js';
import { BuildsmithError } from '../core/errors';
import { toHex } from '../core/hash';
import type { ParsedLock } from './lock';

// Composer/Package/Locker.php in composer 2.9.8: getContentHash() and its $relevantKeys.
const RELEVANT_KEYS = [
	'name',
	'version',
	'require',
	'require-dev',
	'conflict',
	'replace',
	'provide',
	'minimum-stability',
	'prefer-stable',
	'repositories',
	'extra'
];

type Json = Record<string, unknown>;

function isJsonObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPresent(value: unknown): boolean {
	return value !== undefined && value !== null;
}

/**
 * The md5 Composer stores as `content-hash` for a composer.json. It hashes the relevant keys
 * (plus `config.platform` and `config.policy` when set), sorted, encoded as PHP's `json_encode`
 * does with no flags. Throws `LockMismatch` when the input is not a JSON object.
 *
 * Known ceiling: JavaScript numbers do not keep the difference between `1` and `1.0`, so a
 * composer.json with a float written as `1.0` hashes differently. That fails toward "not fresh".
 */
export function contentHash(composerJson: object | string): string {
	const content = parseObject(composerJson);

	const relevant: Json = {};
	for (const key of RELEVANT_KEYS) {
		if (Object.hasOwn(content, key)) relevant[key] = content[key];
	}

	const config = content.config;
	if (isJsonObject(config)) {
		const picked: Json = {};
		if (isPresent(config.platform)) picked.platform = config.platform;
		if (isPresent(config.policy)) picked.policy = config.policy;
		if (Object.keys(picked).length > 0) relevant.config = picked;
	}

	const sorted: Json = {};
	for (const key of Object.keys(relevant).sort()) sorted[key] = relevant[key];

	return toHex(md5(new TextEncoder().encode(encodePhp(sorted))));
}

/** Whether the lock was written for this composer.json, judged by content-hash. */
export function isLockFresh(
	composerJson: object | string,
	lock: Pick<ParsedLock, 'contentHash'>
): { fresh: boolean; expected: string; actual: string } {
	const expected = contentHash(composerJson);
	return { fresh: expected === lock.contentHash, expected, actual: lock.contentHash };
}

function parseObject(composerJson: object | string): Json {
	let value: unknown = composerJson;
	if (typeof composerJson === 'string') {
		try {
			value = JSON.parse(composerJson);
		} catch (cause) {
			throw new BuildsmithError('LockMismatch', 'composer.json is not valid JSON', {
				stage: 'inspect',
				remedy: 'Fix the JSON syntax in composer.json, then check the lock again.',
				cause
			});
		}
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new BuildsmithError('LockMismatch', 'composer.json must be a JSON object', {
			stage: 'inspect',
			remedy: 'Fix composer.json so its top level is an object.'
		});
	}
	return value as Json;
}

// PHP decodes a JSON object as an array, so an empty object encodes as [] and an object whose keys
// are 0..n-1 in order encodes as a list.
function encodePhp(value: unknown): string {
	if (value === null || value === undefined) return 'null';
	if (typeof value === 'boolean' || typeof value === 'number') return String(value);
	if (typeof value === 'string') return encodeString(value);
	if (Array.isArray(value)) return `[${value.map(encodePhp).join(',')}]`;
	const entries = Object.entries(value as Json);
	if (entries.every(([key], i) => key === String(i))) {
		return `[${entries.map(([, item]) => encodePhp(item)).join(',')}]`;
	}
	return `{${entries.map(([key, item]) => `${encodeString(key)}:${encodePhp(item)}`).join(',')}}`;
}

// json_encode with flags 0: slashes escaped, non-ASCII as lowercase \u escapes (surrogate pairs
// included), DEL left raw.
function encodeString(text: string): string {
	let out = '"';
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		const char = text[i] as string;
		if (char === '"') out += '\\"';
		else if (char === '\\') out += '\\\\';
		else if (char === '/') out += '\\/';
		else if (char === '\b') out += '\\b';
		else if (char === '\f') out += '\\f';
		else if (char === '\n') out += '\\n';
		else if (char === '\r') out += '\\r';
		else if (char === '\t') out += '\\t';
		else if (code < 0x20 || code >= 0x80) out += `\\u${code.toString(16).padStart(4, '0')}`;
		else out += char;
	}
	return `${out}"`;
}
