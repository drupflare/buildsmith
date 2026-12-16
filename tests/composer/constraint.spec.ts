import { compareVersions, parseVersion, satisfies } from '@drupflare/buildsmith/composer';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseConstraint } from '../../src/composer/constraint';
import { parseLock } from '../../src/composer/lock';
import { normalizeVersion } from '../../src/composer/version';

const here = dirname(fileURLToPath(import.meta.url));
const oracle = join(here, '../../../corpus-native/varbase/site');

interface GrammarCase {
	c: string;
	v: string[];
	lo?: [string, boolean];
	hi?: [string, boolean];
	sat?: number[];
	err?: boolean;
}

// Verdicts and bounds from Composer 2.9.8's VersionParser and Constraint classes.
const grammarCases = JSON.parse(
	readFileSync(join(here, 'fixtures/constraint-composer.json'), 'utf8')
) as GrammarCase[];

describe('parsing, including the forms a lock file actually mixes', () => {
	it('strips a v prefix, because Composer treats v1.2.3 and 1.2.3 as one version', () => {
		expect(parseVersion('v1.2.3')?.parts).toEqual([1, 2, 3]);
		expect(parseVersion('1.2.3')?.parts).toEqual([1, 2, 3]);
	});

	it('keeps a stability suffix separately', () => {
		expect(parseVersion('1.2.3-beta2')?.stability).toBe('-beta2');
		expect(parseVersion('1.2.3')?.stability).toBe('');
	});

	it('refuses a dev branch, which has no numeric ordering at all', () => {
		// judging `dev-main` against `^1.0` would be inventing an order; the caller must ask a human
		expect(parseVersion('dev-main')).toBeUndefined();
		expect(parseVersion('1.x-dev')).toBeUndefined();
	});

	it('refuses junk rather than parsing it as 0', () => {
		for (const raw of ['', '   ', 'latest', 'not-a-version']) {
			expect(parseVersion(raw), raw).toBeUndefined();
		}
	});

	it('treats a missing segment as zero, so 1.2 equals 1.2.0', () => {
		expect(compareVersions(parseVersion('1.2')!, parseVersion('1.2.0')!)).toBe(0);
	});

	it('orders a release above every pre-release', () => {
		const release = parseVersion('1.0.0')!;
		for (const pre of ['1.0.0-rc1', '1.0.0-beta1', '1.0.0-alpha1']) {
			expect(compareVersions(release, parseVersion(pre)!), pre).toBe(1);
		}
	});

	it('orders numbered prereleases and refuses unknown suffixes', () => {
		expect(compareVersions(parseVersion('1.0.0-beta1')!, parseVersion('1.0.0-beta2')!)).toBe(
			-1
		);
		expect(satisfies('1.0.0-unknown', '>=1.0')).toBe('unknown');
		expect(satisfies('1.0.0', '>=1.0-unknown')).toBe('unknown');
	});
});

describe('caret, where Composer and npm diverge', () => {
	it('pins the left-most NON-ZERO segment', () => {
		expect(satisfies('1.5.0', '^1.2')).toBe('yes');
		expect(satisfies('2.0.0', '^1.2')).toBe('no');
		expect(satisfies('1.1.0', '^1.2')).toBe('no');
	});

	it('treats ^0.3 as >=0.3 <0.4, not <1.0', () => {
		// the divergence that makes borrowing an npm implementation a guess
		expect(satisfies('0.3.9', '^0.3')).toBe('yes');
		expect(satisfies('0.4.0', '^0.3')).toBe('no');
		expect(satisfies('0.9.0', '^0.3')).toBe('no');
	});

	it('handles the real Drupal core constraint', () => {
		expect(satisfies('11.4.5', '^11.3')).toBe('yes');
		expect(satisfies('11.2.0', '^11.3')).toBe('no');
		expect(satisfies('12.0.0', '^11.3')).toBe('no');
	});
});

describe('tilde, comparisons and wildcards', () => {
	it('bumps the segment BEFORE the last stated one, which is not the same as caret', () => {
		// `~1.2` is >=1.2 <2.0 -- it drops the last digit and increments the one before, so 1.3.0
		// DOES satisfy it. My first version of this test asserted 'no' and the implementation was
		// right; `~1.2.3` is the case that stops at <1.3.0.
		expect(satisfies('1.2.9', '~1.2')).toBe('yes');
		expect(satisfies('1.3.0', '~1.2')).toBe('yes');
		expect(satisfies('2.0.0', '~1.2')).toBe('no');
		expect(satisfies('1.2.9', '~1.2.3')).toBe('yes');
		expect(satisfies('1.3.0', '~1.2.3')).toBe('no');
	});

	it('treats ~1 as >=1 <2', () => {
		expect(satisfies('1.9.9', '~1')).toBe('yes');
		expect(satisfies('2.0.0', '~1')).toBe('no');
	});

	it('handles every comparison operator', () => {
		expect(satisfies('8.3.0', '>=8.3')).toBe('yes');
		expect(satisfies('8.2.0', '>=8.3')).toBe('no');
		expect(satisfies('8.4.0', '>8.3')).toBe('yes');
		expect(satisfies('8.3.0', '>8.3')).toBe('no');
		expect(satisfies('8.3.0', '<=8.3')).toBe('yes');
		expect(satisfies('8.2.0', '<8.3')).toBe('yes');
		expect(satisfies('8.3.0', '!=8.3')).toBe('no');
		expect(satisfies('8.4.0', '!=8.3')).toBe('yes');
	});

	it('handles wildcards and bare star', () => {
		expect(satisfies('1.2.9', '1.2.*')).toBe('yes');
		expect(satisfies('1.3.0', '1.2.*')).toBe('no');
		expect(satisfies('99.0.0', '*')).toBe('yes');
	});
});

describe('AND and OR, with AND taking precedence', () => {
	it('requires every clause of a space-separated AND', () => {
		expect(satisfies('1.5.0', '>=1.0 <2.0')).toBe('yes');
		expect(satisfies('2.5.0', '>=1.0 <2.0')).toBe('no');
	});

	it('accepts a comma as AND too', () => {
		expect(satisfies('1.5.0', '>=1.0,<2.0')).toBe('yes');
		expect(satisfies('2.5.0', '>=1.0,<2.0')).toBe('no');
	});

	it('accepts either side of an OR', () => {
		expect(satisfies('10.3.0', '^10 || ^11')).toBe('yes');
		expect(satisfies('11.4.5', '^10 || ^11')).toBe('yes');
		expect(satisfies('9.5.0', '^10 || ^11')).toBe('no');
		// composer accepts a single pipe too, and symfony writes it that way: `^2.5|^3`
		expect(satisfies('v3.7.1', '^2.5|^3')).toBe('yes');
		expect(satisfies('1.9.0', '^2.5|^3')).toBe('no');
	});

	it('survives spaces around >= inside an AND group', () => {
		// the split must not treat the space in `>= 1.2` as an AND separator
		expect(satisfies('1.5.0', '>= 1.0 < 2.0')).toBe('yes');
	});
});

describe('aliases, stability flags and branches', () => {
	it('matches the branch an `as` alias names, not the alias version', () => {
		expect(satisfies('1.0.0', 'dev-main as 1.0.0')).toBe('no');
	});

	it('applies an inline stability flag', () => {
		expect(satisfies('1.0.0', '^1.0@dev')).toBe('yes');
	});

	it('answers no for a branch clause, because a branch excludes every number', () => {
		expect(satisfies('1.5.0', '>=1.0 dev-weird')).toBe('no');
	});
});

describe('and REFUSES to judge what it does not implement', () => {
	it('returns unknown when the installed version cannot be parsed', () => {
		expect(satisfies('dev-main', '^1.0')).toBe('unknown');
	});

	it('returns unknown for an empty constraint rather than accepting everything', () => {
		// an absent constraint is a missing input, not a wildcard
		expect(satisfies('1.0.0', '')).toBe('unknown');
	});

	it('poisons a satisfied AND group with an unreadable clause', () => {
		// the unread clause could have excluded this version, so the answer is "ask a human"
		expect(satisfies('1.5.0', '>=1.0 1.0-unknown')).toBe('unknown');
	});

	it('still answers `no` when a KNOWN clause excludes it, even beside an unknown', () => {
		// a definite exclusion is a definite answer; the unknown cannot rescue it
		expect(satisfies('3.0.0', '<2.0 dev-weird')).toBe('no');
	});

	it('prefers a yes from one OR branch over an unknown in another', () => {
		expect(satisfies('11.4.5', '^11.3 || dev-main as 9')).toBe('yes');
	});
});

describe('Composer 2.9.8 semver cases', () => {
	it.each(grammarCases.map((c) => [c.c, c] as const))('%s', (text, c) => {
		if (c.err) {
			expect(() => parseConstraint(text)).toThrow();
			return;
		}
		const parsed = parseConstraint(text);
		expect(parsed.lowerBound()).toEqual({ version: c.lo![0], inclusive: c.lo![1] });
		expect(parsed.upperBound()).toEqual({ version: c.hi![0], inclusive: c.hi![1] });
		c.v.forEach((version, i) => {
			expect(parsed.satisfiedBy(normalizeVersion(version)), version).toBe(c.sat![i] === 1);
		});
	});
});

describe('the oracle lock', () => {
	it.skipIf(!existsSync(join(oracle, 'vendor/composer/installed.json')))(
		'parses every requirement and rejects only the pairs Composer rejects',
		() => {
			const lock = parseLock(readFileSync(join(oracle, 'composer.lock'), 'utf8'));
			const installed = JSON.parse(
				readFileSync(join(oracle, 'vendor/composer/installed.json'), 'utf8')
			) as { packages: { name: string; version_normalized: string }[] };
			const locked = new Map(installed.packages.map((p) => [p.name, p.version_normalized]));
			const all = [...lock.packages, ...lock.packagesDev];
			const targets = (map: unknown) => Object.keys((map ?? {}) as Record<string, string>);
			const replaced = new Set(
				all.flatMap((pkg) => [...targets(pkg.raw.replace), ...targets(pkg.raw.provide)])
			);

			const unparsed: string[] = [];
			const unsatisfied: [string, string][] = [];
			for (const pkg of all) {
				const links = { ...pkg.require, ...pkg.requireDev };
				for (const [target, constraint] of Object.entries(links)) {
					if (/^(php|ext-|lib-|composer-)/.test(target) || target === 'php-64bit')
						continue;
					if (replaced.has(target) || !locked.has(target)) continue;
					let parsed;
					try {
						parsed = parseConstraint(constraint);
					} catch {
						unparsed.push(`${pkg.name} requires ${target} ${constraint}`);
						continue;
					}
					if (!parsed.satisfiedBy(locked.get(target)!)) {
						unsatisfied.push([constraint, locked.get(target)!]);
					}
				}
			}

			// the only spelling the grammar does not read is self.version, which a loader substitutes
			expect(unparsed.filter((line) => !line.endsWith(' self.version'))).toEqual([]);

			const expected = JSON.parse(
				readFileSync(join(here, 'fixtures/lock-unsatisfied.json'), 'utf8')
			) as [string, string, string][];
			expect(expected.every(([, , verdict]) => verdict === 'no')).toBe(true);
			expect(unsatisfied.sort()).toEqual(expected.map(([c, v]) => [c, v]).sort());
		}
	);
});
