import { describe, expect, it } from 'vitest';
import { applyPatch } from '../../src/archive/patch';
import { checkPatchSet, type PatchSpec } from '../../src/composer/patches';
import { isBuildsmithError } from '../../src/core/errors';
import { patchedDependenciesOf, yarnPatchesOf } from '../../src/patches/package-manager';

const DIFF = '--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b\n';

function codeOf(call: () => unknown): string | undefined {
	try {
		call();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'not-a-BuildsmithError';
	}
	return undefined;
}

describe('patchedDependenciesOf', () => {
	it('reads Bun top-level and scoped name@version keys', () => {
		const result = patchedDependenciesOf({
			patchedDependencies: {
				'left-pad@1.3.0': 'patches/left-pad@1.3.0.patch',
				'@scope/pkg@2.0.0': 'patches/@scope%2Fpkg@2.0.0.patch'
			}
		});
		expect(result.local).toEqual([
			{ package: 'left-pad', version: '1.3.0', path: 'patches/left-pad@1.3.0.patch' },
			{ package: '@scope/pkg', version: '2.0.0', path: 'patches/@scope%2Fpkg@2.0.0.patch' }
		]);
		expect(result.set.get('@scope/pkg')?.[0]).toMatchObject({
			depth: 1,
			source: 'package-manager'
		});
	});

	it('reads the pnpm section when the top level has none', () => {
		const result = patchedDependenciesOf({
			pnpm: { patchedDependencies: { 'left-pad@1.3.0': 'patches/left-pad.patch' } }
		});
		expect(result.local.map((entry) => entry.package)).toEqual(['left-pad']);
	});

	it('refuses an absolute path, a path that climbs out, and a key with no version', () => {
		expect(
			codeOf(() =>
				patchedDependenciesOf({ patchedDependencies: { 'a@1.0.0': '/etc/a.patch' } })
			)
		).toBe('UnsupportedFeature');
		expect(
			codeOf(() =>
				patchedDependenciesOf({ patchedDependencies: { 'a@1.0.0': '../a.patch' } })
			)
		).toBe('UnsupportedFeature');
		expect(
			codeOf(() => patchedDependenciesOf({ patchedDependencies: { a: 'patches/a.patch' } }))
		).toBe('UnsupportedFeature');
	});

	it('emits local: URLs that checkPatchSet accepts under the prefer policy', () => {
		const bun = patchedDependenciesOf({
			patchedDependencies: { 'left-pad@1.3.0': 'patches/left-pad@1.3.0.patch' }
		});
		expect(bun.set.get('left-pad')?.[0]?.url).toBe('local:patches/left-pad@1.3.0.patch');
		expect(() => checkPatchSet(bun.set, { lock: 'prefer' })).not.toThrow();
		const yarn = yarnPatchesOf([
			'lodash@patch:lodash@npm%3A4.17.21#./.yarn/patches/lodash-npm-4.17.21.patch::version=4.17.21&hash=ab12cd'
		]);
		expect(yarn.set.get('lodash')?.[0]?.url).toBe(
			'local:.yarn/patches/lodash-npm-4.17.21.patch'
		);
		expect(() => checkPatchSet(yarn.set, { lock: 'prefer' })).not.toThrow();
	});

	it('applies a Bun patch file at depth 1 to a fixture tree', () => {
		const result = patchedDependenciesOf({
			patchedDependencies: { 'left-pad@1.3.0': 'patches/left-pad@1.3.0.patch' }
		});
		const [spec] = result.set.get('left-pad') as [PatchSpec];
		const applied = applyPatch(new Map([['x.txt', 'a\n']]), DIFF, spec.depth);
		expect(applied.ok).toBe(true);
		if (applied.ok) expect(applied.files.get('x.txt')).toBe('b\n');
	});
});

describe('yarnPatchesOf', () => {
	const DESCRIPTOR =
		'lodash@patch:lodash@npm%3A4.17.21#./.yarn/patches/lodash-npm-4.17.21.patch::version=4.17.21&hash=ab12cd';

	it('reads the package, version, path and yarn hash of a patch descriptor', () => {
		const result = yarnPatchesOf([DESCRIPTOR]);
		expect(result.local).toEqual([
			{
				package: 'lodash',
				version: '4.17.21',
				path: '.yarn/patches/lodash-npm-4.17.21.patch'
			}
		]);
		expect(result.yarnHashes).toEqual([
			{ package: 'lodash', version: '4.17.21', hash: 'ab12cd' }
		]);
		expect(result.set.get('lodash')?.[0]).toMatchObject({
			depth: 1,
			source: 'package-manager'
		});
	});

	it('does not put the yarn hash on a sha256 field', () => {
		const result = yarnPatchesOf([DESCRIPTOR]);
		expect(result.set.get('lodash')?.[0]?.sha256).toBeUndefined();
	});

	it('refuses a builtin patch, which needs yarn to run', () => {
		expect(
			codeOf(() =>
				yarnPatchesOf([
					'resolve@patch:resolve@npm%3A1.22.1#optional!builtin<compat/resolve>::version=1.22.1&hash=c3c5d0'
				])
			)
		).toBe('ExecutionRequired');
	});

	it('refuses a patch whose inner protocol is not npm', () => {
		expect(
			codeOf(() =>
				yarnPatchesOf([
					'lodash@patch:lodash@git%3Ahttps://e.test/x.git#./.yarn/patches/x.patch::version=1'
				])
			)
		).toBe('UnsupportedFeature');
	});

	it('refuses a path that climbs out of the package', () => {
		expect(
			codeOf(() =>
				yarnPatchesOf(['lodash@patch:lodash@npm%3A4.17.21#../evil.patch::version=4.17.21'])
			)
		).toBe('UnsupportedFeature');
	});
});
