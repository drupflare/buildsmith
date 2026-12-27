import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseLock } from '../../src/composer/lock';
import { writeBuildsmithLock, writeLock } from '../../src/composer/lock-write';
import type { Candidate } from '../../src/composer/repository';
import {
	candidateOfLocked,
	extractStabilityFlags,
	solve,
	type SolveRequest,
	type SolverRepository
} from '../../src/composer/solver';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { BuildsmithError } from '../../src/core/errors';
import type { Budget } from '../../src/core/types';

interface PkgOptions {
	require?: Record<string, string>;
	conflict?: Record<string, string>;
	replace?: Record<string, string>;
	provide?: Record<string, string>;
	extra?: Record<string, unknown>;
	abandoned?: boolean | string;
}

function pkg(name: string, version: string, o: PkgOptions = {}): Candidate {
	const require = o.require ?? {};
	return {
		name,
		version,
		type: 'library',
		require,
		autoload: {},
		bin: [],
		extra: o.extra ?? {},
		raw: { name, version, require, type: 'library' },
		conflict: o.conflict ?? {},
		replace: o.replace ?? {},
		provide: o.provide ?? {},
		...(o.abandoned !== undefined ? { abandoned: o.abandoned } : {})
	};
}

class MemoryRepo implements SolverRepository {
	readonly requests: string[] = [];
	readonly #byName = new Map<string, Candidate[]>();
	canonical?: boolean;
	providers?: SolverRepository['providers'];

	constructor(
		readonly name: string,
		packages: Candidate[]
	) {
		for (const c of packages)
			this.#byName.set(c.name, [...(this.#byName.get(c.name) ?? []), c]);
	}

	async versions(name: string): Promise<Candidate[] | null> {
		this.requests.push(name);
		return this.#byName.get(name) ?? null;
	}
}

const PLATFORM = { php: '8.1.2', 'ext-json': '1.7.0' };

function meter(over: Partial<Budget> = {}): BudgetMeter {
	return new BudgetMeter({ ...defaultBudget(), ...over });
}

function request(repo: SolverRepository | SolverRepository[], over: Partial<SolveRequest> = {}) {
	return {
		require: {},
		dev: false,
		repositories: Array.isArray(repo) ? repo : [repo],
		platform: PLATFORM,
		meter: meter(),
		...over
	} satisfies SolveRequest;
}

function versionsOf(result: Awaited<ReturnType<typeof solve>>): Record<string, string> {
	return Object.fromEntries(result.packages.map((c) => [c.name, c.version]));
}

async function failure(promise: Promise<unknown>): Promise<BuildsmithError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof BuildsmithError) return error;
		throw error;
	}
	throw new Error('expected the solve to fail');
}

describe('selection', () => {
	it('picks the highest version that every dependent accepts in a diamond', async () => {
		const repo = new MemoryRepo('t', [
			pkg('a/a', '1.0.0', { require: { 'c/c': '^1.0' } }),
			pkg('b/b', '1.0.0', { require: { 'c/c': '>=1.1 <2.0' } }),
			pkg('c/c', '2.0.0'),
			pkg('c/c', '1.2.0'),
			pkg('c/c', '1.1.0'),
			pkg('c/c', '1.0.0')
		]);
		const result = await solve(request(repo, { require: { 'a/a': '*', 'b/b': '*' } }));
		expect(versionsOf(result)).toEqual({ 'a/a': '1.0.0', 'b/b': '1.0.0', 'c/c': '1.2.0' });
		expect(result.decisions.find((d) => d.name === 'c/c')?.why).toBe('required');
		expect(result.decisions.find((d) => d.name === 'a/a')?.why).toBe('root');
	});

	it('accepts dependency cycles and selects each package once', async () => {
		const repo = new MemoryRepo('t', [
			pkg('a/a', '1.0.0', { require: { 'b/b': '*' } }),
			pkg('b/b', '1.0.0', { require: { 'a/a': '*' } })
		]);
		const result = await solve(request(repo, { require: { 'a/a': '*' } }));
		expect(Object.keys(versionsOf(result))).toEqual(['a/a', 'b/b']);
	});

	it('enforces a conflict declared by the older or the newer package', async () => {
		const repo = new MemoryRepo('t', [
			pkg('x/x', '1.1.0', { conflict: { 'y/y': '^2.0' } }),
			pkg('x/x', '1.0.0'),
			pkg('y/y', '2.0.0'),
			pkg('y/y', '1.0.0')
		]);
		const result = await solve(request(repo, { require: { 'x/x': '^1.0', 'y/y': '*' } }));
		const got = versionsOf(result);
		expect(got['x/x'] === '1.1.0' && got['y/y'] === '2.0.0').toBe(false);
		expect(Object.keys(got)).toHaveLength(2);
	});

	it('refuses a root conflict', async () => {
		const repo = new MemoryRepo('t', [pkg('y/y', '2.0.0'), pkg('y/y', '1.0.0')]);
		const result = await solve(
			request(repo, { require: { 'y/y': '*' }, rootConflict: { 'y/y': '>=2.0' } })
		);
		expect(versionsOf(result)).toEqual({ 'y/y': '1.0.0' });
	});

	it('lets replace satisfy a requirement on the replaced name, including self.version', async () => {
		const repo = new MemoryRepo('t', [
			pkg('big/suite', '3.1.0', { replace: { 'old/part': 'self.version' } }),
			pkg('dep/uses-part', '1.0.0', { require: { 'old/part': '^3.0' } }),
			pkg('old/part', '3.0.0')
		]);
		const result = await solve(
			request(repo, { require: { 'big/suite': '*', 'dep/uses-part': '*' } })
		);
		expect(versionsOf(result)).toEqual({ 'big/suite': '3.1.0', 'dep/uses-part': '1.0.0' });
	});

	it('does not install a package alongside one that replaces it', async () => {
		const repo = new MemoryRepo('t', [
			pkg('big/suite', '3.1.0', { replace: { 'old/part': '3.1.0' } }),
			pkg('old/part', '4.0.0')
		]);
		const error = await failure(
			solve(request(repo, { require: { 'big/suite': '*', 'old/part': '^4.0' } }))
		);
		expect(error.code).toBe('Unsatisfiable');
	});

	it('lets provide satisfy a virtual requirement, whichever side is reached first', async () => {
		const repo = new MemoryRepo('t', [
			pkg('app/needs-log', '1.0.0', { require: { 'psr/log-implementation': '^1.0' } }),
			pkg('mono/mono', '2.0.0', { provide: { 'psr/log-implementation': '1.0.0' } })
		]);
		const result = await solve(
			request(repo, { require: { 'app/needs-log': '*', 'mono/mono': '*' } })
		);
		expect(versionsOf(result)).toEqual({ 'app/needs-log': '1.0.0', 'mono/mono': '2.0.0' });
	});

	it('finds a provider through the repository providers hook', async () => {
		const repo = new MemoryRepo('t', [
			pkg('app/needs-log', '1.0.0', { require: { 'psr/log-implementation': '^1.0' } }),
			pkg('mono/mono', '2.0.0', { provide: { 'psr/log-implementation': '1.0.0' } })
		]);
		repo.providers = async (name) => (name === 'psr/log-implementation' ? ['mono/mono'] : []);
		const result = await solve(request(repo, { require: { 'app/needs-log': '*' } }));
		expect(versionsOf(result)).toEqual({ 'app/needs-log': '1.0.0', 'mono/mono': '2.0.0' });
	});

	it('honors root provide and replace', async () => {
		const repo = new MemoryRepo('t', [
			pkg('app/a', '1.0.0', { require: { 'virt/v': '^1.0' } })
		]);
		const result = await solve(
			request(repo, { require: { 'app/a': '*' }, rootProvide: { 'virt/v': '1.2.0' } })
		);
		expect(versionsOf(result)).toEqual({ 'app/a': '1.0.0' });
	});

	it('takes a root requirement on a dev branch and its inline alias', async () => {
		const repo = new MemoryRepo('t', [
			pkg('lib/dev', 'dev-main'),
			pkg('app/a', '1.0.0', { require: { 'lib/dev': '^1.0' } })
		]);
		const result = await solve(
			request(repo, { require: { 'lib/dev': 'dev-main as 1.0.0', 'app/a': '*' } })
		);
		expect(versionsOf(result)).toEqual({ 'app/a': '1.0.0', 'lib/dev': 'dev-main' });
		expect(result.aliases).toEqual([
			{ package: 'lib/dev', version: 'dev-main', alias: '1.0.0', aliasNormalized: '1.0.0.0' }
		]);
		expect(result.stabilityFlags['lib/dev']).toBe(20);
	});

	it('exposes a branch-alias version to dependents', async () => {
		const repo = new MemoryRepo('t', [
			pkg('lib/dev', 'dev-main', { extra: { 'branch-alias': { 'dev-main': '3.x-dev' } } }),
			pkg('app/a', '1.0.0', { require: { 'lib/dev': '^3.0@dev' } })
		]);
		const result = await solve(
			request(repo, { require: { 'app/a': '*' }, minimumStability: 'dev' })
		);
		expect(versionsOf(result)['lib/dev']).toBe('dev-main');
	});

	it('filters by minimum stability, a per-package flag and preferStable', async () => {
		const repo = new MemoryRepo('t', [
			pkg('s/s', '2.0.0-beta1'),
			pkg('s/s', '1.0.0'),
			pkg('t/t', '2.0.0-beta1'),
			pkg('t/t', '1.0.0')
		]);
		const plain = await solve(request(repo, { require: { 's/s': '*' } }));
		expect(versionsOf(plain)).toEqual({ 's/s': '1.0.0' });

		const flagged = await solve(request(repo, { require: { 's/s': '*@beta', 't/t': '*' } }));
		expect(versionsOf(flagged)).toEqual({ 's/s': '2.0.0-beta1', 't/t': '1.0.0' });

		const loose = await solve(
			request(repo, { require: { 's/s': '*' }, minimumStability: 'beta' })
		);
		expect(versionsOf(loose)).toEqual({ 's/s': '2.0.0-beta1' });

		const stable = await solve(
			request(repo, { require: { 's/s': '*' }, minimumStability: 'beta', preferStable: true })
		);
		expect(versionsOf(stable)).toEqual({ 's/s': '1.0.0' });
		expect(stable.decisions[0]?.why).toBe('preferred-stable');
	});

	it('prefers the lowest version when asked', async () => {
		const repo = new MemoryRepo('t', [pkg('s/s', '2.0.0'), pkg('s/s', '1.0.0')]);
		const result = await solve(request(repo, { require: { 's/s': '*' }, preferLowest: true }));
		expect(versionsOf(result)).toEqual({ 's/s': '1.0.0' });
		expect(result.preferLowest).toBe(true);
	});

	it('prunes candidates the target platform cannot run before choosing', async () => {
		const repo = new MemoryRepo('t', [
			pkg('p/p', '3.0.0', { require: { php: '^8.4' } }),
			pkg('p/p', '2.1.0', { require: { 'ext-gd': '*' } }),
			pkg('p/p', '2.0.0', { require: { php: '>=8.0', 'ext-json': '*' } })
		]);
		const result = await solve(request(repo, { require: { 'p/p': '*' } }));
		expect(versionsOf(result)).toEqual({ 'p/p': '2.0.0' });
		expect(result.stats.backtracks).toBe(0);
	});

	it('never lets an installable package stand in for a platform package', async () => {
		const repo = new MemoryRepo('t', [
			pkg('needs/json9', '1.0.0', { require: { 'ext-json': '^9.0' } }),
			pkg('liar/replacer', '1.0.0', { replace: { 'ext-json': '*' } })
		]);
		const error = await failure(
			solve(request(repo, { require: { 'needs/json9': '*', 'liar/replacer': '*' } }))
		);
		expect(error.code).toBe('Unsatisfiable');
		const explanation = error.detail?.explanation as string;
		expect(explanation).toContain(
			'requires ext-json ^9.0 but the target provides ext-json 1.7.0'
		);
	});

	it('ignores a provide of php and of the composer APIs', async () => {
		const repo = new MemoryRepo('t', [
			pkg('needs/api', '1.0.0', { require: { 'composer-runtime-api': '^2.0' } }),
			pkg('liar/provider', '1.0.0', { provide: { php: '*', 'composer-runtime-api': '*' } })
		]);
		const error = await failure(
			solve(request(repo, { require: { 'needs/api': '*', 'liar/provider': '*' } }))
		);
		expect(error.code).toBe('Unsatisfiable');
	});

	describe('polyfills for extensions the target lacks', () => {
		const polyfill = pkg('poly/mbstring', '1.0.0', { provide: { 'ext-mbstring': '*' } });
		const needsMb = pkg('app/mb', '1.0.0', { require: { 'ext-mbstring': '*' } });

		it('lets a provider satisfy ext-* and records which package did', async () => {
			const repo = new MemoryRepo('t', [polyfill, needsMb]);
			const result = await solve(
				request(repo, { require: { 'app/mb': '*', 'poly/mbstring': '*' } })
			);
			expect(versionsOf(result)).toEqual({ 'app/mb': '1.0.0', 'poly/mbstring': '1.0.0' });
			const decision = result.decisions.find((d) => d.name === 'poly/mbstring');
			expect(decision?.satisfiesPlatform).toEqual(['ext-mbstring']);
			expect(
				result.decisions.find((d) => d.name === 'app/mb')?.satisfiesPlatform
			).toBeUndefined();
		});

		it('finds the provider through the repository hook', async () => {
			const repo = new MemoryRepo('t', [polyfill, needsMb]);
			repo.providers = async (name) => (name === 'ext-mbstring' ? ['poly/mbstring'] : []);
			const result = await solve(request(repo, { require: { 'app/mb': '*' } }));
			expect(versionsOf(result)).toEqual({ 'app/mb': '1.0.0', 'poly/mbstring': '1.0.0' });
			expect(repo.requests).not.toContain('ext-mbstring');
		});

		it('uses the real extension when the target has it', async () => {
			const repo = new MemoryRepo('t', [polyfill, needsMb]);
			const result = await solve(
				request(repo, {
					require: { 'app/mb': '*', 'poly/mbstring': '*' },
					platform: { ...PLATFORM, 'ext-mbstring': '8.1.2' }
				})
			);
			expect(result.decisions.every((d) => d.satisfiesPlatform === undefined)).toBe(true);
		});

		it('does not take a provider over a real extension that fails the version check', async () => {
			const repo = new MemoryRepo('t', [
				polyfill,
				pkg('app/mb2', '1.0.0', { require: { 'ext-mbstring': '^9.0' } })
			]);
			const error = await failure(
				solve(
					request(repo, {
						require: { 'app/mb2': '*', 'poly/mbstring': '*' },
						platform: { ...PLATFORM, 'ext-mbstring': '8.1.2' }
					})
				)
			);
			expect(error.code).toBe('Unsatisfiable');
		});

		it('still prunes a candidate that needs a missing extension nobody provides', async () => {
			const repo = new MemoryRepo('t', [
				pkg('p/p', '2.0.0', { require: { 'ext-gd': '*' } }),
				pkg('p/p', '1.0.0')
			]);
			const result = await solve(request(repo, { require: { 'p/p': '*' } }));
			expect(versionsOf(result)).toEqual({ 'p/p': '1.0.0' });
			expect(result.stats.backtracks).toBe(0);
		});

		it('refuses a provider constraint other than *', async () => {
			const repo = new MemoryRepo('t', [
				pkg('poly/mbstring', '1.0.0', { provide: { 'ext-mbstring': '^1.0' } }),
				needsMb
			]);
			const error = await failure(
				solve(request(repo, { require: { 'app/mb': '*', 'poly/mbstring': '*' } }))
			);
			expect(error.code).toBe('UnsupportedFeature');
		});
	});

	it('leaves a root requirement on a missing extension unmet and records it', async () => {
		const result = await solve(
			request(new MemoryRepo('t', []), { require: { 'ext-gd': '*' } })
		);
		expect(result.missingExtensions).toEqual(['ext-gd']);
		expect(result.relaxations).toEqual([
			{
				ruleId: 'relax:extension',
				package: 'ext-gd',
				requiredBy: 'root',
				original: '*',
				effective: '(unmet)',
				evidence: 'ext-gd is not provided by the target, required by the root package'
			}
		]);
	});

	it('selects an abandoned package only when nothing else fits, and reports it', async () => {
		const repo = new MemoryRepo('t', [
			pkg('old/pkg', '2.0.0', { abandoned: 'new/pkg' }),
			pkg('old/pkg', '1.0.0'),
			pkg('only/abandoned', '1.0.0', { abandoned: true })
		]);
		const result = await solve(
			request(repo, { require: { 'old/pkg': '*', 'only/abandoned': '*' } })
		);
		expect(versionsOf(result)['old/pkg']).toBe('1.0.0');
		expect(result.abandoned).toEqual([
			{ name: 'only/abandoned', version: '1.0.0', replacement: undefined }
		]);

		const forced = await solve(request(repo, { require: { 'old/pkg': '^2.0' } }));
		expect(forced.abandoned).toEqual([
			{ name: 'old/pkg', version: '2.0.0', replacement: 'new/pkg' }
		]);
	});

	it('puts packages reachable only from require-dev in packagesDev', async () => {
		const repo = new MemoryRepo('t', [
			pkg('a/a', '1.0.0', { require: { 'shared/s': '*' } }),
			pkg('d/d', '1.0.0', { require: { 'shared/s': '*', 'only/dev': '*' } }),
			pkg('shared/s', '1.0.0'),
			pkg('only/dev', '1.0.0')
		]);
		const result = await solve(
			request(repo, { require: { 'a/a': '*' }, requireDev: { 'd/d': '*' }, dev: true })
		);
		expect(result.packages.map((c) => c.name)).toEqual(['a/a', 'shared/s']);
		expect(result.packagesDev.map((c) => c.name)).toEqual(['d/d', 'only/dev']);

		const noDev = await solve(
			request(repo, { require: { 'a/a': '*' }, requireDev: { 'd/d': '*' }, dev: false })
		);
		expect(noDev.packagesDev).toEqual([]);
	});

	it('lets the first repository win a name unless it is not canonical', async () => {
		const first = new MemoryRepo('first', [pkg('s/s', '1.0.0')]);
		const second = new MemoryRepo('second', [pkg('s/s', '2.0.0')]);
		const canonical = await solve(request([first, second], { require: { 's/s': '*' } }));
		expect(versionsOf(canonical)).toEqual({ 's/s': '1.0.0' });
		expect(second.requests).toEqual([]);

		first.canonical = false;
		const merged = await solve(request([first, second], { require: { 's/s': '*' } }));
		expect(versionsOf(merged)).toEqual({ 's/s': '2.0.0' });
	});
});

describe('self.version', () => {
	const suite = (version: string) =>
		pkg('s/suite', version, { require: { 's/part': 'self.version' } });

	it('resolves a dependency link to the version of the package that declares it', async () => {
		const repo = new MemoryRepo('t', [
			suite('2.0.0'),
			suite('1.0.0'),
			pkg('s/part', '2.0.0'),
			pkg('s/part', '1.5.0'),
			pkg('s/part', '1.0.0')
		]);
		const result = await solve(request(repo, { require: { 's/suite': '>=1.0' } }));
		expect(versionsOf(result)).toEqual({ 's/suite': '2.0.0', 's/part': '2.0.0' });
		const older = await solve(request(repo, { require: { 's/suite': '<2.0' } }));
		expect(versionsOf(older)).toEqual({ 's/suite': '1.0.0', 's/part': '1.0.0' });
	});

	it('names the declaring version when no matching version exists', async () => {
		const repo = new MemoryRepo('t', [suite('2.0.0'), pkg('s/part', '1.0.0')]);
		const error = await failure(solve(request(repo, { require: { 's/suite': '*' } })));
		const text = error.detail?.explanation as string;
		expect(text).toContain('s/suite 2.0.0 requires s/part self.version (2.0.0)');
		expect(text).toContain('1.0.0: does not match ==2.0.0.0');
	});

	it('uses the root version field, and the Composer default when there is none', async () => {
		const repo = new MemoryRepo('t', [pkg('x/x', '2.0.0'), pkg('x/x', '1.0.0')]);
		const explicit = await solve(
			request(repo, { require: { 'x/x': 'self.version' }, rootVersion: '2.0.0' })
		);
		expect(versionsOf(explicit)).toEqual({ 'x/x': '2.0.0' });
		const defaulted = await solve(request(repo, { require: { 'x/x': 'self.version' } }));
		expect(versionsOf(defaulted)).toEqual({ 'x/x': '1.0.0' });

		const only2 = new MemoryRepo('t', [pkg('x/x', '2.0.0')]);
		const error = await failure(solve(request(only2, { require: { 'x/x': 'self.version' } })));
		const text = error.detail?.explanation as string;
		expect(text).toContain(
			'root requires x/x self.version (1.0.0+no-version-set, the default for a root package without a version)'
		);
	});

	it('does not call a root version a default when composer.json set one', async () => {
		const repo = new MemoryRepo('t', [pkg('x/x', '1.0.0')]);
		const error = await failure(
			solve(request(repo, { require: { 'x/x': 'self.version' }, rootVersion: '3.0.0' }))
		);
		const text = error.detail?.explanation as string;
		expect(text).toContain('root requires x/x self.version (3.0.0)');
		expect(text).not.toContain('default');
	});

	it('reads self.version in provide, replace and conflict links', async () => {
		const repo = new MemoryRepo('t', [
			pkg('mono/mono', '2.0.0', { provide: { 'virt/v': 'self.version' } }),
			pkg('app/a', '1.0.0', { require: { 'virt/v': '^2.0' } }),
			pkg('app/b', '1.0.0', { require: { 'virt/v': '^3.0' } }),
			pkg('c/c', '2.0.0', { conflict: { 'd/d': 'self.version' } }),
			pkg('d/d', '2.0.0'),
			pkg('d/d', '1.0.0')
		]);
		const provided = await solve(
			request(repo, { require: { 'mono/mono': '*', 'app/a': '*' } })
		);
		expect(versionsOf(provided)).toEqual({ 'mono/mono': '2.0.0', 'app/a': '1.0.0' });
		const wrong = await failure(
			solve(request(repo, { require: { 'mono/mono': '*', 'app/b': '*' } }))
		);
		expect(wrong.code).toBe('Unsatisfiable');

		const conflicting = await solve(request(repo, { require: { 'c/c': '*', 'd/d': '*' } }));
		expect(versionsOf(conflicting)).toEqual({ 'c/c': '2.0.0', 'd/d': '1.0.0' });

		const rooted = await solve(
			request(repo, {
				require: { 'd/d': '*' },
				rootVersion: '2.0.0',
				rootConflict: { 'd/d': 'self.version' }
			})
		);
		expect(versionsOf(rooted)).toEqual({ 'd/d': '1.0.0' });
	});
});

describe('constraints the grammar cannot read', () => {
	const bad = [
		pkg('p/p', '2.0.0', { require: { 'q/q': '~~1' } }),
		pkg('p/p', '1.0.0'),
		pkg('q/q', '1.0.0')
	];

	it('skips a candidate whose link it cannot read', async () => {
		const result = await solve(request(new MemoryRepo('t', bad), { require: { 'p/p': '*' } }));
		expect(versionsOf(result)).toEqual({ 'p/p': '1.0.0' });
	});
});

describe('failures', () => {
	it('explains an unsatisfiable chain down to the platform', async () => {
		const repo = new MemoryRepo('t', [
			pkg('a/a', '2.0.0', { require: { 'b/b': '^3.0' } }),
			pkg('b/b', '3.0.0', { require: { 'ext-json': '^2.0' } }),
			pkg('b/b', '2.0.0')
		]);
		const error = await failure(solve(request(repo, { require: { 'a/a': '^2.0' } })));
		const text = error.detail?.explanation as string;
		expect(text).toContain('root requires a/a ^2.0');
		expect(text).toContain('a/a 2.0.0 requires b/b ^3.0');
		expect(text).toContain('requires ext-json ^2.0 but the target provides ext-json 1.7.0');
		expect(text).toContain('2.0.0: does not match ^3.0');
	});

	it('reports two dependents that need different majors of one package', async () => {
		const repo = new MemoryRepo('t', [
			pkg('a/a', '1.0.0', { require: { 'c/c': '^1.0' } }),
			pkg('b/b', '1.0.0', { require: { 'c/c': '^2.0' } }),
			pkg('c/c', '2.0.0'),
			pkg('c/c', '1.0.0')
		]);
		const error = await failure(solve(request(repo, { require: { 'a/a': '*', 'b/b': '*' } })));
		const text = error.detail?.explanation as string;
		expect(text).toContain('c/c');
		expect(text).toMatch(/\^1\.0|\^2\.0/);
	});

	it('throws BudgetExhausted when the decision budget runs out', async () => {
		const packages: Candidate[] = [];
		const require: Record<string, string> = {};
		for (let i = 0; i < 6; i++) {
			packages.push(pkg(`n/n${i}`, '2.0.0'), pkg(`n/n${i}`, '1.0.0'));
			require[`n/n${i}`] = '*';
		}
		const error = await failure(
			solve(
				request(new MemoryRepo('t', packages), {
					require,
					meter: meter({ maxDecisions: 3 })
				})
			)
		);
		expect(error.code).toBe('BudgetExhausted');
	});
});

describe('search', () => {
	it('backtracks through several levels to the one workable combination', async () => {
		const levels = ['l1', 'l2', 'l3', 'l4'];
		const packages: Candidate[] = [];
		for (const name of levels) {
			const last = name === 'l4';
			packages.push(
				pkg(`v/${name}`, '2.0.0', last ? { require: { 'v/z': '^2.0' } } : {}),
				pkg(`v/${name}`, '1.0.0', last ? { require: { 'v/z': '^1.0' } } : {})
			);
		}
		packages.push(pkg('v/z', '2.0.0', { require: { 'v/l1': '^1.0' } }));
		packages.push(pkg('v/z', '1.0.0', { require: { 'v/l1': '^1.0' } }));
		const require = Object.fromEntries(levels.map((l) => [`v/${l}`, '*']));
		const result = await solve(request(new MemoryRepo('t', packages), { require }));
		expect(versionsOf(result)).toEqual({
			'v/l1': '1.0.0',
			'v/l2': '2.0.0',
			'v/l3': '2.0.0',
			'v/l4': '2.0.0',
			'v/z': '2.0.0'
		});
		expect(result.stats.backtracks).toBeGreaterThanOrEqual(1);
	});

	it('jumps over unrelated decisions instead of retrying them (would be 2^n without)', async () => {
		const n = 14;
		const packages: Candidate[] = [];
		const require: Record<string, string> = {};
		for (let i = 0; i < n; i++) {
			const last = i === n - 1;
			packages.push(
				pkg(
					`w/p${String(i).padStart(2, '0')}`,
					'2.0.0',
					last ? { require: { 'w/z': '^2.0' } } : {}
				),
				pkg(
					`w/p${String(i).padStart(2, '0')}`,
					'1.0.0',
					last ? { require: { 'w/z': '^1.0' } } : {}
				)
			);
			require[`w/p${String(i).padStart(2, '0')}`] = '*';
		}
		packages.push(pkg('w/z', '2.0.0', { require: { 'w/p00': '^1.0' } }));
		packages.push(pkg('w/z', '1.0.0', { require: { 'w/p00': '^1.0' } }));
		const result = await solve(request(new MemoryRepo('t', packages), { require }));
		expect(versionsOf(result)['w/p00']).toBe('1.0.0');
		expect(result.stats.decisions).toBeLessThan(4 * n);
	});

	it('blames the requirer of a virtual package nobody provides, not every decision since', async () => {
		const n = 14;
		const packages: Candidate[] = [
			pkg('x/x', '2.0.0', { require: { 'virt/none': '^1.0' } }),
			pkg('x/x', '1.0.0')
		];
		const require: Record<string, string> = { 'x/x': '*' };
		for (let i = 0; i < n; i++) {
			const name = `v/p${String(i).padStart(2, '0')}`;
			packages.push(pkg(name, '2.0.0'), pkg(name, '1.0.0'));
			require[name] = '*';
		}
		const result = await solve(request(new MemoryRepo('t', packages), { require }));
		expect(versionsOf(result)['x/x']).toBe('1.0.0');
		expect(result.stats.decisions).toBeLessThan(4 * n);
	});

	it('does not spend a decision on a candidate that needs another version of a selected package', async () => {
		const dead = ['5.0.0', '4.0.0', '3.0.0', '2.0.0'].map((v) =>
			pkg('a/a', v, { require: { 'drupal/core': '^12.0' } })
		);
		const repo = new MemoryRepo('t', [
			pkg('drupal/core', '11.4.0'),
			...dead,
			pkg('a/a', '1.0.0', { require: { 'drupal/core': '^11.0' } })
		]);
		const result = await solve(
			request(repo, { require: { 'drupal/core': '~11.4.0', 'a/a': '*' } })
		);
		expect(versionsOf(result)['a/a']).toBe('1.0.0');
		expect(result.stats.decisions).toBe(0);
		expect(result.stats.backtracks).toBe(0);
	});

	it('explains a candidate that needs another version of a selected package', async () => {
		const repo = new MemoryRepo('t', [
			pkg('lib/base', '1.0.0'),
			pkg('a/a', '1.0.0', { require: { 'lib/base': '^2.0' } }),
			pkg('a/a', '0.9.0', { require: { 'lib/base': '^2.0' } })
		]);
		const error = await failure(
			solve(request(repo, { require: { 'lib/base': '1.0.0', 'a/a': '*' } }))
		);
		expect(error.detail?.explanation).toContain('is already selected');
	});

	it('does not retry a combination it already knows fails', async () => {
		// p and q each have two versions; z needs p1 or q1 depending on r, and r is decided last
		const packages = [
			pkg('m/p', '2.0.0'),
			pkg('m/p', '1.0.0'),
			pkg('m/q', '2.0.0'),
			pkg('m/q', '1.0.0'),
			pkg('m/r', '2.0.0', { require: { 'm/z': '^2.0' } }),
			pkg('m/r', '1.0.0', { require: { 'm/z': '^1.0' } }),
			pkg('m/z', '2.0.0', { require: { 'm/p': '^1.0' } }),
			pkg('m/z', '1.0.0', { require: { 'm/q': '^1.0' } })
		];
		const result = await solve(
			request(new MemoryRepo('t', packages), {
				require: { 'm/p': '*', 'm/q': '*', 'm/r': '*' }
			})
		);
		expect(Object.keys(versionsOf(result))).toHaveLength(4);
		expect(result.stats.decisions).toBeLessThan(20);
	});
});

describe('locked solves', () => {
	const lockOf = (packages: Record<string, unknown>[]) =>
		parseLock({ 'content-hash': 'x', packages, 'packages-dev': [] });
	const locked = (name: string, version: string, require: Record<string, string> = {}) => ({
		name,
		version,
		type: 'library',
		require
	});

	it('keeps a locked version while it still fits and asks no repository', async () => {
		const repo = new MemoryRepo('t', [
			pkg('a/a', '1.1.0', { require: { 'b/b': '^1.0' } }),
			pkg('a/a', '1.0.0', { require: { 'b/b': '^1.0' } }),
			pkg('b/b', '1.1.0'),
			pkg('b/b', '1.0.0')
		]);
		const lock = lockOf([locked('a/a', '1.0.0', { 'b/b': '^1.0' }), locked('b/b', '1.0.0')]);
		const result = await solve(request(repo, { require: { 'a/a': '^1.0' }, locked: lock }));
		expect(versionsOf(result)).toEqual({ 'a/a': '1.0.0', 'b/b': '1.0.0' });
		expect(result.reused.sort()).toEqual(['a/a', 'b/b']);
		expect(result.decisions.every((d) => d.why === 'locked')).toBe(true);
		expect(repo.requests).toEqual([]);
		expect(result.stats.metadataRequests).toBe(0);
	});

	it('asks only about the new name when the root adds one', async () => {
		const repo = new MemoryRepo('t', [pkg('c/c', '1.0.0')]);
		const lock = lockOf([locked('a/a', '1.0.0')]);
		const result = await solve(
			request(repo, { require: { 'a/a': '^1.0', 'c/c': '*' }, locked: lock })
		);
		expect(versionsOf(result)).toEqual({ 'a/a': '1.0.0', 'c/c': '1.0.0' });
		expect(repo.requests).toEqual(['c/c']);
	});

	it('falls back to the repository when the locked version no longer fits', async () => {
		const repo = new MemoryRepo('t', [pkg('a/a', '2.0.0'), pkg('a/a', '1.0.0')]);
		const lock = lockOf([locked('a/a', '1.0.0')]);
		const result = await solve(request(repo, { require: { 'a/a': '^2.0' }, locked: lock }));
		expect(versionsOf(result)).toEqual({ 'a/a': '2.0.0' });
	});

	it('moves only the packages named in update, with or without their dependencies', async () => {
		const repo = new MemoryRepo('t', [
			pkg('a/a', '1.1.0', { require: { 'b/b': '^1.0' } }),
			pkg('a/a', '1.0.0', { require: { 'b/b': '^1.0' } }),
			pkg('b/b', '1.1.0'),
			pkg('b/b', '1.0.0'),
			pkg('c/c', '1.1.0'),
			pkg('c/c', '1.0.0')
		]);
		const lock = lockOf([
			locked('a/a', '1.0.0', { 'b/b': '^1.0' }),
			locked('b/b', '1.0.0'),
			locked('c/c', '1.0.0')
		]);
		const base = { require: { 'a/a': '^1.0', 'c/c': '^1.0' }, locked: lock };
		const only = await solve(request(repo, { ...base, update: ['a/a'] }));
		expect(versionsOf(only)).toEqual({ 'a/a': '1.1.0', 'b/b': '1.0.0', 'c/c': '1.0.0' });

		const withDeps = await solve(
			request(repo, { ...base, update: ['a/a'], updateWithDependencies: true })
		);
		expect(versionsOf(withDeps)).toEqual({ 'a/a': '1.1.0', 'b/b': '1.1.0', 'c/c': '1.0.0' });

		const glob = await solve(request(repo, { ...base, update: ['c/*'] }));
		expect(versionsOf(glob)['c/c']).toBe('1.1.0');
		expect(versionsOf(glob)['a/a']).toBe('1.0.0');
	});

	it('names the lock pin when a fixed package blocks the solve', async () => {
		const repo = new MemoryRepo('t', [
			pkg('a/a', '1.0.0'),
			pkg('b/b', '1.0.0', { require: { 'a/a': '^2.0' } }),
			pkg('a/a', '2.0.0')
		]);
		const lock = lockOf([locked('a/a', '1.0.0')]);
		const error = await failure(
			solve(
				request(repo, {
					require: { 'a/a': '*', 'b/b': '*' },
					locked: lock,
					update: ['b/b']
				})
			)
		);
		expect(error.detail?.explanation).toContain(
			'is locked at 1.0.0 and is not in the update list'
		);
	});

	it('turns a lock package back into a candidate with its link maps', () => {
		const lock = lockOf([
			{
				...locked('a/a', '1.0.0'),
				replace: { 'x/y': 'self.version' },
				abandoned: 'b/b',
				time: 't'
			}
		]);
		const cand = candidateOfLocked(lock.packages[0] as never);
		expect(cand.replace).toEqual({ 'x/y': 'self.version' });
		expect(cand.abandoned).toBe('b/b');
		expect(cand.conflict).toEqual({});
	});
});

describe('relaxation', () => {
	const core = [pkg('drupal/core', '11.4.2'), pkg('drupal/core', '10.5.0')];

	it('makes no relaxation when the plain solve works', async () => {
		const repo = new MemoryRepo('t', [
			...core,
			pkg('mod/m', '1.0.0', { require: { 'drupal/core': '^10.0 || ^11.0' } })
		]);
		const result = await solve(
			request(repo, {
				require: { 'drupal/core': '~11.4.0', 'mod/m': '*' }
			})
		);
		expect(result.relaxations).toEqual([]);
		expect(result.warnings).toEqual([]);
		expect(result.derived).toBe(false);
	});

	it('widens a core gate that excludes the only candidate, naming the exact constraint', async () => {
		const repo = new MemoryRepo('t', [
			...core,
			pkg('mod/m', '1.0.0', { require: { 'drupal/core': '^10.0' } }),
			pkg('mod/ok', '1.0.0', { require: { 'drupal/core': '^11.0' } })
		]);
		const req = {
			require: { 'drupal/core': '~11.4.0', 'mod/m': '*', 'mod/ok': '*' }
		};
		const result = await solve(request(repo, req));
		expect(versionsOf(result)['drupal/core']).toBe('11.4.2');
		expect(result.relaxations).toEqual([
			{
				ruleId: 'relax:core-gate',
				package: 'drupal/core',
				requiredBy: 'mod/m 1.0.0',
				original: '^10.0',
				effective: '^10.0 || ~11.4.0',
				evidence: 'the selected drupal/core 11.4.2 is outside the declared gate'
			}
		]);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain('^10.0 became ^10.0 || ~11.4.0');
		expect(result.derived).toBe(true);
		const text = writeLock(result, { require: req.require }, { pluginApiVersion: '2.9.0' });
		expect(JSON.parse(text).packages.map((p: { name: string }) => p.name)).toContain('mod/m');
		expect(
			JSON.parse(
				writeBuildsmithLock(result, { require: req.require }, { pluginApiVersion: '2.9.0' })
			).derived
		).toBe(true);
	});

	it('widens a php gate and removes a conflict against the target core', async () => {
		const repo = new MemoryRepo('t', [
			...core,
			pkg('old/php', '1.0.0', { require: { php: '>=9.0' } }),
			pkg('old/conflicting', '1.0.0', { conflict: { 'drupal/core': '^11.0' } })
		]);
		const result = await solve(
			request(repo, {
				require: { 'drupal/core': '~11.4.0', 'old/php': '*', 'old/conflicting': '*' }
			})
		);
		expect(result.relaxations.map((r) => [r.ruleId, r.package, r.effective])).toEqual([
			['relax:php-gate', 'php', '>=9.0 || ~8.1.0'],
			['relax:core-conflict', 'drupal/core', '(removed)']
		]);
	});

	it('allows a beta for the one package that has no stable version', async () => {
		const repo = new MemoryRepo('t', [
			pkg('only/beta', '2.0.0-beta1'),
			pkg('other/pkg', '1.0.0-beta1'),
			pkg('other/pkg', '0.9.0')
		]);
		const result = await solve(
			request(repo, {
				require: { 'only/beta': '*', 'other/pkg': '*' }
			})
		);
		expect(versionsOf(result)).toEqual({ 'only/beta': '2.0.0-beta1', 'other/pkg': '0.9.0' });
		expect(result.relaxations).toHaveLength(1);
		expect(result.relaxations[0]).toMatchObject({
			ruleId: 'relax:stability',
			package: 'only/beta',
			requiredBy: 'root',
			effective: 'beta 2.0.0-beta1'
		});
	});

	it('drops require-dev links that alone make the request unsolvable, keeping the others', async () => {
		const repo = new MemoryRepo('t', [
			pkg('a/a', '1.0.0', { require: { 's/s': '^1.0' } }),
			pkg('d/bad', '1.0.0', { require: { 's/s': '^2.0' } }),
			pkg('d/good', '1.0.0'),
			pkg('s/s', '2.0.0'),
			pkg('s/s', '1.0.0')
		]);
		const result = await solve(
			request(repo, {
				require: { 'a/a': '*' },
				requireDev: { 'd/bad': '*', 'd/good': '*' },
				dev: true
			})
		);
		expect(result.packagesDev.map((c) => c.name)).toEqual(['d/good']);
		expect(result.relaxations).toEqual([
			{
				ruleId: 'relax:dev-link',
				package: 'd/bad',
				requiredBy: 'root',
				original: '*',
				effective: '(dropped)',
				evidence: 'the require-dev link alone made the request unsolvable'
			}
		]);
	});

	it('drops one unparsable link and keeps the package', async () => {
		const repo = new MemoryRepo('t', [
			pkg('p/p', '1.0.0', { require: { 'q/q': '~~1', 'r/r': '*' } }),
			pkg('q/q', '1.0.0'),
			pkg('r/r', '1.0.0')
		]);
		const result = await solve(request(repo, { require: { 'p/p': '*' } }));
		expect(versionsOf(result)).toEqual({ 'p/p': '1.0.0', 'r/r': '1.0.0' });
		expect(result.relaxations).toEqual([
			{
				ruleId: 'relax:unparsable',
				package: 'q/q',
				requiredBy: 'p/p 1.0.0',
				original: '~~1',
				effective: '(link dropped)',
				evidence: '~~1 is not a readable constraint'
			}
		]);
	});

	it('lists relaxations in step order and counts a decision per retry', async () => {
		const repo = new MemoryRepo('t', [
			...core,
			pkg('mod/m', '1.0.0', { require: { 'drupal/core': '^10.0', 'z/z': '*' } }),
			pkg('z/z', '1.0.0-rc1'),
			pkg('u/u', '1.0.0', { require: { 'x/x': '~~1' } }),
			pkg('x/x', '1.0.0')
		]);
		const m = meter();
		const result = await solve(
			request(repo, {
				require: { 'drupal/core': '~11.4.0', 'mod/m': '*', 'u/u': '*' },
				meter: m
			})
		);
		expect(result.relaxations.map((r) => r.ruleId)).toEqual([
			'relax:core-gate',
			'relax:stability',
			'relax:unparsable'
		]);
		expect(result.warnings.map((w) => w.split(':').slice(0, 2).join(':'))).toEqual([
			'relax:core-gate',
			'relax:stability',
			'relax:unparsable'
		]);
		expect(m.used.decisions).toBeGreaterThanOrEqual(3);
		expect(result.stats.decisions).toBe(m.used.decisions);

		const tight = await failure(
			solve(
				request(repo, {
					require: { 'drupal/core': '~11.4.0', 'mod/m': '*', 'u/u': '*' },
					meter: meter({ maxDecisions: 1 })
				})
			)
		);
		expect(tight.code).toBe('BudgetExhausted');
	});

	describe('missing extensions', () => {
		const core = (version: string, extra: Record<string, string> = {}) =>
			pkg('drupal/core', version, {
				require: { 'ext-gd': '*', 'ext-xml': '*', 'ext-intl': '*', ...extra }
			});
		const platform = { ...PLATFORM, 'ext-xml': '2.0.0' };

		it('collects every missing extension in one pass and reports each', async () => {
			const repo = new MemoryRepo('t', [core('10.5.6'), core('10.5.5')]);
			const m = meter();
			const result = await solve(
				request(repo, { require: { 'drupal/core': '10.5.6' }, platform, meter: m })
			);
			expect(versionsOf(result)).toEqual({ 'drupal/core': '10.5.6' });
			expect(result.missingExtensions).toEqual(['ext-gd', 'ext-intl']);
			expect(result.relaxations.map((r) => [r.ruleId, r.package, r.effective])).toEqual([
				['relax:extension', 'ext-gd', '(unmet)'],
				['relax:extension', 'ext-intl', '(unmet)']
			]);
			expect(result.warnings[0]).toBe(
				'relax:extension: ext-gd is not provided by the target, required by drupal/core 10.5.6'
			);
			expect(m.used.decisions).toBe(1);
			expect(result.derived).toBe(true);
		});

		it('makes no relaxation when a package provides the extension', async () => {
			const repo = new MemoryRepo('t', [
				core('10.5.6'),
				pkg('poly/gd', '1.0.0', { provide: { 'ext-gd': '*' } }),
				pkg('poly/intl', '1.0.0', { provide: { 'ext-intl': '*' } })
			]);
			const result = await solve(
				request(repo, {
					require: { 'drupal/core': '10.5.6', 'poly/gd': '*', 'poly/intl': '*' },
					platform
				})
			);
			expect(result.relaxations).toEqual([]);
			expect(result.missingExtensions).toEqual([]);
		});

		it('orders extension relaxations before the gates', async () => {
			const repo = new MemoryRepo('t', [
				pkg('drupal/core', '11.4.2', { require: { 'ext-gd': '*' } }),
				pkg('mod/m', '1.0.0', { require: { 'drupal/core': '^10.0' } })
			]);
			const result = await solve(
				request(repo, { require: { 'drupal/core': '~11.4.0', 'mod/m': '*' } })
			);
			expect(result.relaxations.map((r) => r.ruleId)).toEqual([
				'relax:extension',
				'relax:core-gate'
			]);
		});

		it('lists the versions that match but were excluded before the ones that do not', async () => {
			const repo = new MemoryRepo('t', [
				pkg('drupal/core', '11.3.0'),
				pkg('drupal/core', '11.2.0'),
				pkg('drupal/core', '11.1.0'),
				pkg('drupal/core', '11.0.0'),
				pkg('drupal/core', '10.5.6', { require: { 'composer-runtime-api': '^2.0' } })
			]);
			const error = await failure(
				solve(request(repo, { require: { 'drupal/core': '^10.5.6' } }))
			);
			const text = error.detail?.explanation as string;
			const hidden = text.indexOf(
				'10.5.6: requires composer-runtime-api ^2.0, which the target lacks'
			);
			const newest = text.indexOf('11.3.0: does not match ^10.5.6');
			expect(hidden).toBeGreaterThan(-1);
			expect(newest).toBeGreaterThan(hidden);
			expect(text).toContain('but cannot be used on this target');
			expect(text).toContain('11.1.0: does not match ^10.5.6');
			expect(text).not.toContain('11.0.0: does not match');
			expect(text).toContain('and 1 more');
		});
	});

	describe('real-fixture shapes', () => {
		it('widens a core gate on a module when the root pins core (essex)', async () => {
			const repo = new MemoryRepo('t', [
				pkg('drupal/core', '10.3.13'),
				pkg('drupal/core', '10.2.0'),
				pkg('drupal/cludo_search', '1.0.0-beta1', { require: { 'drupal/core': '~8.0' } })
			]);
			const result = await solve(
				request(repo, {
					require: { 'drupal/core': '10.3.13', 'drupal/cludo_search': '*' },
					minimumStability: 'beta'
				})
			);
			expect(versionsOf(result)).toEqual({
				'drupal/core': '10.3.13',
				'drupal/cludo_search': '1.0.0-beta1'
			});
			expect(result.relaxations.map((r) => [r.ruleId, r.original, r.effective])).toEqual([
				['relax:core-gate', '~8.0', '~8.0 || ~10.3.0']
			]);
		});

		it('prefers an older release that supports the root core over a newer one that does not', async () => {
			const repo = new MemoryRepo('t', [
				pkg('drupal/core', '9.1.0'),
				pkg('mod/m', '2.0.0', { require: { 'drupal/core': '^10' } }),
				pkg('mod/m', '1.0.0', { require: { 'drupal/core': '^9' } }),
				pkg('mod/only', '1.0.0', { require: { 'drupal/core': '^10' } })
			]);
			const result = await solve(
				request(repo, {
					require: { 'drupal/core': '9.1.0', 'mod/m': '*', 'mod/only': '*' }
				})
			);
			expect(versionsOf(result)['mod/m']).toBe('1.0.0');
			expect(result.relaxations.map((r) => r.requiredBy)).toEqual(['mod/only 1.0.0']);
		});

		it('keeps the gates it can when core is pinned by another package, not the root', async () => {
			const repo = new MemoryRepo('t', [
				pkg('drupal/core', '11.0.0'),
				pkg('drupal/core', '10.3.13'),
				pkg('drupal/core-recommended', '10.3.13', {
					require: { 'drupal/core': '10.3.13' }
				}),
				pkg('drupal/cludo_search', '1.0.0-beta1', { require: { 'drupal/core': '~8.0' } })
			]);
			const result = await solve(
				request(repo, {
					require: { 'drupal/core-recommended': '*', 'drupal/cludo_search': '*' },
					minimumStability: 'beta'
				})
			);
			expect(versionsOf(result)['drupal/core']).toBe('10.3.13');
			expect(result.relaxations.map((r) => [r.requiredBy, r.original, r.effective])).toEqual([
				['drupal/cludo_search 1.0.0-beta1', '~8.0', '~8.0 || ~10.3.0']
			]);
		});

		it('widens a core gate against a locked core', async () => {
			const lock = parseLock({
				'content-hash': 'x',
				packages: [
					{ name: 'drupal/core', version: '10.3.13', type: 'library', require: {} }
				],
				'packages-dev': []
			});
			const repo = new MemoryRepo('t', [
				pkg('drupal/core', '11.0.0'),
				pkg('drupal/cludo_search', '1.0.0-beta1', { require: { 'drupal/core': '~8.0' } })
			]);
			const result = await solve(
				request(repo, {
					require: { 'drupal/core': '^10.3', 'drupal/cludo_search': '*' },
					minimumStability: 'beta',
					locked: lock
				})
			);
			expect(versionsOf(result)['drupal/core']).toBe('10.3.13');
			expect(result.relaxations[0]?.effective).toBe('~8.0 || ~10.3.0');
		});

		it('accepts the php requirement of an exactly pinned old package without a relaxation (fflch)', async () => {
			const repo = new MemoryRepo('t', [
				pkg('dompdf/dompdf', 'v2.0.0', { require: { php: '^8.1' } }),
				pkg('dompdf/dompdf', 'v0.8.5', { require: { php: '^7.1' } })
			]);
			const result = await solve(
				request(repo, {
					require: { 'dompdf/dompdf': 'v0.8.5' },
					platform: { ...PLATFORM, php: '8.5.12' }
				})
			);
			expect(versionsOf(result)).toEqual({ 'dompdf/dompdf': 'v0.8.5' });
			expect(result.relaxations).toEqual([]);
			expect(result.warnings).toEqual([]);
		});

		it('lets the root replace its own requirement, self.version meaning the root version (open_social)', async () => {
			const root = {
				require: { 'goalgorilla/rich_text_json_exchange': 'self.version' },
				rootReplace: { 'goalgorilla/rich_text_json_exchange': 'self.version' }
			};
			const empty = new MemoryRepo('t', []);
			const result = await solve(request(empty, root));
			expect(result.packages).toEqual([]);
			expect(result.relaxations).toEqual([]);
			const versioned = await solve(request(empty, { ...root, rootVersion: '3.1.0' }));
			expect(versioned.relaxations).toEqual([]);
			const provided = await solve(
				request(empty, {
					require: { 'virt/v': '^2.0' },
					rootProvide: { 'virt/v': '2.1.0' }
				})
			);
			expect(provided.relaxations).toEqual([]);
		});
	});

	describe('php requirements', () => {
		const target = { ...PLATFORM, php: '8.5.12' };
		const passes = async (constraint: string) => {
			const repo = new MemoryRepo('t', [
				pkg('old/pkg', '1.0.0', { require: { php: constraint } })
			]);
			return solve(request(repo, { require: { 'old/pkg': '*' }, platform: target }));
		};

		it('counts only the lower bound, so old code is not gated by an upper bound', async () => {
			for (const constraint of [
				'^7.1',
				'<8',
				'~5.6.0',
				'7.4.*',
				'5.6.*',
				'>=5.3 <7',
				'^5.6 || ^7.0'
			]) {
				const result = await passes(constraint);
				expect(result.relaxations, constraint).toEqual([]);
				expect(versionsOf(result)).toEqual({ 'old/pkg': '1.0.0' });
			}
		});

		it('handles a dev-branch php constraint', async () => {
			expect((await passes('dev-main')).relaxations).toEqual([]);
		});

		it('fails a lower bound above the target with the plain explanation, then relaxes it', async () => {
			const repo = new MemoryRepo('t', [
				pkg('new/pkg', '1.0.0', { require: { php: '>=8.6' } })
			]);
			const result = await solve(
				request(repo, { require: { 'new/pkg': '*' }, platform: target })
			);
			expect(result.relaxations.map((r) => [r.ruleId, r.original, r.effective])).toEqual([
				['relax:php-gate', '>=8.6', '>=8.6 || ~8.5.0']
			]);
		});

		it('names the lower bound in the explanation of a failure it cannot relax', async () => {
			const repo = new MemoryRepo('t', [
				pkg('new/pkg', '1.0.0', { require: { php: '>=8.6', 'ext-json': '^9.0' } })
			]);
			const error = await failure(
				solve(request(repo, { require: { 'new/pkg': '*' }, platform: target }))
			);
			expect(error.detail?.explanation).toContain(
				'requires php >=8.6 but the target provides php 8.5.12'
			);
		});

		it('ignores a conflict on the php version and a requirement on hhvm', async () => {
			const repo = new MemoryRepo('t', [
				pkg('old/pkg', '1.0.0', { conflict: { php: '>=8.0' }, require: { hhvm: '>=3.0' } })
			]);
			const result = await solve(
				request(repo, {
					require: { 'old/pkg': '*', hhvm: '*' },
					platform: target
				})
			);
			expect(versionsOf(result)).toEqual({ 'old/pkg': '1.0.0' });
			expect(result.relaxations).toEqual([]);
		});

		it('applies the same rule to a root php requirement', async () => {
			const repo = new MemoryRepo('t', []);
			const ok = await solve(request(repo, { require: { php: '^7.4' }, platform: target }));
			expect(ok.relaxations).toEqual([]);
			const bad = await failure(
				solve(request(repo, { require: { php: '>=8.6' }, platform: target }))
			);
			expect(bad.detail?.explanation).toContain(
				'root requires php >=8.6 but the target provides php 8.5.12'
			);
		});
	});

	describe('packages no repository offers', () => {
		it('drops a root requirement as the last resort and says so', async () => {
			const repo = new MemoryRepo('t', [pkg('a/a', '1.0.0')]);
			const result = await solve(
				request(repo, { require: { 'a/a': '*', 'popperjs/popperjs': '^2.11' } })
			);
			expect(versionsOf(result)).toEqual({ 'a/a': '1.0.0' });
			expect(result.missingPackages).toEqual(['popperjs/popperjs']);
			expect(result.relaxations).toEqual([
				{
					ruleId: 'relax:missing-package',
					package: 'popperjs/popperjs',
					requiredBy: 'root',
					original: '^2.11',
					effective: '(dropped)',
					evidence:
						'popperjs/popperjs ^2.11 is required by the root package but no repository offers it'
				}
			]);
			expect(result.warnings).toEqual([
				'relax:missing-package: popperjs/popperjs ^2.11 is required by the root package but no repository offers it'
			]);
			expect(result.derived).toBe(true);
		});

		it('drops a dependency link, lists each name once and sorts them', async () => {
			const repo = new MemoryRepo('t', [
				pkg('a/a', '1.0.0', { require: { 'ghost/dep': '^1.0' } }),
				pkg('b/b', '1.0.0', { require: { 'ghost/dep': '^1.0', 'another/ghost': '*' } })
			]);
			const result = await solve(request(repo, { require: { 'a/a': '*', 'b/b': '*' } }));
			expect(result.missingPackages).toEqual(['another/ghost', 'ghost/dep']);
			expect(result.relaxations.filter((r) => r.package === 'ghost/dep')).toHaveLength(2);
			expect(result.relaxations[0]?.requiredBy).toBe('a/a 1.0.0');
			expect(versionsOf(result)).toEqual({ 'a/a': '1.0.0', 'b/b': '1.0.0' });
		});

		it('comes after every other step, and a solvable request never uses it', async () => {
			const repo = new MemoryRepo('t', [
				...core,
				pkg('mod/m', '1.0.0', { require: { 'drupal/core': '^10.0' } })
			]);
			const result = await solve(
				request(repo, {
					require: { 'drupal/core': '~11.4.0', 'mod/m': '*', 'ghost/pkg': '*' }
				})
			);
			expect(result.relaxations.map((r) => r.ruleId)).toEqual([
				'relax:core-gate',
				'relax:missing-package'
			]);
			const fine = await solve(
				request(repo, { require: { 'drupal/core': '^10.0', 'mod/m': '*' } })
			);
			expect(fine.missingPackages).toEqual([]);
			expect(fine.relaxations).toEqual([]);
		});
	});

	describe('error counters', () => {
		it('puts the counters on an Unsatisfiable error', async () => {
			const repo = new MemoryRepo('t', [
				pkg('a/a', '1.0.0', { require: { 'b/b': '^9.0' } }),
				pkg('b/b', '1.0.0')
			]);
			const error = await failure(solve(request(repo, { require: { 'a/a': '*' } })));
			const stats = error.detail?.stats as {
				decisions: number;
				wallMs: number;
				candidatesLoaded: number;
			};
			expect(stats.candidatesLoaded).toBeGreaterThan(0);
			expect(typeof stats.wallMs).toBe('number');
		});

		it('puts the counters on a BudgetExhausted error raised by a retry', async () => {
			const repo = new MemoryRepo('t', [
				...core,
				pkg('mod/m', '1.0.0', { require: { 'drupal/core': '^10.0' } })
			]);
			const error = await failure(
				solve(
					request(repo, {
						require: { 'drupal/core': '~11.4.0', 'mod/m': '*' },
						meter: meter({ maxDecisions: 0 })
					})
				)
			);
			expect(error.code).toBe('BudgetExhausted');
			expect(error.detail?.stats).toBeDefined();
		});
	});

	describe('what relaxation never does', () => {
		it('refuses a root link it cannot read', async () => {
			const repo = new MemoryRepo('t', [pkg('p/p', '1.0.0')]);
			const error = await failure(solve(request(repo, { require: { 'p/p': '~~1' } })));
			expect(error.code).toBe('UnsupportedFeature');
		});
	});
});

describe('search statistics', () => {
	it('reports where the search spent its decisions', async () => {
		const packages: Candidate[] = [];
		const require: Record<string, string> = {};
		for (let i = 0; i < 12; i++) {
			const name = `s/p${String(i).padStart(2, '0')}`;
			packages.push(pkg(name, '2.0.0'), pkg(name, '1.0.0'));
			require[name] = '*';
		}
		const result = await solve(request(new MemoryRepo('t', packages), { require }));
		const { stats } = result;
		expect(stats.attempts).toHaveLength(10);
		expect(stats.attempts.every((a) => a.attempts === 1)).toBe(true);
		expect(stats.attempts.map((a) => a.name)).toEqual(
			[...stats.attempts.map((a) => a.name)].sort()
		);
		expect(stats.decisions).toBe(12);
		expect(stats.maxDepth).toBe(11);
		expect(stats.candidatesLoaded).toBe(24);
		expect(stats.metadataRequests).toBe(12);
		expect(stats.backtracks).toBe(0);
		expect(stats.memoHits).toBe(0);
		expect(stats.wallMs).toBeGreaterThanOrEqual(0);
	});

	it('never has more fetches in flight than the budget allows', async () => {
		const packages: Candidate[] = [];
		const require: Record<string, string> = {};
		for (let i = 0; i < 40; i++) {
			const name = `f/p${String(i).padStart(2, '0')}`;
			packages.push(pkg(name, '1.0.0'));
			require[name] = '*';
		}
		const inner = new MemoryRepo('t', packages);
		let inFlight = 0;
		let peak = 0;
		const slow: SolverRepository = {
			name: 't',
			async versions(name) {
				inFlight++;
				peak = Math.max(peak, inFlight);
				try {
					await new Promise((resolve) => setTimeout(resolve, 1));
					return await inner.versions(name);
				} finally {
					inFlight--;
				}
			}
		};
		const result = await solve(
			request(slow, { require, meter: meter({ maxConcurrentFetches: 3 }) })
		);
		expect(Object.keys(versionsOf(result))).toHaveLength(40);
		expect(peak).toBe(3);
		expect(result.stats.peakInFlight).toBe(3);
	});

	it('orders the attempts by count, most first', async () => {
		const packages = [
			// only choosing r/r 3.0.0 shows that neither r/x version can live with its r/q
			pkg('r/r', '3.0.0', { require: { 'r/x': '*', 'r/q': '^3.0' } }),
			pkg('r/r', '2.0.0'),
			pkg('r/r', '1.0.0'),
			pkg('r/x', '2.0.0', { require: { 'r/q': '^1.0' } }),
			pkg('r/x', '1.0.0', { require: { 'r/q': '^2.0' } }),
			pkg('r/q', '3.0.0'),
			pkg('r/q', '2.0.0'),
			pkg('r/q', '1.0.0')
		];
		const result = await solve(
			request(new MemoryRepo('t', packages), { require: { 'r/r': '*' } })
		);
		expect(result.stats.attempts[0]).toEqual({ name: 'r/r', attempts: 2 });
		expect(result.stats.backtracks).toBe(1);
	});

	it('attaches the counters to a BudgetExhausted error', async () => {
		const packages: Candidate[] = [];
		const require: Record<string, string> = {};
		for (let i = 0; i < 6; i++) {
			packages.push(pkg(`n/n${i}`, '2.0.0'), pkg(`n/n${i}`, '1.0.0'));
			require[`n/n${i}`] = '*';
		}
		const error = await failure(
			solve(
				request(new MemoryRepo('t', packages), {
					require,
					meter: meter({ maxDecisions: 3 })
				})
			)
		);
		expect(error.code).toBe('BudgetExhausted');
		const stats = error.detail?.stats as { decisions: number; attempts: unknown[] };
		expect(stats.decisions).toBe(3);
		expect(stats.attempts).toHaveLength(3);
	});
});

describe('stability flags', () => {
	it('reads explicit flags and single unstable versions as Composer does', () => {
		expect(
			extractStabilityFlags(
				{
					'a/a': '@dev',
					'b/b': '1.x-dev',
					'c/c': '^1.0@beta || ^2.0',
					'd/d': 'dev-main as 1.0.0'
				},
				{ 'e/e': '2.0.0-RC1' },
				'stable'
			)
		).toEqual({ 'a/a': 20, 'b/b': 20, 'c/c': 10, 'd/d': 20, 'e/e': 5 });
		expect(extractStabilityFlags({ 'b/b': '1.x-dev' }, {}, 'dev')).toEqual({ 'b/b': 20 });
		expect(extractStabilityFlags({ 'b/b': '1.x-dev' }, {}, 'beta')).toEqual({ 'b/b': 20 });
		expect(extractStabilityFlags({ 'b/b': '1.0.0' }, {}, 'stable')).toEqual({});
	});
});

const VARBASE = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site';

function varbaseFixture() {
	if (!existsSync(`${VARBASE}/composer.lock`)) return undefined;
	const lock = parseLock(readFileSync(`${VARBASE}/composer.lock`, 'utf8'));
	const composer = JSON.parse(readFileSync(`${VARBASE}/composer.json`, 'utf8')) as Record<
		string,
		Record<string, string>
	>;
	const platform: Record<string, string> = {
		php: '8.5.0',
		'php-64bit': '8.5.0',
		'composer-plugin-api': '2.9.0',
		'composer-runtime-api': '2.2.0'
	};
	for (const p of [...lock.packages, ...lock.packagesDev]) {
		for (const name of Object.keys(p.require)) {
			if (/^(ext|lib)-/.test(name)) platform[name] = '99.0.0';
		}
	}
	return { lock, composer, platform };
}

describe.skipIf(!existsSync(`${VARBASE}/composer.lock`))('Varbase oracle', () => {
	const fx = varbaseFixture() as NonNullable<ReturnType<typeof varbaseFixture>>;
	const all = fx ? [...fx.lock.packages, ...fx.lock.packagesDev].map(candidateOfLocked) : [];
	const repo = new MemoryRepo('varbase', all);
	const base = () =>
		request(repo, {
			require: fx.composer.require as Record<string, string>,
			platform: fx.platform,
			minimumStability: 'dev',
			preferStable: true,
			dev: true
		});

	it('selects exactly the lock package set without backtracking', async () => {
		repo.requests.length = 0;
		const result = await solve(base());
		expect(Object.fromEntries(result.packages.map((c) => [c.name, c.version]))).toEqual(
			Object.fromEntries(fx.lock.packages.map((p) => [p.name, p.version]))
		);
		expect(result.packagesDev).toEqual([]);
		expect(result.stats.backtracks).toBe(0);
	});

	it('makes no metadata request when the lock covers the request', async () => {
		repo.requests.length = 0;
		const result = await solve({ ...base(), locked: fx.lock });
		expect(repo.requests).toEqual([]);
		expect(result.stats.metadataRequests).toBe(0);
		expect(result.packages).toHaveLength(fx.lock.packages.length);
		expect(result.reused).toHaveLength(fx.lock.packages.length);
	});
});

// Composer comparison. It needs the composer binary and writes to a temp directory, so it only
// runs with ORACLE=1 and is meant for the paisley-park rig.
describe.skipIf(process.env.ORACLE !== '1')('Composer comparison', () => {
	const synthetic: { title: string; require: Record<string, string>; packages: Candidate[] }[] = [
		{
			title: 'diamond with one valid version of the shared package',
			require: { 'a/a': '*', 'b/b': '*' },
			packages: [
				pkg('a/a', '1.0.0', { require: { 'c/c': '^1.0' } }),
				pkg('b/b', '1.0.0', { require: { 'c/c': '>=1.1 <2.0' } }),
				pkg('c/c', '1.1.0'),
				pkg('c/c', '2.0.0'),
				pkg('c/c', '1.0.0')
			]
		},
		{
			title: 'virtual requirement satisfied by one provider',
			require: { 'app/x': '*', 'mono/mono': '*' },
			packages: [
				pkg('app/x', '1.0.0', { require: { 'psr/impl': '^1.0' } }),
				pkg('mono/mono', '1.0.0', { provide: { 'psr/impl': '1.0.0' } })
			]
		},
		{
			title: 'replace satisfies the replaced name',
			require: { 'big/suite': '*', 'dep/d': '*' },
			packages: [
				pkg('big/suite', '1.0.0', { replace: { 'old/part': 'self.version' } }),
				pkg('dep/d', '1.0.0', { require: { 'old/part': '^1.0' } })
			]
		}
	];

	for (const item of synthetic) {
		it(`picks the set Composer picks: ${item.title}`, async () => {
			const dir = mkdtempSync(join(tmpdir(), 'bs-solver-'));
			const composerJson = {
				repositories: [
					{ 'packagist.org': false },
					{
						type: 'package',
						package: item.packages.map((c) => ({
							name: c.name,
							version: c.version,
							require: c.require,
							provide: c.provide,
							replace: c.replace,
							conflict: c.conflict,
							dist: { type: 'zip', url: 'https://example.invalid/x.zip' }
						}))
					}
				],
				require: item.require,
				'minimum-stability': 'stable'
			};
			writeFileSync(join(dir, 'composer.json'), JSON.stringify(composerJson));
			const out = execFileSync(
				'composer',
				['update', '--dry-run', '--no-interaction', '--no-plugins', '--no-scripts'],
				{ cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
			);
			const composerSet = [...out.matchAll(/Installing ([a-z0-9/_.-]+) \(([^)]+)\)/g)]
				.map((m) => `${m[1]} ${m[2]}`)
				.sort();
			const result = await solve(
				request(new MemoryRepo('t', item.packages), { require: item.require })
			);
			const ours = result.packages.map((c) => `${c.name} ${c.version}`).sort();
			expect(ours).toEqual(composerSet);
		});
	}
});
