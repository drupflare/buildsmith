import { describe, expect, it } from 'vitest';
import { applyPatch } from '../../src/archive/patch';
import { checkPatchSet, type PatchSpec } from '../../src/composer/patches';
import { isBuildsmithError } from '../../src/core/errors';
import { drushMakePatchSet } from '../../src/patches/drush-make';

const DIFF = '--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b\n';

function codeOf(call: () => unknown): string | undefined {
	try {
		call();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'not-a-BuildsmithError';
	}
	return undefined;
}

describe('drushMakePatchSet', () => {
	it('maps keyed and listed patches to depth-1 root specs keyed by project name', () => {
		const set = drushMakePatchSet([
			{
				name: 'admin',
				unhandled: [],
				patches: [{ key: '1334804', url: 'http://drupal.org/files/a.patch' }]
			},
			{
				name: 'navbar',
				unhandled: [],
				patches: [{ url: 'https://example.test/one.patch' }]
			}
		]);
		expect(set.get('admin')).toEqual([
			{
				description: 'patch 1334804',
				url: 'http://drupal.org/files/a.patch',
				depth: 1,
				source: 'make'
			}
		]);
		expect(set.get('navbar')?.[0]?.description).toBe('https://example.test/one.patch');
		expect(set.has('views')).toBe(false);
	});

	it('is accepted by the lock policy checks when the policy does not freeze', () => {
		const set = drushMakePatchSet([
			{ name: 'admin', unhandled: [], patches: [{ url: 'https://example.test/a.patch' }] }
		]);
		expect(() => checkPatchSet(set, { lock: 'prefer' })).not.toThrow();
	});

	it('refuses under a frozen lock, because a make file carries no sha256', () => {
		const set = drushMakePatchSet([
			{ name: 'admin', unhandled: [], patches: [{ url: 'https://example.test/a.patch' }] }
		]);
		expect(codeOf(() => checkPatchSet(set, { lock: 'frozen' }))).toBe('LockMismatch');
	});

	it('refuses a patch_level option by name', () => {
		expect(
			codeOf(() =>
				drushMakePatchSet([
					{
						name: 'admin',
						unhandled: ['patch_level'],
						patches: [{ url: 'https://e.test/a' }]
					}
				])
			)
		).toBe('UnsupportedFeature');
	});

	it('applies the mapped depth to a patch file that uses a/ and b/ prefixes', () => {
		const [spec] = drushMakePatchSet([
			{ name: 'admin', unhandled: [], patches: [{ url: 'https://e.test/a.patch' }] }
		]).get('admin') as [PatchSpec];
		const result = applyPatch(new Map([['x.txt', 'a\n']]), DIFF, spec.depth);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.files.get('x.txt')).toBe('b\n');
	});
});
