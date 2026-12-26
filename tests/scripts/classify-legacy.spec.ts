import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	classifyComposer,
	classifyMake,
	markdown,
	recordRepositories,
	replayComposer,
	TARGET_PLATFORM,
	type ComposerInput
} from '../../scripts/classify-legacy';
import type { Candidate, Repository, RepositoryEntry, SolverRepository } from '../../src/composer';
import { repositoriesWithWarnings } from '../../src/composer';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { BuildsmithError } from '../../src/core/errors';
import { createMemoryHost } from '../../src/hosts/memory';

const PACKAGIST = 'https://repo.packagist.org';
const OTHER = 'https://registry.example.test';

function cand(name: string, version: string, require: Record<string, string> = {}): Candidate {
	return {
		name,
		version,
		type: 'library',
		require,
		autoload: {},
		bin: [],
		extra: {},
		raw: { name, version, require, type: 'library' },
		conflict: {},
		replace: {},
		provide: {}
	};
}

function fakeRepo(name: string, packages: Candidate[], meter?: BudgetMeter): Repository {
	return {
		name,
		async versions(wanted) {
			meter?.spend('requests');
			const list = packages.filter((p) => p.name === wanted);
			return list.length > 0 ? list : null;
		}
	};
}

/**
 * The build step for a test: the fake repositories stand in for the network, and the skipped list
 * comes from the real reader, which makes no request for a skipped type.
 */
/** A repository that also answers the providers hook from `answers`, as Packagist's providers API does. */
function withProviders(repo: Repository, answers: Record<string, string[]>): SolverRepository {
	return {
		name: repo.name,
		versions: (name, signal) => repo.versions(name, signal),
		async providers(name) {
			return answers[name] ?? [];
		}
	};
}

function built(composerJson: Record<string, unknown>, repositories: RepositoryEntry[]) {
	return () => ({
		repositories,
		skipped: repositoriesWithWarnings(composerJson, {
			host: createMemoryHost(),
			meter: new BudgetMeter(defaultBudget('latency'))
		}).skipped
	});
}

function input(
	composerJson: Record<string, unknown>,
	buildRepositories: ComposerInput['buildRepositories'],
	extra: Partial<ComposerInput> = {}
): ComposerInput {
	return {
		id: 'fixture',
		composerJson,
		platform: TARGET_PLATFORM,
		buildRepositories,
		meter: new BudgetMeter(defaultBudget('latency')),
		...extra
	};
}

describe('root fields and providers', () => {
	it('solves a name no repository holds by asking the providers hook', async () => {
		const impl = { ...cand('acme/impl', '1.0.0'), provide: { 'acme/virtual': '1.0.0' } };
		const packagist = withProviders(fakeRepo(PACKAGIST, [impl]), {
			'acme/virtual': ['acme/impl']
		});
		const composerJson = { require: { 'acme/virtual': '^1.0' } };
		const result = await classifyComposer(
			input(composerJson, built(composerJson, [{ repository: packagist }]))
		);
		expect(result.class).toBe('solved');
		expect(result.packages).toBe(1);
	});

	it('passes the root replace to the solver, so a replaced name needs no repository', async () => {
		const composerJson = {
			require: { 'acme/a': '^1.0', 'acme/b': '^1.0' },
			replace: { 'acme/b': '1.0.0' }
		};
		const packagist = fakeRepo(PACKAGIST, [cand('acme/a', '1.0.0')]);
		const result = await classifyComposer(
			input(composerJson, built(composerJson, [{ repository: packagist }]))
		);
		expect(result.class).toBe('solved');
		expect(result.packages).toBe(1);
	});
});

describe('stats on a budget stop', () => {
	it('carries the solver counters when the decisions budget runs out', async () => {
		const composerJson = { require: { 'acme/a': '^1.0' } };
		const packagist = fakeRepo(PACKAGIST, [cand('acme/a', '1.0.0'), cand('acme/a', '1.1.0')]);
		const result = await classifyComposer(
			input(composerJson, built(composerJson, [{ repository: packagist }]), {
				meter: new BudgetMeter({ ...defaultBudget('latency'), maxDecisions: 0 })
			})
		);
		expect(result.class).toBe('budget-exhausted');
		expect(result.stats?.decisions).toBeGreaterThanOrEqual(0);
		expect(result.stats?.attempts.length).toBeLessThanOrEqual(3);
	});
});

describe('stats on an unsolvable set', () => {
	it('carries the solver counters with the explanation', async () => {
		const composerJson = { require: { 'acme/a': '^1.0' } };
		const packagist = fakeRepo(PACKAGIST, [
			cand('acme/a', '1.0.0', { 'acme/b': '^2.0' }),
			cand('acme/b', '1.0.0')
		]);
		const result = await classifyComposer(
			input(composerJson, built(composerJson, [{ repository: packagist }]))
		);
		expect(result.class).toBe('unsolvable');
		expect(result.stats?.decisions).toBeGreaterThanOrEqual(0);
	});
});

describe('record and replay', () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'classify-record-'));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
		vi.unstubAllGlobals();
	});

	/** Records one synthetic fixture with a providers hook and a second repository, and returns the live result. */
	async function recordFixture() {
		const impl = { ...cand('acme/impl', '1.0.0'), provide: { 'acme/virtual': '1.0.0' } };
		const packagist = withProviders(
			fakeRepo(PACKAGIST, [cand('acme/a', '1.2.0', { 'acme/b': '^2.0' }), impl]),
			{ 'acme/virtual': ['acme/impl'] }
		);
		const other = fakeRepo(OTHER, [cand('acme/b', '2.0.0')]);
		const composerJson = { require: { 'acme/a': '^1.0', 'acme/virtual': '^1.0' } };
		const entries = built(composerJson, [{ repository: packagist }, { repository: other }])();
		const fixture = join(dir, 'fx');
		const rec = recordRepositories(entries, fixture, 'sha256:test');
		const recorded = await classifyComposer(input(composerJson, () => rec.built, { id: 'fx' }));
		rec.finish();
		writeFileSync(join(fixture, 'composer.json'), JSON.stringify(composerJson));
		return { fixture, recorded };
	}

	/** The result without the wall time, which differs between runs. */
	function stable(result: unknown): unknown {
		return JSON.parse(
			JSON.stringify(result, (key, value) => (key === 'wallMs' ? undefined : value))
		);
	}

	it('replays a recorded solve to the same result', async () => {
		const { fixture, recorded } = await recordFixture();
		expect(recorded.class).toBe('solved');
		expect(recorded.packages).toBe(3);
		const replayed = await replayComposer(fixture, 'fx');
		expect(stable(replayed)).toEqual(stable(recorded));
	});

	it('makes no fetch call while replaying', async () => {
		const { fixture } = await recordFixture();
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);
		await replayComposer(fixture, 'fx');
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe('markdown', () => {
	it('keeps a require-dev relaxation in its own cell, so the row is as wide as the header', () => {
		const row = {
			id: 'x',
			kind: 'composer',
			class: 'solved',
			solveClass: 'solved',
			packages: 1,
			relaxations: ['relax:stability of acme/a'],
			requireDev: { class: 'solved', packages: 1, relaxations: ['relax:core-gate'] },
			meter: {}
		};
		const [header, , data] = markdown([row]).trim().split('\n');
		expect(data?.split(' | ').length).toBe(header?.split(' | ').length);
	});
});

describe('classifyComposer', () => {
	it('solved: counts packages and the repositories that supplied them', async () => {
		const packagist = fakeRepo(PACKAGIST, [cand('acme/a', '1.2.0', { 'acme/b': '^2.0' })]);
		const other = fakeRepo(OTHER, [cand('acme/b', '2.0.0')]);
		const composerJson = { require: { 'acme/a': '^1.0' } };
		const result = await classifyComposer(
			input(
				composerJson,
				built(composerJson, [{ repository: packagist }, { repository: other }])
			)
		);
		expect(result.class).toBe('solved');
		expect(result.packages).toBe(2);
		expect(result.fromOtherRepositories).toBe(1);
		expect(result.lock).toBeUndefined();
	});

	it('passes the vcs reader warnings through the result', async () => {
		const composerJson = { require: { 'acme/a': '^1.0' } };
		const packagist = fakeRepo(PACKAGIST, [cand('acme/a', '1.0.0')]);
		const warnings = [
			{
				url: 'https://example.test/x.git',
				ref: 'main',
				reason: 'trailing comma',
				action: 'repaired' as const
			}
		];
		const result = await classifyComposer(
			input(composerJson, () => ({
				repositories: [{ repository: packagist }],
				skipped: [],
				warnings
			}))
		);
		expect(result.vcsWarnings).toEqual(warnings);
	});

	it('solves past a package no repository offers and reports it as a relaxation', async () => {
		const composerJson = { require: { 'acme/missing': '^1.0' } };
		const result = await classifyComposer(
			input(composerJson, built(composerJson, [{ repository: fakeRepo(PACKAGIST, []) }]))
		);
		expect(result.class).toBe('solved');
		expect(result.relaxations?.join('\n')).toContain(
			'relax:missing-package: acme/missing ^1.0'
		);
	});

	it('solves through a drupal/core conflict and records the relaxation it applied', async () => {
		const packagist = fakeRepo(PACKAGIST, [
			cand('drupal/core', '10.5.6'),
			cand('drupal/core-composer-scaffold', '11.0.0', { 'drupal/core': '^11.0' })
		]);
		const composerJson = {
			require: { 'drupal/core': '^10.5.6', 'drupal/core-composer-scaffold': '^11' }
		};
		const result = await classifyComposer(
			input(composerJson, built(composerJson, [{ repository: packagist }]))
		);
		expect(result.class).toBe('solved');
		expect(result.relaxations?.some((line) => line.startsWith('relax:'))).toBe(true);
		expect(result.coreVersion).toBe('10.5.6');
		expect(result.stats).toBeDefined();
		expect(result.missingExtensions).toEqual([]);
	});

	it('skips an svn repository, reports it, and solves without it', async () => {
		const packagist = fakeRepo(PACKAGIST, [cand('acme/a', '1.0.0')]);
		const composerJson = {
			require: { 'acme/a': '^1.0' },
			repositories: [{ type: 'svn', url: 'https://svn.example.test/acme' }]
		};
		const result = await classifyComposer(
			input(composerJson, built(composerJson, [{ repository: packagist }]))
		);
		expect(result.class).toBe('solved');
		expect(result.packages).toBe(1);
		expect(result.skipped).toEqual([
			expect.objectContaining({ type: 'svn', url: 'https://svn.example.test/acme' })
		]);
	});

	it('budget-exhausted: a request limit stops the solve and is recorded as such', async () => {
		const meter = new BudgetMeter({ ...defaultBudget('latency'), maxRequests: 0 });
		const composerJson = { require: { 'acme/a': '^1.0' } };
		const result = await classifyComposer(
			input(
				composerJson,
				built(composerJson, [
					{ repository: fakeRepo(PACKAGIST, [cand('acme/a', '1.0.0')], meter) }
				]),
				{ meter }
			)
		);
		expect(result.class).toBe('budget-exhausted');
		expect(result.message).toContain('requests');
	});

	it('no-lock path: a fixture without composer.lock has no lock result', async () => {
		const composerJson = { require: { 'acme/a': '^1.0' } };
		const result = await classifyComposer(
			input(
				composerJson,
				built(composerJson, [
					{ repository: fakeRepo(PACKAGIST, [cand('acme/a', '1.0.0')]) }
				])
			)
		);
		expect(result.class).toBe('solved');
		expect(result.lock).toBeUndefined();
	});

	it('require-dev: the second solve includes the dev package and is recorded beside the first', async () => {
		const packagist = fakeRepo(PACKAGIST, [cand('acme/a', '1.0.0'), cand('acme/dev', '1.0.0')]);
		const composerJson = {
			require: { 'acme/a': '^1.0' },
			'require-dev': { 'acme/dev': '^1.0' }
		};
		const result = await classifyComposer(
			input(composerJson, built(composerJson, [{ repository: packagist }]), {
				requireDev: true
			})
		);
		expect(result.packages).toBe(1);
		expect(result.requireDev?.class).toBe('solved');
		expect(result.devPackages).toBe(0);
		expect(result.requireDev?.packages).toBe(1);
		expect(result.requireDev?.devPackages).toBe(1);
	});

	it('solved-from-lock: replays the lock and counts dist hosts without downloading', async () => {
		const lockText = JSON.stringify({
			'content-hash': 'abc',
			'minimum-stability': 'stable',
			'prefer-stable': false,
			platform: {},
			'platform-dev': {},
			packages: [
				{
					name: 'acme/a',
					version: '1.2.0',
					type: 'library',
					dist: {
						type: 'zip',
						url: 'https://api.github.com/repos/acme/a/zipball/abc',
						reference: 'abc'
					}
				}
			],
			'packages-dev': [],
			aliases: []
		});
		const composerJson = { require: { 'acme/a': '^1.0' } };
		const result = await classifyComposer(
			input(
				composerJson,
				built(composerJson, [
					{ repository: fakeRepo(PACKAGIST, [cand('acme/a', '1.2.0')]) }
				]),
				{ lockText }
			)
		);
		expect(result.class).toBe('solved-from-lock');
		expect(result.solveClass).toBe('solved');
		expect(result.lock?.class).toBe('solved-from-lock');
		expect(result.lock?.packages).toBe(1);
		expect(result.lock?.dists).toBe(1);
		expect(result.lock?.hosts).toEqual({ 'api.github.com': 1 });
	});

	it('a skipped repository still replays the lock, and the skip is reported', async () => {
		const lockText = JSON.stringify({
			'content-hash': 'abc',
			'minimum-stability': 'stable',
			'prefer-stable': false,
			platform: {},
			'platform-dev': {},
			packages: [
				{
					name: 'acme/a',
					version: '1.2.0',
					type: 'library',
					dist: { type: 'zip', url: 'https://api.github.com/x.zip', reference: 'abc' }
				}
			],
			'packages-dev': [],
			aliases: []
		});
		const composerJson = {
			require: { 'acme/a': '^1.0' },
			repositories: [{ type: 'svn', url: 'https://svn.example.test/acme' }]
		};
		const result = await classifyComposer(
			input(
				composerJson,
				built(composerJson, [
					{ repository: fakeRepo(PACKAGIST, [cand('acme/a', '1.2.0')]) }
				]),
				{ lockText }
			)
		);
		expect(result.solveClass).toBe('solved');
		expect(result.class).toBe('solved-from-lock');
		expect(result.skipped).toHaveLength(1);
		expect(result.lock?.packages).toBe(1);
	});
});

describe('classifyMake', () => {
	const read = (files: Record<string, string>) => async (path: string) => {
		const text = files[path];
		if (text === undefined) throw new Error(`no fixture for ${path}`);
		return text;
	};

	it('planned: counts projects, libraries, patches and git downloads outside the registry', async () => {
		const make = [
			'core = 7.x',
			'projects[views][version] = 3.0',
			'projects[views][patch][] = https://example.test/views.patch',
			'projects[navbar][download][type] = git',
			'projects[navbar][download][url] = https://git.drupalcode.org/project/navbar.git',
			'projects[navbar][download][revision] = 455f81d',
			'libraries[backbone][download][type] = get',
			'libraries[backbone][download][url] = https://e.test/backbone.zip',
			''
		].join('\n');
		const result = await classifyMake({
			id: 'fixture',
			entry: 'drupal-org.make',
			read: read({ 'drupal-org.make': make })
		});
		expect(result.class).toBe('planned');
		expect(result.projects).toBe(2);
		expect(result.libraries).toBe(1);
		expect(result.patches).toBe(1);
		expect(result.unpinned).toEqual([]);
		expect(result.gitOutsideRegistry).toEqual(['navbar']);
	});

	it('repairs a malformed line and counts the repair as a warning', async () => {
		const make = [
			'core = 7.x',
			'projects[service_links][version] = 2.x-dev',
			'projects[service_links]download][branch] = 7.x-2.x',
			''
		].join('\n');
		const result = await classifyMake({
			id: 'fixture',
			entry: 'drupal-org.make',
			read: read({ 'drupal-org.make': make })
		});
		expect(result.class).toBe('planned');
		expect(result.projects).toBe(1);
		expect(result.warnings?.repaired).toBeGreaterThanOrEqual(1);
	});

	it('reads a YAML make file that carries a .make name', async () => {
		const make = [
			'---',
			"api: '2'",
			'core: 7.x',
			'projects:',
			'  views:',
			"    version: '3.0'",
			''
		].join('\n');
		const result = await classifyMake({
			id: 'fixture',
			entry: 'drupal-org.make',
			read: read({ 'drupal-org.make': make })
		});
		expect(result.class).toBe('planned');
		expect(result.projects).toBe(1);
	});

	it('refused: a make file with no core branch is refused with its first message', async () => {
		const result = await classifyMake({
			id: 'fixture',
			entry: 'drupal-org.make',
			read: read({ 'drupal-org.make': 'projects[views][version] = 3.0\n' })
		});
		expect(result.class).toBe('refused');
		expect(result.message).toBeDefined();
	});

	it('refused: shell syntax in a make value is a policy refusal', async () => {
		const result = await classifyMake({
			id: 'fixture',
			entry: 'drupal-org.make',
			read: read({
				'drupal-org.make':
					'core = 7.x\nprojects[views][version] = 3.0\nprojects[views][subdir] = $(id)\n'
			})
		});
		expect(result.class).toBe('refused');
		expect(result.message).toContain('shell syntax');
	});
});

describe('require-dev and merge-plugin includes', () => {
	const packagist = fakeRepo(PACKAGIST, [
		cand('drupal/webform', '6.0.0', { 'popperjs/popperjs': '^2.11' })
	]);
	const popper = fakeRepo('popper', [cand('popperjs/popperjs', '2.11.8')]);
	const libraries = JSON.stringify({ repositories: { popperjs: { type: 'package' } } });
	const composerJson = {
		require: { 'drupal/webform': '^6.0' },
		extra: { 'merge-plugin': { include: ['vendor/drupal/webform/composer.libraries.json'] } }
	};
	/** The popperjs repository appears only once a merged file names it, as the include does. */
	const buildRepositories = (cj: Record<string, unknown>) => {
		const repos: RepositoryEntry[] = [{ repository: packagist }];
		const named = cj.repositories as Record<string, unknown> | undefined;
		if (named && 'popperjs' in named) repos.push({ repository: popper });
		return { repositories: repos, skipped: [] };
	};
	const includes = (text = libraries) =>
		vi.fn(async () => new Map([['vendor/drupal/webform/composer.libraries.json', text]]));

	it('reads the includes, then re-solves over the merged repositories', async () => {
		const readIncludes = includes();
		const result = await classifyComposer(
			input(composerJson, buildRepositories, { readIncludes })
		);
		const before = await classifyComposer(input(composerJson, buildRepositories));
		expect(before.relaxations?.join('\n')).toContain('popperjs/popperjs');
		expect(result.relaxations ?? []).toEqual([]);
		expect(result.packages).toBe(2);
		expect(result.merge?.merged).toEqual(['vendor/drupal/webform/composer.libraries.json']);
		expect(result.merge?.passes).toBe(2);
		expect(result.merge?.solves).toHaveLength(2);
		expect(readIncludes).toHaveBeenCalledTimes(2);
	});

	it('hands the reader the packages the first solve selected', async () => {
		const readIncludes = includes();
		await classifyComposer(input(composerJson, buildRepositories, { readIncludes }));
		const [lock] = readIncludes.mock.calls[0] as unknown as [{ packages: { name: string }[] }];
		expect(lock.packages.map((pkg) => pkg.name)).toEqual(['drupal/webform']);
	});

	it('stops after one pass when the includes add nothing', async () => {
		const readIncludes = includes('{}');
		const result = await classifyComposer(
			input(composerJson, buildRepositories, { readIncludes })
		);
		expect(result.merge?.passes).toBe(1);
		expect(result.merge?.solves).toHaveLength(1);
		expect(result.packages).toBe(1);
	});

	it('records a failed read as the row error and does not solve', async () => {
		const readIncludes = vi.fn(async () => {
			throw new BuildsmithError('NetworkFailure', 'dist returned 404');
		});
		const result = await classifyComposer(
			input(composerJson, buildRepositories, { readIncludes })
		);
		expect(result.merge?.error).toBe('dist returned 404');
		expect(result.class).toBe('network-error');
		expect(result.packages).toBeUndefined();
	});

	it('leaves requireDev out of the row unless the flag is set', async () => {
		const withDev = { ...composerJson, 'require-dev': { 'acme/dev': '^1.0' } };
		const result = await classifyComposer(
			input(withDev, built(withDev, [{ repository: packagist }]))
		);
		expect(result.requireDev).toBeUndefined();
	});
});
