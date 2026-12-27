import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseLock, type ParsedLock } from '../../src/composer/lock';
import { checkPatchSet, resolveComposerPatches, type PatchSet } from '../../src/composer/patches';
import { isBuildsmithError } from '../../src/core/errors';

const SITE = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site';
const ORACLE_PRESENT = existsSync(join(SITE, 'composer.lock'));
const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);
const PREFER = { lock: 'prefer' as const };

function lockOf(packages: unknown[] = []): ParsedLock {
	return parseLock({ 'content-hash': 'x', packages });
}

function depPackage(name: string, patches: unknown): unknown {
	return { name, version: '1.0.0', type: 'library', extra: { patches } };
}

function codeOf(call: () => unknown): string | undefined {
	try {
		call();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'not-a-BuildsmithError';
	}
	return undefined;
}

describe('resolveComposerPatches: root and patches file', () => {
	it('reads compact root patches at the default depth of 1', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: { patches: { 'drupal/foo': { 'fix a': 'https://p.test/a.patch' } } }
			},
			lock: lockOf(),
			policy: PREFER
		});
		expect(set.get('drupal/foo')).toEqual([
			{ description: 'fix a', url: 'https://p.test/a.patch', depth: 1, source: 'root' }
		]);
	});

	it('reads expanded root patches with their sha256 and depth', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: {
					patches: {
						'drupal/foo': [
							{
								description: 'fix a',
								url: 'https://p.test/a.patch',
								sha256: SHA,
								depth: 3
							}
						]
					}
				}
			},
			lock: lockOf(),
			policy: PREFER
		});
		expect(set.get('drupal/foo')).toEqual([
			{
				description: 'fix a',
				url: 'https://p.test/a.patch',
				sha256: SHA,
				depth: 3,
				source: 'root'
			}
		]);
	});

	it('reads the patches file under the name the root selects, and no other', () => {
		const composerJson = {
			extra: {
				'patches-file': 'local.json',
				patches: {}
			}
		};
		const files = {
			'local.json': { patches: { 'drupal/foo': { 'fix b': 'https://p.test/b.patch' } } },
			'patches.json': { patches: { 'drupal/bar': { 'fix c': 'https://p.test/c.patch' } } }
		};
		const set = resolveComposerPatches({ composerJson, lock: lockOf(), files, policy: PREFER });
		expect([...set.keys()]).toEqual(['drupal/foo']);
		expect(set.get('drupal/foo')?.[0]?.source).toBe('file');
	});

	it('reads the default patches.json when the root names no file', () => {
		const files = {
			'patches.json': { patches: { 'drupal/bar': { c: 'https://p.test/c.patch' } } }
		};
		const set = resolveComposerPatches({
			composerJson: {},
			lock: lockOf(),
			files,
			policy: PREFER
		});
		expect(set.get('drupal/bar')?.[0]?.source).toBe('file');
	});

	it('treats an empty root patches list as no patches', () => {
		const set = resolveComposerPatches({
			composerJson: { extra: { patches: [] } },
			lock: lockOf(),
			policy: PREFER
		});
		expect(set.size).toBe(0);
	});
});

describe('resolveComposerPatches: project-relative paths', () => {
	it('reads a scheme-less root path as a project file, the same as local:', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: { patches: { 'drupal/gin': { 'fix a': 'patches/gin.patch' } } }
			},
			lock: lockOf(),
			policy: PREFER
		});
		expect(set.get('drupal/gin')).toEqual([
			{
				description: 'fix a',
				url: 'local:patches/gin.patch',
				depth: 1,
				source: 'root'
			}
		]);
	});

	it('strips a leading ./ and reads a patches-file path as a project file', () => {
		const set = resolveComposerPatches({
			composerJson: { extra: { 'patches-file': 'p.json' } },
			lock: lockOf(),
			policy: PREFER,
			files: { 'p.json': { patches: { 'drupal/gin': { 'fix b': './patches/b.patch' } } } }
		});
		expect(set.get('drupal/gin')?.[0]).toMatchObject({
			url: 'local:patches/b.patch',
			source: 'file'
		});
	});

	it('refuses a scheme-less path from a dependency', () => {
		const lock = lockOf([depPackage('vendor/evil', { 'drupal/a': { x: 'patches/a.patch' } })]);
		expect(
			codeOf(() =>
				resolveComposerPatches({
					composerJson: { extra: { 'allowed-dependency-patches': ['vendor/*'] } },
					lock,
					policy: PREFER
				})
			)
		).toBe('PolicyDenied');
	});

	it('refuses a root path that leaves the project', () => {
		for (const url of ['../secrets.patch', 'patches/../../x.patch', '/etc/passwd.patch']) {
			expect(
				codeOf(() =>
					resolveComposerPatches({
						composerJson: { extra: { patches: { 'drupal/gin': { x: url } } } },
						lock: lockOf(),
						policy: PREFER
					})
				)
			).toBe('PolicyDenied');
		}
	});

	it('matches a patches-ignore entry written as a relative path', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: {
					patches: { 'drupal/gin': { 'fix a': 'patches/gin.patch' } },
					'patches-ignore': { 'drupal/gin': { 'fix a': 'patches/gin.patch' } }
				}
			},
			lock: lockOf(),
			policy: PREFER
		});
		expect(set.size).toBe(0);
	});
});

describe('resolveComposerPatches: dependencies', () => {
	const lock = lockOf([
		depPackage('vendor/allowed', { 'drupal/a': { 'fix a': 'https://p.test/a.patch' } }),
		depPackage('vendor/other', { 'drupal/b': { 'fix b': 'https://p.test/b.patch' } }),
		depPackage('vendor/ignored', { 'drupal/c': { 'fix c': 'https://p.test/c.patch' } })
	]);

	it('reads dependency patches only from packages the allow list names', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: {
					'composer-patches': {
						'allowed-dependency-patches': ['vendor/allowed', 'vendor/ignored']
					}
				}
			},
			lock,
			policy: PREFER
		});
		expect([...set.keys()].sort()).toEqual(['drupal/a', 'drupal/c']);
		expect(set.get('drupal/a')?.[0]?.source).toBe('dependency:vendor/allowed');
	});

	it('reads every dependency when no allow list is set, minus the ignore list globs', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: { 'composer-patches': { 'ignore-dependency-patches': ['vendor/ign*'] } }
			},
			lock,
			policy: PREFER
		});
		expect([...set.keys()].sort()).toEqual(['drupal/a', 'drupal/b']);
	});

	it('reads only the varbase-patches defaults when that plugin is locked and no allow list is set', () => {
		const withPlugin = lockOf([
			depPackage('vardot/varbase-patches', {
				'drupal/a': { 'fix a': 'https://p.test/a.patch' }
			}),
			depPackage('vardot/drupal-core-patches', {
				'drupal/core': { 'fix core': 'https://p.test/core.patch' }
			}),
			depPackage('vendor/other', { 'drupal/b': { 'fix b': 'https://p.test/b.patch' } })
		]);
		const set = resolveComposerPatches({ composerJson: {}, lock: withPlugin, policy: PREFER });
		expect([...set.keys()].sort()).toEqual(['drupal/a', 'drupal/core']);
	});

	it('keeps an explicit allow list over the varbase-patches defaults', () => {
		const withPlugin = lockOf([
			depPackage('vardot/varbase-patches', {
				'drupal/a': { 'fix a': 'https://p.test/a.patch' }
			}),
			depPackage('vendor/other', { 'drupal/b': { 'fix b': 'https://p.test/b.patch' } })
		]);
		const set = resolveComposerPatches({
			composerJson: {
				extra: { 'composer-patches': { 'allowed-dependency-patches': ['vendor/other'] } }
			},
			lock: withPlugin,
			policy: PREFER
		});
		expect([...set.keys()]).toEqual(['drupal/b']);
	});

	it('drops patches-ignore entries in the 2.x shape, scoped to the named dependency', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: {
					'patches-ignore': {
						'vendor/allowed': { 'drupal/a': { 'fix a': 'https://p.test/a.patch' } }
					}
				}
			},
			lock,
			policy: PREFER
		});
		expect(set.has('drupal/a')).toBe(false);
		expect(set.has('drupal/b')).toBe(true);
	});

	it('drops patches-ignore entries in the 1.x shape, keyed by package', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: { 'patches-ignore': { 'drupal/b': { 'fix b': 'https://p.test/b.patch' } } }
			},
			lock,
			policy: PREFER
		});
		expect(set.has('drupal/b')).toBe(false);
		expect(set.has('drupal/a')).toBe(true);
	});
});

describe('resolveComposerPatches: depths', () => {
	it('uses the explicit depth, then package-depths, then drupal/core 2, then default-patch-depth', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: {
					'composer-patches': {
						'default-patch-depth': 4,
						'package-depths': { 'drupal/x': 5 }
					},
					patches: {
						'drupal/x': { one: 'https://p.test/1.patch' },
						'drupal/core': { two: 'https://p.test/2.patch' },
						'drupal/y': { three: 'https://p.test/3.patch' },
						'drupal/z': [
							{ description: 'four', url: 'https://p.test/4.patch', depth: 7 }
						]
					}
				}
			},
			lock: lockOf(),
			policy: PREFER
		});
		expect(set.get('drupal/x')?.[0]?.depth).toBe(5);
		expect(set.get('drupal/core')?.[0]?.depth).toBe(2);
		expect(set.get('drupal/y')?.[0]?.depth).toBe(4);
		expect(set.get('drupal/z')?.[0]?.depth).toBe(7);
	});

	it('reads a composer-patches 1.x patchLevel as the package depth', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: {
					patchLevel: { 'drupal/x': '-p3' },
					patches: { 'drupal/x': { one: 'https://p.test/1.patch' } }
				}
			},
			lock: lockOf(),
			policy: PREFER
		});
		expect(set.get('drupal/x')?.[0]?.depth).toBe(3);
	});
});

describe('resolveComposerPatches: duplicates, caps, frozen mode', () => {
	it('drops a repeated url or sha256 for one package and keeps the first', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: {
					patches: {
						'drupal/x': [
							{ description: 'one', url: 'https://p.test/a.patch', sha256: SHA },
							{ description: 'same url', url: 'https://p.test/a.patch' },
							{
								description: 'same digest',
								url: 'https://p.test/b.patch',
								sha256: SHA
							},
							{ description: 'two', url: 'https://p.test/c.patch', sha256: SHA2 }
						]
					}
				}
			},
			lock: lockOf(),
			policy: PREFER
		});
		expect(set.get('drupal/x')?.map((spec) => spec.description)).toEqual(['one', 'two']);
	});

	it('refuses a patch with no sha256 in frozen mode, naming the package', () => {
		const call = () =>
			resolveComposerPatches({
				composerJson: {
					extra: { patches: { 'drupal/x': { one: 'https://p.test/1.patch' } } }
				},
				lock: lockOf(),
				policy: { lock: 'frozen' }
			});
		expect(codeOf(call)).toBe('LockMismatch');
		try {
			call();
		} catch (error) {
			expect(String(error)).toContain('drupal/x');
		}
	});

	it('refuses a sha256 that is not 64 lowercase hex digits', () => {
		const call = () =>
			resolveComposerPatches({
				composerJson: {
					extra: {
						patches: {
							'drupal/x': [
								{ description: 'one', url: 'https://p.test/1.patch', sha256: 'ABC' }
							]
						}
					}
				},
				lock: lockOf(),
				policy: PREFER
			});
		expect(codeOf(call)).toBe('LockMismatch');
	});

	it('uses patches.lock.json as the whole answer when it is supplied', () => {
		const set = resolveComposerPatches({
			composerJson: {
				extra: { patches: { 'drupal/x': { one: 'https://p.test/root.patch' } } }
			},
			lock: lockOf(),
			patchesLock: {
				_hash: 'h',
				patches: {
					'drupal/core': [
						{
							package: 'drupal/core',
							description: 'locked',
							url: 'https://p.test/l.patch',
							sha256: SHA,
							depth: 2
						}
					]
				}
			},
			policy: { lock: 'frozen' }
		});
		expect([...set.keys()]).toEqual(['drupal/core']);
		expect(set.get('drupal/core')).toEqual([
			{
				description: 'locked',
				url: 'https://p.test/l.patch',
				sha256: SHA,
				depth: 2,
				source: 'lock'
			}
		]);
	});

	it('refuses more patches for one package than the per-package cap', () => {
		const many = Object.fromEntries(
			Array.from({ length: 33 }, (_, i) => [`fix ${i}`, `https://p.test/${i}.patch`])
		);
		const call = () =>
			resolveComposerPatches({
				composerJson: { extra: { patches: { 'drupal/x': many } } },
				lock: lockOf(),
				policy: PREFER
			});
		expect(codeOf(call)).toBe('BudgetExhausted');
	});

	it('honours maxTotal from the policy', () => {
		const set: PatchSet = new Map([
			['a/a', [{ description: 'x', url: 'https://p.test/x', depth: 1, source: 'root' }]],
			['b/b', [{ description: 'y', url: 'https://p.test/y', depth: 1, source: 'root' }]]
		]);
		expect(
			codeOf(() =>
				checkPatchSet(set, {
					lock: 'prefer',
					patches: { mode: 'apply', onFailure: 'exit', maxTotal: 1 }
				})
			)
		).toBe('BudgetExhausted');
		expect(codeOf(() => checkPatchSet(set, { lock: 'prefer' }))).toBeUndefined();
	});
});

describe.skipIf(!ORACLE_PRESENT)('resolveComposerPatches against the Varbase oracle', () => {
	if (!ORACLE_PRESENT) return;
	const composerJson = JSON.parse(readFileSync(join(SITE, 'composer.json'), 'utf8')) as Record<
		string,
		unknown
	>;
	const lock = parseLock(readFileSync(join(SITE, 'composer.lock'), 'utf8'));
	const recorded = JSON.parse(readFileSync(join(SITE, 'patches.lock.json'), 'utf8')) as {
		patches: Record<string, { url: string; depth: number }[]>;
	};

	it('resolves exactly the patches the oracle patches.lock.json records, at the same depths', () => {
		const set = resolveComposerPatches({ composerJson, lock, policy: PREFER });
		const resolved = [...set.entries()].flatMap(([pkg, specs]) =>
			specs.map((spec) => ({ key: `${pkg}|${spec.url}`, depth: spec.depth }))
		);
		const expected = Object.entries(recorded.patches).flatMap(([pkg, entries]) =>
			entries.map((entry) => ({ key: `${pkg}|${entry.url}`, depth: entry.depth }))
		);
		expect(resolved.length).toBe(expected.length);
		const byKey = new Map(resolved.map((entry) => [entry.key, entry.depth]));
		const mismatches = expected.filter((entry) => byKey.get(entry.key) !== entry.depth);
		expect(mismatches).toEqual([]);
	});

	it('refuses frozen resolution, because the root and dependency definitions carry no digest', () => {
		expect(
			codeOf(() => resolveComposerPatches({ composerJson, lock, policy: { lock: 'frozen' } }))
		).toBe('LockMismatch');
	});
});
