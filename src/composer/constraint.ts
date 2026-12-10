/**
 * The subset of Composer version constraints this runtime can decide, and an explicit refusal for
 * the rest.
 *
 * Supported: exact, `^`, `~`, `>=` `>` `<=` `<` `!=` `=`, wildcards, AND (space or comma), OR
 * (`||`). Anything else (`as` aliases, `dev-` branches, inline stability flags) is `unknown`.
 * @module
 */

/** A constraint verdict; `unknown` means the input is outside the supported subset. */
export type Satisfaction = 'yes' | 'no' | 'unknown';

import { compareVersions, parseVersion, type ParsedVersion } from '../utils/version';
export { compareVersions, parseVersion, type ParsedVersion } from '../utils/version';

/** the exclusive upper bound `^` implies: bump the left-most non-zero segment */
function caretCeiling(v: ParsedVersion): number[] {
	const parts = [...v.parts];
	const at = parts.findIndex((n) => n > 0);
	if (at === -1) {
		// ^0 or ^0.0: nothing non-zero to pin, so the ceiling is the last stated segment + 1
		const last = Math.max(0, parts.length - 1);
		parts[last] = (parts[last] ?? 0) + 1;
		return parts;
	}
	// Composer pins the left-most non-zero digit (npm agrees for x>=1, diverges for 0.x), so ^0.3
	// allows <0.4 and not <1.0
	return parts.slice(0, at + 1).map((n, i) => (i === at ? n + 1 : n));
}

/** the exclusive upper bound `~` implies: bump the last stated segment, dropping one level */
function tildeCeiling(v: ParsedVersion): number[] {
	const parts = [...v.parts];
	if (parts.length === 1) {
		// ~1 means >=1 <2, same as ^1
		return [(parts[0] ?? 0) + 1];
	}
	const at = parts.length - 2;
	return parts.slice(0, at + 1).map((n, i) => (i === at ? n + 1 : n));
}

function lt(a: ParsedVersion, bound: number[]): boolean {
	return compareVersions(a, { parts: bound, stability: '' }) < 0;
}

/** one clause of a constraint, already split on AND/OR */
function satisfiesClause(version: ParsedVersion, clause: string): Satisfaction {
	const c = clause.trim();
	if (c === '' || c === '*') return 'yes';

	// wildcards: 1.2.* means >=1.2.0 <1.3.0
	const wildcard = /^(\d+(?:\.\d+)*)\.\*$/.exec(c);
	if (wildcard) {
		const base = parseVersion(wildcard[1] as string);
		if (!base) return 'unknown';
		if (compareVersions(version, base) < 0) return 'no';
		const ceiling = [...base.parts];
		ceiling[ceiling.length - 1] = (ceiling[ceiling.length - 1] ?? 0) + 1;
		return lt(version, ceiling) ? 'yes' : 'no';
	}

	const operator = /^(\^|~|>=|<=|!=|>|<|=)?\s*(.+)$/.exec(c);
	if (!operator) return 'unknown';
	const op = operator[1] ?? '=';
	const target = parseVersion(operator[2] as string);
	// a dev-branch or otherwise unparseable target is not judged
	if (!target) return 'unknown';

	switch (op) {
		case '^':
			if (compareVersions(version, target) < 0) return 'no';
			return lt(version, caretCeiling(target)) ? 'yes' : 'no';
		case '~':
			if (compareVersions(version, target) < 0) return 'no';
			return lt(version, tildeCeiling(target)) ? 'yes' : 'no';
		case '>=':
			return compareVersions(version, target) >= 0 ? 'yes' : 'no';
		case '>':
			return compareVersions(version, target) > 0 ? 'yes' : 'no';
		case '<=':
			return compareVersions(version, target) <= 0 ? 'yes' : 'no';
		case '<':
			return compareVersions(version, target) < 0 ? 'yes' : 'no';
		case '!=':
			return compareVersions(version, target) !== 0 ? 'yes' : 'no';
		case '=':
			return compareVersions(version, target) === 0 ? 'yes' : 'no';
		default:
			return 'unknown';
	}
}

/**
 * Whether `version` satisfies a Composer `constraint`.
 *
 * AND takes precedence over OR. An `unknown` clause makes its AND group
 * `unknown` (it could have excluded the version; the conservative answer asks a human).
 * This checks a subset of Composer syntax and is not a full dependency solver.
 *
 * @param rawVersion - The version to check.
 * @param constraint - A Composer constraint expression.
 * @returns Whether the supported expression matches, or `unknown` if it cannot be decided.
 * @since 1.0.0
 */
export function satisfies(rawVersion: string, constraint: string): Satisfaction {
	const version = parseVersion(rawVersion);
	if (!version) return 'unknown';
	const text = String(constraint ?? '').trim();
	if (text === '') return 'unknown';

	let sawUnknown = false;
	for (const group of text.split(/\|\|?/)) {
		// per group: an `as` alias in one OR branch must not stop the other from answering
		if (/\bas\b|@(dev|alpha|beta|rc|stable)/i.test(group)) {
			sawUnknown = true;
			continue;
		}
		let groupResult: Satisfaction = 'yes';
		// split on every separator, then re-join a bare operator with what follows it
		// (`>= 1.0 < 2.0` is two clauses)
		const tokens = group
			.split(/[,\s]+/)
			.map((t) => t.trim())
			.filter((t) => t !== '');
		const clauses: string[] = [];
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i] as string;
			if (/^(\^|~|>=|<=|!=|>|<|=)$/.test(token) && i + 1 < tokens.length) {
				clauses.push(token + (tokens[i + 1] as string));
				i++;
				continue;
			}
			clauses.push(token);
		}
		if (clauses.length === 0) continue;
		for (const clause of clauses) {
			const result = satisfiesClause(version, clause);
			if (result === 'no') {
				groupResult = 'no';
				break;
			}
			if (result === 'unknown') groupResult = 'unknown';
		}
		if (groupResult === 'yes') return 'yes';
		if (groupResult === 'unknown') sawUnknown = true;
	}
	return sawUnknown ? 'unknown' : 'no';
}
