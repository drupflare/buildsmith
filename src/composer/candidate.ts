import { BuildsmithError } from '../core/errors';
import type { Candidate } from './repository';
import { compareNormalized, isBranch, normalizeVersion } from './version';

type Json = Record<string, unknown>;
type Dist = NonNullable<Candidate['dist']>;

/**
 * Newest first by the normalized version, with repeated versions dropped. A candidate with no
 * version that parses sorts last. The sort keeps the input order where two versions have no order.
 */
export function orderCandidates(list: readonly Candidate[]): Candidate[] {
	const seen = new Set<string>();
	const unique: { candidate: Candidate; normalized: string | undefined }[] = [];
	for (const candidate of list) {
		if (seen.has(candidate.version)) continue;
		seen.add(candidate.version);
		unique.push({ candidate, normalized: normalizedOf(candidate) });
	}
	unique.sort((a, b) => newestFirst(a.normalized, b.normalized));
	return unique.map((item) => item.candidate);
}

/**
 * Builds a candidate from a registry record. `over` replaces the record's version or dist. Throws
 * `NetworkFailure` when the record has no version or a field that is not the shape Composer uses.
 */
export function candidateOf(
	name: string,
	record: Json,
	over: { version?: string; dist?: Dist } = {}
): Candidate {
	const version = over.version ?? record.version;
	if (typeof version !== 'string' || version === '') {
		throw malformed(`${name} has a version record without a version`);
	}
	const extra = plainObject(record.extra);
	const installer = extra['installer-name'];
	const dist = over.dist ?? distOf(record.dist);
	const source = sourceOf(record.source);
	const time = record.time;
	const abandoned = record.abandoned;
	return {
		name,
		version,
		type: typeof record.type === 'string' ? record.type : 'library',
		...(dist ? { dist } : {}),
		...(source ? { source } : {}),
		require: stringMap(name, record.require, 'require'),
		requireDev: stringMap(name, record['require-dev'], 'require-dev'),
		autoload: plainObject(record.autoload),
		bin: binList(record.bin),
		extra,
		...(typeof installer === 'string' && installer !== '' ? { installerName: installer } : {}),
		conflict: stringMap(name, record.conflict, 'conflict'),
		replace: stringMap(name, record.replace, 'replace'),
		provide: stringMap(name, record.provide, 'provide'),
		...(typeof time === 'string' ? { time } : {}),
		...(typeof abandoned === 'string' || abandoned === true ? { abandoned } : {}),
		// the lock writes raw, so an overridden version or dist has to land in it too
		raw:
			over.version === undefined && over.dist === undefined
				? record
				: { ...record, version, ...(dist ? { dist } : {}) }
	};
}

export function distOf(value: unknown): Dist | undefined {
	if (!isObject(value) || typeof value.type !== 'string' || typeof value.url !== 'string') {
		return undefined;
	}
	return {
		type: value.type,
		url: value.url,
		...(typeof value.reference === 'string' ? { reference: value.reference } : {}),
		...(typeof value.shasum === 'string' ? { shasum: value.shasum } : {})
	};
}

export function sourceOf(value: unknown): NonNullable<Candidate['source']> | undefined {
	if (
		!isObject(value) ||
		typeof value.type !== 'string' ||
		typeof value.url !== 'string' ||
		typeof value.reference !== 'string'
	) {
		return undefined;
	}
	return { type: value.type, url: value.url, reference: value.reference };
}

export function malformed(message: string): BuildsmithError {
	return new BuildsmithError('NetworkFailure', message, {
		stage: 'resolve',
		remedy: 'check the repository document'
	});
}

export function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function plainObject(value: unknown): Json {
	return isObject(value) ? value : {};
}

function normalizedOf(candidate: Candidate): string | undefined {
	const recorded = candidate.raw.version_normalized;
	if (typeof recorded === 'string') return recorded;
	try {
		return normalizeVersion(candidate.version);
	} catch {
		return undefined;
	}
}

/** Newest first. Two different dev- branches have no order, so they keep their input order. */
function newestFirst(a: string | undefined, b: string | undefined): number {
	if (a === undefined || b === undefined) {
		if (a === undefined && b === undefined) return 0;
		return a === undefined ? 1 : -1;
	}
	if (isBranch(a) && isBranch(b)) return 0;
	return compareNormalized(b, a);
}

// a minified list hands the same map object to every version that inherits it, so one copy serves
// them all; a solve holds thousands of versions under a Worker's memory limit
const maps = new WeakMap<object, Record<string, string>>();
const EMPTY: Record<string, string> = Object.freeze({});

function stringMap(name: string, value: unknown, field: string): Record<string, string> {
	if (value === undefined || value === null) return EMPTY;
	if (Array.isArray(value) && value.length === 0) return EMPTY;
	if (!isObject(value)) throw malformed(`${name} ${field} is not a map`);
	const held = maps.get(value);
	if (held) return held;
	const out: Record<string, string> = {};
	for (const [key, target] of Object.entries(value)) {
		if (typeof target !== 'string') throw malformed(`${name} ${field} ${key} is not a string`);
		out[key] = target;
	}
	maps.set(value, Object.freeze(out));
	return out;
}

function binList(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	return Array.isArray(value)
		? value.filter((path): path is string => typeof path === 'string')
		: [];
}
