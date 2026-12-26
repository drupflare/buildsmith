import { drupalExtensions } from '@drupflare/buildsmith/cms/drupal';
import { expect, it } from 'vitest';

it('finds parent Drupal extensions and excludes nested and unsafe paths', () => {
	const paths = [
		'modules/foo/foo.info.yml',
		'modules/foo/sub/sub.info.yml',
		'themes/bar/bar.info.yml',
		'../bad/bad.info.yml'
	];
	const sources = new Map([['themes/bar/bar.info.yml', 'type: theme\n']]);
	expect(drupalExtensions(paths, sources)).toEqual([
		{ name: 'bar', root: 'themes/bar', type: 'theme' },
		{ name: 'foo', root: 'modules/foo', type: 'module' }
	]);
});
