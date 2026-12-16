/**
 * Composer version constraints: a parser for the full grammar and a matcher for normalized versions.
 *
 * `parseConstraint` ports `VersionParser::parseConstraints` from `composer/semver` 3.x: caret, tilde,
 * wildcards, hyphen ranges, comparators, `dev-` branches, `as` aliases, `@stability` flags, AND by
 * space or comma, and OR by `|` or `||`. `satisfies` is the three-valued entry point. It answers
 * `unknown` only when the input cannot be read as a version or a constraint.
 * @module
 */
import { BuildsmithError } from '../core/errors';
import {
	boundAbove,
	isBranch,
	normalizeVersion,
	phpVersionCompare,
	stabilityOf,
	type Bound,
	type VersionOperator
} from './version';

export { compareVersions, parseVersion, type ParsedVersion } from '../utils/version';

/** A constraint verdict; `unknown` means the input could not be decided. */
export type Satisfaction = 'yes' | 'no' | 'unknown';

interface Leaf {
	op: VersionOperator;
	version: string;
}

// Composer's Bound::zero() and Bound::positiveInfinity(), as PHP_INT_MAX.'.0.0.0'.
const ZERO: Bound = { version: '0.0.0.0-dev', inclusive: true };
const POSITIVE_INFINITY: Bound = { version: '9223372036854775807.0.0.0', inclusive: false };

// VersionParser::$modifierRegex; its groups are numbered 5 (name), 6 (number), 7 (dev) in a
// version pattern below.
const MODIFIER = '[._-]?(?:(stable|beta|b|RC|alpha|a|patch|pl|p)((?:[.-]?\\d+)*)?)?([.-]?dev)?';
const VERSION = `v?(\\d+)(?:\\.(\\d+))?(?:\\.(\\d+))?(?:\\.(\\d+))?(?:${MODIFIER}|\\.([xX*][.-]?dev))(?:\\+[^\\s]+)?`;
const TILDE = new RegExp(`^~>?${VERSION}$`, 'i');
const CARET = new RegExp(`^\\^${VERSION}$`, 'i');
const X_RANGE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.[xX*])+$/;
const HYPHEN = new RegExp(`^(${VERSION}) +- +(${VERSION})$`, 'i');
const COMPARATOR = /^(<>|!=|>=?|<=?|==?)?\s*(.*)/;
const STABILITY_FLAG = /^([^,\s]*?)@(stable|RC|beta|alpha|dev)$/i;
const ALIAS = /^([^,\s]+) +as +([^,\s]+)$/;
const REFERENCE = /^(dev-[^,\s@]+?|[^,\s@]+?\.x-dev)#.+$/i;
const MATCH_ALL = /^(v)?[xX*](\.[xX*])*$/i;
const TRAILING_MODIFIER = new RegExp(`-${MODIFIER}$`);

type Match = (string | undefined)[];

function refuse(text: string, detail?: string): BuildsmithError {
	return new BuildsmithError(
		'UnsupportedFeature',
		`Could not parse version constraint ${text}${detail ? `: ${detail}` : ''}`,
		{
			stage: 'resolve',
			remedy: 'Write the constraint in Composer syntax, or resolve it by hand.'
		}
	);
}

function present(value: string | undefined): boolean {
	return value !== undefined && value !== '';
}

function normalizeOrRefuse(text: string): string {
	try {
		return normalizeVersion(text);
	} catch (cause) {
		throw refuse(text, cause instanceof Error ? cause.message : undefined);
	}
}

/**
 * `VersionParser::manipulateVersionString`: keeps the segments before `position`, pads the ones
 * after it with zero, and adds `increment` to the segment at `position`.
 */
function manipulate(match: Match, position: number, increment = 0): string {
	const parts: string[] = [];
	for (let i = 1; i <= 4; i++) {
		if (i > position) parts[i] = '0';
		else if (i === position && increment) parts[i] = String(Number(match[i] ?? 0) + increment);
		else parts[i] = match[i] ?? '0';
	}
	return `${parts[1]}.${parts[2]}.${parts[3]}.${parts[4]}`;
}

function tildeLeaves(text: string, match: Match): Leaf[] {
	if (text.startsWith('~>')) {
		throw refuse(text, 'Invalid operator "~>", you probably meant to use the "~" operator');
	}
	let position = 1;
	if (present(match[4])) position = 4;
	else if (present(match[3])) position = 3;
	else if (present(match[2])) position = 2;
	if (present(match[8])) position++;

	const stabilitySuffix =
		!present(match[5]) && !present(match[7]) && !present(match[8]) ? '-dev' : '';
	const low = normalizeOrRefuse(text.slice(1) + stabilitySuffix);
	const high = manipulate(match, Math.max(1, position - 1), 1) + '-dev';
	return [
		{ op: '>=', version: low },
		{ op: '<', version: high }
	];
}

function caretLeaves(text: string, match: Match): Leaf[] {
	let position: number;
	if (match[1] !== '0' || !present(match[2])) position = 1;
	else if (match[2] !== '0' || !present(match[3])) position = 2;
	else position = 3;

	const stabilitySuffix =
		!present(match[5]) && !present(match[7]) && !present(match[8]) ? '-dev' : '';
	const low = normalizeOrRefuse(text.slice(1) + stabilitySuffix);
	return [
		{ op: '>=', version: low },
		{ op: '<', version: manipulate(match, position, 1) + '-dev' }
	];
}

function xRangeLeaves(match: Match): Leaf[] {
	let position = 1;
	if (present(match[3])) position = 3;
	else if (present(match[2])) position = 2;
	const low = manipulate(match, position) + '-dev';
	const high = manipulate(match, position, 1) + '-dev';
	if (low === '0.0.0.0-dev') return [{ op: '<', version: high }];
	return [
		{ op: '>=', version: low },
		{ op: '<', version: high }
	];
}

function hyphenLeaves(match: Match): Leaf[] {
	// from occupies groups 1 to 9, to occupies groups 10 to 18 (see VERSION)
	const from = match[1] as string;
	const to = match[10] as string;
	const lowStability = !present(match[6]) && !present(match[8]) && !present(match[9]);
	const lower: Leaf = {
		op: '>=',
		version: normalizeOrRefuse(from) + (lowStability ? '-dev' : '')
	};

	const bothPresent = present(match[12]) && present(match[13]);
	if (bothPresent || present(match[15]) || present(match[17]) || present(match[18])) {
		return [lower, { op: '<=', version: normalizeOrRefuse(to) }];
	}
	normalizeOrRefuse(to);
	const position = present(match[12]) ? 2 : 1;
	const high = manipulate([undefined, match[11], match[12], match[13], match[14]], position, 1);
	return [lower, { op: '<', version: `${high}-dev` }];
}

/** One comparator, a range, or a match-all, from a single clause. Empty means match-all. */
function parseClause(input: string): Leaf[] {
	let text = input;
	const alias = ALIAS.exec(text);
	if (alias) text = alias[1] as string;

	let stability: string | undefined;
	const flag = STABILITY_FLAG.exec(text);
	if (flag) {
		text = flag[1] !== '' ? (flag[1] as string) : '*';
		if (flag[2] !== 'stable') stability = flag[2];
	}

	const reference = REFERENCE.exec(text);
	if (reference) text = reference[1] as string;

	const all = MATCH_ALL.exec(text);
	if (all) return all[1] || all[2] ? [{ op: '>=', version: '0.0.0.0-dev' }] : [];

	const tilde = TILDE.exec(text);
	if (tilde) return tildeLeaves(text, tilde as Match);

	const caret = CARET.exec(text);
	if (caret) return caretLeaves(text, caret as Match);

	const xRange = X_RANGE.exec(text);
	if (xRange) return xRangeLeaves(xRange as Match);

	const hyphen = HYPHEN.exec(text);
	if (hyphen) return hyphenLeaves(hyphen as Match);

	return comparatorLeaves(text, stability);
}

function comparatorLeaves(text: string, stability: string | undefined): Leaf[] {
	const match = COMPARATOR.exec(text);
	const rest = match?.[2] ?? '';
	const rawOp = match?.[1] || '=';

	let version: string;
	try {
		version = normalizeVersion(rest);
	} catch (cause) {
		// a branch written as `name-dev` is the same as `dev-name`
		if (rest.endsWith('-dev') && /^[0-9a-zA-Z\-./]+$/.test(rest)) {
			version = normalizeOrRefuse(`dev-${rest.slice(0, -4)}`);
		} else {
			throw refuse(text, cause instanceof Error ? cause.message : undefined);
		}
	}

	if (rawOp !== '==' && rawOp !== '=' && stability && stabilityOf(version) === 'stable') {
		version += `-${stability}`;
	} else if ((rawOp === '<' || rawOp === '>=') && !TRAILING_MODIFIER.test(rest.toLowerCase())) {
		if (!rest.startsWith('dev-')) version += '-dev';
	}

	return [{ op: operatorOf(rawOp), version }];
}

function operatorOf(raw: string): VersionOperator {
	switch (raw) {
		case '=':
		case '==':
			return '==';
		case '<>':
		case '!=':
			return '!=';
		default:
			return raw as VersionOperator;
	}
}

function leafBounds(leaf: Leaf): { lower: Bound; upper: Bound } {
	const { op, version } = leaf;
	if (isBranch(version) || op === '!=') return { lower: ZERO, upper: POSITIVE_INFINITY };
	switch (op) {
		case '==':
			return { lower: { version, inclusive: true }, upper: { version, inclusive: true } };
		case '<':
			return { lower: ZERO, upper: { version, inclusive: false } };
		case '<=':
			return { lower: ZERO, upper: { version, inclusive: true } };
		case '>':
			return { lower: { version, inclusive: false }, upper: POSITIVE_INFINITY };
		case '>=':
			return { lower: { version, inclusive: true }, upper: POSITIVE_INFINITY };
	}
}

/** Whether a normalized version matches one comparator, as Composer's `Constraint::matchSpecific` does. */
function matchesLeaf(version: string, leaf: Leaf): boolean {
	const { op, version: target } = leaf;
	const branchOrPhp = (a: string, b: string, o: VersionOperator): boolean => {
		const aBranch = isBranch(a);
		const bBranch = isBranch(b);
		if (o === '!=' && (aBranch || bBranch)) return a !== b;
		if (aBranch && bBranch) return o === '==' && a === b;
		if (aBranch || bBranch) return false;
		const compare = phpVersionCompare(a, b);
		switch (o) {
			case '==':
				return compare === 0;
			case '!=':
				return compare !== 0;
			case '<':
				return compare < 0;
			case '<=':
				return compare <= 0;
			case '>':
				return compare > 0;
			case '>=':
				return compare >= 0;
		}
	};
	return branchOrPhp(version, target, op);
}

/**
 * A parsed Composer constraint: OR of AND groups. An empty AND group matches every version, which
 * is what `*` and `x` parse to.
 */
export class Constraint {
	readonly #groups: readonly (readonly Leaf[])[];
	readonly #text: string;

	/** @internal */
	constructor(groups: readonly (readonly Leaf[])[], text: string) {
		this.#groups = groups;
		this.#text = text;
	}

	/**
	 * Whether a normalized version (from `normalizeVersion`) satisfies this constraint. A dev branch
	 * satisfies only the same branch name.
	 *
	 * @param version - A normalized version such as `1.2.3.0`.
	 */
	satisfiedBy(version: string): boolean {
		return this.#groups.some((group) => group.every((leaf) => matchesLeaf(version, leaf)));
	}

	/** The lowest version the constraint can admit, as Composer's `getLowerBound` reports it. */
	lowerBound(): Bound {
		return this.#extent().lower;
	}

	/** The highest version the constraint can admit, as Composer's `getUpperBound` reports it. */
	upperBound(): Bound {
		return this.#extent().upper;
	}

	/** The constraint as written. */
	toString(): string {
		return this.#text;
	}

	#extent(): { lower: Bound; upper: Bound } {
		let lower: Bound | undefined;
		let upper: Bound | undefined;
		for (const group of this.#groups) {
			const extent = groupExtent(group);
			if (lower === undefined || upper === undefined) {
				lower = extent.lower;
				upper = extent.upper;
				continue;
			}
			if (boundAbove(extent.lower, lower, '<')) lower = extent.lower;
			if (boundAbove(extent.upper, upper, '>')) upper = extent.upper;
		}
		return { lower: lower ?? ZERO, upper: upper ?? POSITIVE_INFINITY };
	}
}

/** The bounds of one AND group: the highest lower bound and the lowest upper bound. */
function groupExtent(group: readonly Leaf[]): { lower: Bound; upper: Bound } {
	if (group.length === 0) return { lower: ZERO, upper: POSITIVE_INFINITY };
	let lower: Bound | undefined;
	let upper: Bound | undefined;
	for (const leaf of group) {
		const bounds = leafBounds(leaf);
		if (lower === undefined || upper === undefined) {
			lower = bounds.lower;
			upper = bounds.upper;
			continue;
		}
		if (boundAbove(bounds.lower, lower, '>')) lower = bounds.lower;
		if (boundAbove(bounds.upper, upper, '<')) upper = bounds.upper;
	}
	return { lower: lower as Bound, upper: upper as Bound };
}

/**
 * Parses a Composer version constraint. Port of `VersionParser::parseConstraints`.
 *
 * @param text - A constraint such as `^1.2 || ~3.0`, `>=1.0 <2.0`, `dev-main as 1.0.0`, or `1.0 - 2.0`.
 * @returns The parsed constraint.
 * @throws {BuildsmithError} `UnsupportedFeature` for syntax outside the grammar.
 */
export function parseConstraint(text: string): Constraint {
	const groups: Leaf[][] = [];
	for (const part of text.trim().split(/\s*\|\|?\s*/)) {
		const clauses = part.split(/(?<!^|as|[=>< ,]) *(?<!-)[, ](?!-) *(?!,|as|$)/);
		const leaves: Leaf[] = [];
		for (const clause of clauses) leaves.push(...parseClause(clause));
		groups.push(leaves);
	}
	return new Constraint(groups, text);
}

/**
 * Whether `version` satisfies a Composer `constraint`.
 *
 * `unknown` means the version or the constraint is outside the grammar, or the installed version is
 * a dev- branch. A branch has no version number, and its lock alias decides what it matches.
 *
 * @param rawVersion - The version to check, as a lock or package writes it.
 * @param constraint - A Composer constraint expression.
 * @returns `yes` or `no` when the grammar decides, otherwise `unknown`.
 * @since 1.0.0
 */
export function satisfies(rawVersion: string, constraint: string): Satisfaction {
	const text = String(constraint ?? '').trim();
	if (text === '') return 'unknown';
	let version: string;
	try {
		version = normalizeVersion(rawVersion);
	} catch {
		return 'unknown';
	}
	if (isBranch(version)) return 'unknown';
	let parsed: Constraint;
	try {
		parsed = parseConstraint(text);
	} catch {
		return 'unknown';
	}
	return parsed.satisfiedBy(version) ? 'yes' : 'no';
}
