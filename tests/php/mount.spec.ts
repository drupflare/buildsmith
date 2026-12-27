import { describe, expect, it } from 'vitest';
import { digestOf, type Digest } from '../../src/core/hash';
import type { TreeEntry } from '../../src/core/types';
import { defaultSkip, diffCarried, isUnderRoot, planMount } from '../../src/php/mount';
import { buildManifest } from '../../src/storage/manifest';

const entry = (path: string): TreeEntry => ({
	path,
	mode: '100644',
	size: 1,
	digest: digestOf('sha256', new TextEncoder().encode(path))
});

describe('planMount', () => {
	it('creates every directory even when all of its files are skipped', async () => {
		const tree = await buildManifest(
			[
				'core/modules/media/images/icons/audio.png',
				'core/modules/media/images/icons/video.svg',
				'core/modules/media/media.module',
				'core/modules/media/tests/src/Unit/MediaTest.php',
				'core/lib/Drupal.php',
				'composer.json',
				'README.md'
			].map(entry)
		);
		const plan = planMount(tree, { carryRoots: [] });
		expect(plan.directories).toContain('core/modules/media/images/icons');
		expect(plan.directories).toContain('core/modules/media/tests/src/Unit');
		const mounted = plan.files.map((f) => f.path);
		expect(mounted).toEqual([
			'composer.json',
			'core/lib/Drupal.php',
			'core/modules/media/images/icons/video.svg',
			'core/modules/media/media.module'
		]);
		expect(plan.skipped).toBe(3);
	});

	it('lists parents before children and every ancestor of every file', async () => {
		const tree = await buildManifest([entry('a/b/c/d.php')]);
		expect(planMount(tree, { carryRoots: [] }).directories).toEqual(['a', 'a/b', 'a/b/c']);
	});

	it('adds an empty tree-relative carry root as a directory and ignores a guest path', async () => {
		const tree = await buildManifest([entry('index.php')]);
		const plan = planMount(tree, { carryRoots: ['sites/default/files', '/tmp'] });
		expect(plan.directories).toEqual(['sites', 'sites/default', 'sites/default/files']);
	});

	it('makes the folder of a carry root that is a file, and not the file as a folder', async () => {
		const tree = await buildManifest([entry('index.php')]);
		const plan = planMount(tree, { carryRoots: ['sites/default/settings.php'] });
		expect(plan.directories).toEqual(['sites', 'sites/default']);
	});

	it('reports mounted files under a carry root as carried', async () => {
		const tree = await buildManifest(
			['sites/default/files/a.dat', 'sites/default/settings.php', 'index.php'].map(entry)
		);
		const plan = planMount(tree, { carryRoots: ['sites/default/files'] });
		expect(plan.carried.map((f) => f.path)).toEqual(['sites/default/files/a.dat']);
	});

	it('honors a custom skip rule and turns a gitlink into a directory', async () => {
		const tree = await buildManifest([
			entry('keep.php'),
			entry('drop.php'),
			{ path: 'modules/sub', mode: '160000', size: 0, commit: 'a'.repeat(40) }
		]);
		const plan = planMount(tree, { carryRoots: [], skip: (path) => path === 'drop.php' });
		expect(plan.files.map((f) => f.path)).toEqual(['keep.php']);
		expect(plan.directories).toEqual(['modules', 'modules/sub']);
	});
});

describe('defaultSkip', () => {
	const skip = (path: string) => defaultSkip(path, entry(path));

	it('keeps composer files, licenses and the system tests directory', () => {
		expect(skip('vendor/a/b/composer.json')).toBe(false);
		expect(skip('vendor/a/b/LICENSE')).toBe(false);
		expect(skip('core/modules/system/tests/modules/x/x.module')).toBe(false);
		expect(skip('core/modules/node/tests/src/Kernel/NodeTest.php')).toBe(true);
	});

	it('drops documentation, images, fonts and archives', () => {
		expect(
			['docs/guide.php', 'a/Test.png', 'a/f.woff2', 'a/x.zip', 'a/CHANGELOG.md'].map(skip)
		).toEqual([true, true, true, true, true]);
	});
});

describe('isUnderRoot', () => {
	it('matches the root itself and its children but not a sibling with the same prefix', () => {
		expect(isUnderRoot('sites/default/files', 'sites/default/files')).toBe(true);
		expect(isUnderRoot('sites/default/files/a', 'sites/default/files/')).toBe(true);
		expect(isUnderRoot('sites/default/files2/a', 'sites/default/files')).toBe(false);
	});
});

describe('diffCarried', () => {
	const d = (text: string): Digest => digestOf('sha256', new TextEncoder().encode(text));

	it('reports changed, added and removed paths under the roots only', () => {
		const before = new Map([
			['files/a', d('1')],
			['files/b', d('2')],
			['files/c', d('3')],
			['vendor/x', d('4')]
		]);
		const after = new Map([
			['files/a', d('1')],
			['files/b', d('changed')],
			['files/new', d('5')],
			['vendor/x', d('moved')],
			['elsewhere/y', d('6')]
		]);
		expect(diffCarried(before, after, ['files'])).toEqual({
			changed: ['files/b', 'files/new'],
			removed: ['files/c']
		});
	});

	it('reports nothing when the sets are equal', () => {
		const set = new Map([['files/a', d('1')]]);
		expect(diffCarried(set, new Map(set), ['files'])).toEqual({ changed: [], removed: [] });
	});
});
