import { describe, expect, it } from 'vitest';
import { applyPatch } from '../../src/archive/patch';
import { checkPatchSet, type PatchSpec } from '../../src/composer/patches';
import { isBuildsmithError } from '../../src/core/errors';
import { patchPackageSet } from '../../src/patches/patch-package';

const DIFF = 'diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b\n';

function codeOf(call: () => unknown): string | undefined {
	try {
		call();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'not-a-BuildsmithError';
	}
	return undefined;
}

describe('patchPackageSet', () => {
	it('reads name+version patches, orders sequenced ones, and keeps the file text', () => {
		const { set, local } = patchPackageSet(
			[
				{ fileName: 'react-native+0.72.0+002+second.patch', text: DIFF },
				{ fileName: 'react-native+0.72.0+001+first.patch', text: DIFF },
				{ fileName: 'left-pad+1.3.0.patch', text: DIFF }
			],
			{ 'react-native': '0.72.0', 'left-pad': '1.3.0' }
		);
		expect(set.get('react-native')?.map((spec) => spec.description)).toEqual([
			'react-native+0.72.0+001+first.patch',
			'react-native+0.72.0+002+second.patch'
		]);
		expect(set.get('react-native')?.[0]).toMatchObject({ depth: 1, source: 'patch-package' });
		expect(local.map((entry) => entry.path)).toContain('patches/left-pad+1.3.0.patch');
	});

	it('refuses a patch for an installed version other than the one locked', () => {
		expect(
			codeOf(() =>
				patchPackageSet([{ fileName: 'left-pad+1.2.0.patch', text: DIFF }], {
					'left-pad': '1.3.0'
				})
			)
		).toBe('Unsatisfiable');
	});

	it('reads a scoped name as scope/name and a nested name as parent/child', () => {
		const { set, local } = patchPackageSet(
			[
				{ fileName: '@types+node+14.0.0.patch', text: DIFF },
				{ fileName: 'a++b+1.0.0.patch', text: DIFF },
				{ fileName: '@s+a++@s+b+2.0.0-beta.1+001+fix.patch', text: DIFF }
			],
			{ '@types/node': '14.0.0', 'a/b': '1.0.0' }
		);
		expect([...set.keys()].sort()).toEqual(['@s/a/@s/b', '@types/node', 'a/b']);
		expect(local.map((entry) => [entry.package, entry.version]).sort()).toEqual([
			['@s/a/@s/b', '2.0.0-beta.1'],
			['@types/node', '14.0.0'],
			['a/b', '1.0.0']
		]);
		expect(set.get('@types/node')?.[0]?.url).toBe('local:patches/@types+node+14.0.0.patch');
	});

	it('refuses a version that differs from the locked one for a scoped or nested path', () => {
		for (const fileName of ['@types+node+13.0.0.patch', 'a++b+0.9.0.patch']) {
			expect(
				codeOf(() =>
					patchPackageSet([{ fileName, text: DIFF }], {
						'@types/node': '14.0.0',
						'a/b': '1.0.0'
					})
				)
			).toBe('Unsatisfiable');
		}
	});

	it('refuses dev patches and names that do not parse', () => {
		for (const fileName of [
			'pkg+1.0.0.dev.patch',
			'pkg.patch',
			'pkg+1.0.0.diff',
			'@scope+1.0.0.patch',
			'a++b.patch',
			'a++++b+1.0.0.patch',
			'++b+1.0.0.patch',
			'a+b+c+1.0.0.patch'
		]) {
			expect(
				codeOf(() => patchPackageSet([{ fileName, text: DIFF }])),
				fileName
			).toBe('UnsupportedFeature');
		}
	});

	it('refuses text that is not a unified diff', () => {
		expect(
			codeOf(() => patchPackageSet([{ fileName: 'pkg+1.0.0.patch', text: 'not a diff' }]))
		).toBe('Unsatisfiable');
	});

	it('is accepted by the frozen policy only once a digest is supplied elsewhere', () => {
		const { set } = patchPackageSet([{ fileName: 'pkg+1.0.0.patch', text: DIFF }]);
		expect(codeOf(() => checkPatchSet(set, { lock: 'frozen' }))).toBe('LockMismatch');
		expect(() => checkPatchSet(set, { lock: 'prefer' })).not.toThrow();
	});

	it('emits a local: URL that checkPatchSet accepts under the prefer policy', () => {
		const { set } = patchPackageSet([{ fileName: 'pkg+1.0.0.patch', text: DIFF }]);
		expect(set.get('pkg')?.[0]).toMatchObject({
			url: 'local:patches/pkg+1.0.0.patch',
			source: 'patch-package'
		});
		expect(() => checkPatchSet(set, { lock: 'prefer' })).not.toThrow();
	});

	it('applies the file text to a fixture tree at depth 1', () => {
		const { set, local } = patchPackageSet([{ fileName: 'pkg+1.0.0.patch', text: DIFF }]);
		const [spec] = set.get('pkg') as [PatchSpec];
		const result = applyPatch(new Map([['x.txt', 'a\n']]), local[0]?.text ?? '', spec.depth);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.files.get('x.txt')).toBe('b\n');
	});
});
