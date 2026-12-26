/**
 * Composer's version grammar: normalization to four numeric segments, stability, and ordering.
 *
 * Ported from `composer/semver` 3.x (`src/VersionParser.php`, `src/Comparator.php`) and from PHP's
 * `version_compare`, which Composer's constraint matcher calls. The oracle copy of both is in the
 * corpus tree under `vendor/composer/semver/src`.
 * @module
 */
import { BuildsmithError } from '../core/errors';

// VersionParser::$modifierRegex; the numbered groups are 5 (name), 6 (number suffix), 7 (dev).
const MODIFIER = '[._-]?(?:(stable|beta|b|RC|alpha|a|patch|pl|p)((?:[.-]?\\d+)*)?)?([.-]?dev)?';
const CLASSIC = new RegExp(`^v?(\\d{1,5})(\\.\\d+)?(\\.\\d+)?(\\.\\d+)?${MODIFIER}$`, 'i');
const DATED = new RegExp(
	`^v?(\\d{4}(?:[.:-]?\\d{2}){1,6}(?:[.:-]?\\d{1,3}){0,2})${MODIFIER}$`,
	'i'
);
const BRANCH_NUMERIC = /^v?(\d+)(\.(?:\d+|[xX*]))?(\.(?:\d+|[xX*]))?(\.(?:\d+|[xX*]))?$/i;
const DEV_SUFFIX = /(.*?)[.-]?dev$/i;

/** Comparison operators Composer's matcher evaluates. */
export type VersionOperator = '==' | '!=' | '<' | '<=' | '>' | '>=';

/** One end of a version range. An infinite end uses Composer's sentinel version. */
export interface Bound {
	version: string;
	inclusive: boolean;
}

/**
 * Whether bound `a` is above `b` (op `>`) or below it (op `<`), as Composer's `Bound::compareTo`.
 */
export function boundAbove(a: Bound, b: Bound, op: '<' | '>'): boolean {
	if (a.version === b.version && a.inclusive === b.inclusive) return false;
	const compare = phpVersionCompare(a.version, b.version);
	if (compare !== 0) return (op === '>' ? 1 : -1) === compare;
	return op === '>' ? b.inclusive : !b.inclusive;
}

/** The stability Composer assigns to a version. */
export type Stability = 'dev' | 'alpha' | 'beta' | 'RC' | 'stable';

function expandStability(stability: string): string {
	const lower = stability.toLowerCase();
	switch (lower) {
		case 'a':
			return 'alpha';
		case 'b':
			return 'beta';
		case 'p':
		case 'pl':
			return 'patch';
		case 'rc':
			return 'RC';
		default:
			return lower;
	}
}

function refuse(raw: string): BuildsmithError {
	return new BuildsmithError('UnsupportedFeature', `Invalid version string "${raw}"`, {
		stage: 'resolve',
		remedy: 'Use a numeric version, a dev- branch, or an x-dev branch alias.'
	});
}

/** Whether a normalized version names a branch (`dev-main`). */
export function isBranch(version: string): boolean {
	return version.startsWith('dev-');
}

/**
 * Composer's `VersionParser::normalizeBranch`: `1.x` becomes `1.9999999.9999999.9999999-dev`, any
 * other name becomes `dev-<name>`.
 */
export function normalizeBranch(name: string): string {
	const trimmed = name.trim();
	const match = BRANCH_NUMERIC.exec(trimmed);
	if (match) {
		let version = '';
		for (let i = 1; i < 5; i++) {
			const part = match[i];
			version += part === undefined ? '.x' : part.replace(/[*X]/g, 'x');
		}
		return version.replaceAll('x', '9999999') + '-dev';
	}
	return `dev-${trimmed}`;
}

/** Normalizes one Composer version, or returns undefined when the grammar does not match. */
function tryNormalize(raw: string): string | undefined {
	let version = raw.trim();

	const alias = /^([^,\s]+) +as +([^,\s]+)$/.exec(version);
	if (alias) version = alias[1] as string;

	const flag = /@(?:stable|RC|beta|alpha|dev)$/i.exec(version);
	if (flag) version = version.slice(0, version.length - flag[0].length);

	if (['master', 'trunk', 'default'].includes(version)) version = `dev-${version}`;

	if (/^dev-/i.test(version)) return `dev-${version.slice(4)}`;

	const build = /^([^,\s+]+)\+\S+$/.exec(version);
	if (build) version = build[1] as string;

	let match = CLASSIC.exec(version);
	let index = 5;
	if (match) {
		version = match[1]! + (match[2] || '.0') + (match[3] || '.0') + (match[4] || '.0');
	} else {
		match = DATED.exec(version);
		index = 2;
		if (!match) return normalizeDevBranch(version);
		version = match[1]!.replace(/\D/g, '.');
	}

	const name = match[index] ?? '';
	if (name !== '') {
		if (name === 'stable') return version;
		const suffix = match[index + 1] ?? '';
		version += `-${expandStability(name)}${suffix === '' ? '' : suffix.replace(/^[.-]+/, '')}`;
	}
	if (match[index + 2]) version += '-dev';
	return version;
}

/** The `(.*?)[.-]?dev` branch rule at the end of `VersionParser::normalize`. */
function normalizeDevBranch(version: string): string | undefined {
	const match = DEV_SUFFIX.exec(version);
	if (!match) return undefined;
	const normalized = normalizeBranch(match[1] as string);
	return normalized.includes('dev-') ? undefined : normalized;
}

/**
 * Normalizes a Composer version the way `VersionParser::normalize` does: `v1.3.3` becomes
 * `1.3.3.0`, `1.2` becomes `1.2.0.0`, `1.x-dev` becomes `1.9999999.9999999.9999999-dev`, and
 * `dev-main` stays `dev-main`. Aliases and `@stability` flags are dropped.
 *
 * @param raw - A version as a package or lock file writes it.
 * @returns The normalized version.
 * @throws {BuildsmithError} `UnsupportedFeature` when the grammar does not match.
 */
export function normalizeVersion(raw: string): string {
	const version = tryNormalize(raw);
	if (version === undefined) throw refuse(raw);
	return version;
}

/**
 * The stability of a version, as `VersionParser::parseStability` reports it. A `#reference`
 * suffix is ignored.
 *
 * @param version - A raw or normalized version.
 * @returns `dev`, `alpha`, `beta`, `RC`, or `stable`.
 */
export function stabilityOf(version: string): Stability {
	const bare = version.replace(/#.+$/, '');
	if (bare.startsWith('dev-') || bare.endsWith('-dev')) return 'dev';
	const match = new RegExp(`${MODIFIER}(?:\\+.*)?$`, 'i').exec(bare.toLowerCase());
	if (match?.[3]) return 'dev';
	const name = match?.[1] ?? '';
	if (name === 'beta' || name === 'b') return 'beta';
	if (name === 'alpha' || name === 'a') return 'alpha';
	if (name === 'rc') return 'RC';
	return 'stable';
}

// PHP's version_compare special forms, in order. An unknown form ranks -1.
const SPECIAL_FORMS: readonly (readonly [string, number])[] = [
	['dev', 0],
	['alpha', 1],
	['a', 1],
	['beta', 2],
	['b', 2],
	['RC', 3],
	['rc', 3],
	['#', 4],
	['pl', 5],
	['p', 5]
];

function specialOrder(form: string): number {
	for (const [name, order] of SPECIAL_FORMS) if (form.startsWith(name)) return order;
	return -1;
}

function compareSpecial(a: string, b: string): number {
	const x = specialOrder(a);
	const y = specialOrder(b);
	return x === y ? 0 : x < y ? -1 : 1;
}

/** PHP's canonicalization: `-_+` become dots, and digit runs are split from letters. */
function canonicalize(version: string): string {
	if (version === '') return '';
	const isDigit = (c: string) => c >= '0' && c <= '9';
	const isAlnum = (c: string) => isDigit(c) || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
	const isSeparator = (c: string) => c === '-' || c === '_' || c === '+';
	const isDig = (c: string) => isDigit(c) && c !== '.';
	const isNdig = (c: string) => !isDigit(c) && c !== '.';
	let out = version[0] as string;
	let previous = out;
	for (let i = 1; i < version.length; i++) {
		const c = version[i] as string;
		const last = out[out.length - 1];
		if (isSeparator(c)) {
			if (last !== '.') out += '.';
		} else if ((isNdig(previous) && isDig(c)) || (isDig(previous) && isNdig(c))) {
			if (last !== '.') out += '.';
			out += c;
		} else if (!isAlnum(c)) {
			if (last !== '.') out += '.';
		} else {
			out += c;
		}
		previous = c;
	}
	return out;
}

function leadingNumber(segment: string): bigint {
	return BigInt(/^\d+/.exec(segment)?.[0] ?? '0');
}

// a solve compares the same few thousand versions millions of times
const segments = new Map<string, string[]>();

function segmentsOf(version: string): string[] {
	let parts = segments.get(version);
	if (!parts) {
		parts = (version[0] === '#' ? version : canonicalize(version)).split('.');
		if (segments.size >= 50_000) segments.clear();
		segments.set(version, parts);
	}
	return parts;
}

/** PHP's `version_compare` without an operator: -1, 0 or 1. */
export function phpVersionCompare(a: string, b: string): number {
	if (a === '' || b === '') {
		if (a === '' && b === '') return 0;
		return a !== '' ? 1 : -1;
	}
	const left = segmentsOf(a);
	const right = segmentsOf(b);
	for (let i = 0; i < Math.min(left.length, right.length); i++) {
		const p = left[i] as string;
		const q = right[i] as string;
		const digitP = /^\d/.test(p);
		const digitQ = /^\d/.test(q);
		let compare: number;
		if (digitP && digitQ) {
			const l = leadingNumber(p);
			const r = leadingNumber(q);
			compare = l === r ? 0 : l < r ? -1 : 1;
		} else if (!digitP && !digitQ) {
			compare = compareSpecial(p, q);
		} else if (digitP) {
			compare = compareSpecial('#N#', q);
		} else {
			compare = compareSpecial(p, '#N#');
		}
		if (compare !== 0) return compare;
	}
	if (left.length > right.length) {
		const rest = left.slice(right.length);
		return /^\d/.test(rest[0] as string) ? 1 : phpVersionCompare(rest.join('.'), '#N#');
	}
	if (right.length > left.length) {
		const rest = right.slice(left.length);
		return /^\d/.test(rest[0] as string) ? -1 : phpVersionCompare('#N#', rest.join('.'));
	}
	return 0;
}

/**
 * Orders two normalized versions the way Composer's `Comparator` does. A branch sorts below
 * every numeric version. Two different branches have no order, so they throw.
 *
 * @param a - A normalized version.
 * @param b - A normalized version.
 * @returns -1, 0 or 1.
 * @throws {BuildsmithError} `UnsupportedFeature` for two different dev- branches.
 */
export function compareNormalized(a: string, b: string): number {
	if (isBranch(a) && isBranch(b)) {
		if (a === b) return 0;
		throw new BuildsmithError('UnsupportedFeature', `Branches ${a} and ${b} have no order`, {
			stage: 'resolve',
			remedy: 'Compare a branch only with itself or with a numeric version.'
		});
	}
	return phpVersionCompare(a, b);
}
