import { describe, expect, it } from 'vitest';
import { applyPatch } from '../../src/archive/patch';
import { checkPatchSet, type PatchSpec } from '../../src/composer/patches';
import { isBuildsmithError } from '../../src/core/errors';
import { vaimoPatchSet } from '../../src/patches/vaimo';

const SHA1 = '5a52eeee822c068ea19f0f56c7518d8a05aef16e';
const DIFF = '--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b\n';

function codeOf(call: () => unknown): string | undefined {
	try {
		call();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'not-a-BuildsmithError';
	}
	return undefined;
}

function rootWith(patches: unknown): { composerJson: Record<string, unknown> } {
	return { composerJson: { extra: { patches } } };
}

describe('vaimoPatchSet', () => {
	it('reads a string label as a URL and an object label with its sha1', () => {
		const { set, sha1 } = vaimoPatchSet(
			rootWith({
				'drupal/foo': {
					'remote patch': 'https://p.test/a.patch',
					'checked patch': { source: 'https://p.test/b.patch', sha1: SHA1 }
				}
			})
		);
		expect(set.get('drupal/foo')).toEqual([
			{
				description: 'remote patch',
				url: 'https://p.test/a.patch',
				depth: 1,
				source: 'vaimo'
			},
			{
				description: 'checked patch',
				url: 'https://p.test/b.patch',
				depth: 1,
				source: 'vaimo'
			}
		]);
		expect(sha1).toEqual([
			{
				package: 'drupal/foo',
				description: 'checked patch',
				url: 'https://p.test/b.patch',
				sha1: SHA1
			}
		]);
	});

	it('never sets sha256 from a sha1, so a frozen lock refuses it', () => {
		const { set } = vaimoPatchSet(
			rootWith({
				'drupal/foo': { 'checked patch': { source: 'https://p.test/b.patch', sha1: SHA1 } }
			})
		);
		expect(set.get('drupal/foo')?.[0]?.sha256).toBeUndefined();
		expect(codeOf(() => checkPatchSet(set, { lock: 'frozen' }))).toBe('LockMismatch');
	});

	it('labels a dependency declaration with its package', () => {
		const { set } = vaimoPatchSet({
			composerJson: {},
			dependencies: [
				{
					name: 'drupal/bar',
					extra: { patches: { 'drupal/foo': { x: 'https://p.test/x.patch' } } }
				}
			]
		});
		expect(set.get('drupal/foo')?.[0]?.source).toBe('dependency:drupal/bar');
	});

	it('refuses a malformed sha1 without reading it as sha256', () => {
		expect(
			codeOf(() =>
				vaimoPatchSet(
					rootWith({
						'drupal/foo': { x: { source: 'https://p.test/x.patch', sha1: 'abc' } }
					})
				)
			)
		).toBe('UnsupportedFeature');
	});

	it('refuses patches-file, depth keys, per-version conditions and list form by name', () => {
		expect(
			codeOf(() => vaimoPatchSet({ composerJson: { extra: { 'patches-file': 'p.json' } } }))
		).toBe('UnsupportedFeature');
		expect(
			codeOf(() =>
				vaimoPatchSet({
					composerJson: { extra: { patchLevel: { 'drupal/foo': 2 }, patches: {} } }
				})
			)
		).toBe('UnsupportedFeature');
		expect(
			codeOf(() =>
				vaimoPatchSet(
					rootWith({
						'drupal/foo': { x: { source: 'https://p.test/x.patch', version: '1.x' } }
					})
				)
			)
		).toBe('UnsupportedFeature');
		expect(
			codeOf(() =>
				vaimoPatchSet(rootWith({ 'drupal/foo': [{ description: 'x', url: 'https://p' }] }))
			)
		).toBe('UnsupportedFeature');
	});

	it('applies the adapter output to a fixture tree at its depth', () => {
		const { set } = vaimoPatchSet(
			rootWith({ 'drupal/foo': { fix: 'https://p.test/x.patch' } })
		);
		const [spec] = set.get('drupal/foo') as [PatchSpec];
		const result = applyPatch(new Map([['x.txt', 'a\n']]), DIFF, spec.depth);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.files.get('x.txt')).toBe('b\n');
	});
});
