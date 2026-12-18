import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { mergeIncludes, readMergePlugin } from '../../src/composer/merge-plugin';
import { isBuildsmithError } from '../../src/core/errors';

const here = dirname(fileURLToPath(import.meta.url));
const webform = readFileSync(join(here, 'fixtures/webform-6.2.composer.libraries.json'), 'utf8');

type Json = Record<string, unknown>;

// a root with one include section; flags are added to the section as given
function rootWith(include: unknown, flags: Json = {}, extra: Json = {}): Json {
	return {
		name: 'acme/site',
		require: { 'acme/root': '^1.0' },
		extra: { 'merge-plugin': { include, ...flags }, ...extra }
	};
}

function codeOf(run: () => unknown): string | undefined {
	try {
		run();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'other';
	}
	return undefined;
}

describe('readMergePlugin', () => {
	it('returns undefined without a merge-plugin section', () => {
		expect(readMergePlugin({ name: 'acme/site' })).toBeUndefined();
	});

	it('applies the README defaults and reads a single include as a list', () => {
		expect(readMergePlugin(rootWith('a.json'))).toEqual({
			include: ['a.json'],
			require: [],
			recurse: true,
			replace: false,
			ignoreDuplicates: false,
			mergeDev: true,
			mergeExtra: false,
			mergeExtraDeep: false,
			mergeReplace: true,
			mergeScripts: false
		});
	});

	it('drops replace when ignore-duplicates is also set', () => {
		const config = readMergePlugin(rootWith([], { replace: true, 'ignore-duplicates': true }));
		expect(config?.replace).toBe(false);
		expect(config?.ignoreDuplicates).toBe(true);
	});

	it('refuses an include that is neither a string nor a list of strings', () => {
		expect(codeOf(() => readMergePlugin(rootWith({ path: 'a.json' })))).toBe(
			'UnsupportedFeature'
		);
	});
});

describe('mergeIncludes', () => {
	it('merges require from an included file and keeps the root', () => {
		const files = new Map([
			['inc.json', JSON.stringify({ require: { 'acme/extra': '^2.0' } })]
		]);
		const result = mergeIncludes(rootWith(['inc.json']), files);
		expect(result.composerJson.require).toEqual({ 'acme/root': '^1.0', 'acme/extra': '^2.0' });
		expect(result.merged).toEqual(['inc.json']);
		expect(result.warnings).toEqual([]);
	});

	it('appends package repositories and drops an identical one', () => {
		const repo = { type: 'package', package: { name: 'popperjs/popperjs', version: '2.11.6' } };
		const root = {
			...rootWith(['a.json', 'b.json']),
			repositories: [{ type: 'vcs', url: 'x' }]
		};
		const files = new Map([
			['a.json', JSON.stringify({ repositories: [repo] })],
			['b.json', JSON.stringify({ repositories: [repo] })]
		]);
		const result = mergeIncludes(root, files);
		expect(result.composerJson.repositories).toEqual([{ type: 'vcs', url: 'x' }, repo]);
	});

	it('merges keyed repositories by name and keeps the root definition of a clash', () => {
		const root = {
			...rootWith(['a.json']),
			repositories: { choices: { type: 'vcs', url: 'r' } }
		};
		const files = new Map([
			[
				'a.json',
				JSON.stringify({
					repositories: {
						choices: { type: 'vcs', url: 'other' },
						tabby: { type: 'vcs', url: 't' }
					}
				})
			]
		]);
		const result = mergeIncludes(root, files);
		expect(result.composerJson.repositories).toEqual({
			choices: { type: 'vcs', url: 'r' },
			tabby: { type: 'vcs', url: 't' }
		});
		expect(result.warnings.join('\n')).toContain('repository choices in a.json ignored');
	});

	it('expands a glob against the file list, in alphabetical order, without crossing a slash', () => {
		const files = new Map([
			['extensions/b/composer.json', '{}'],
			['extensions/a/composer.json', '{}'],
			['extensions/a/deep/composer.json', '{}'],
			['extensions/z.json', '{}']
		]);
		const result = mergeIncludes(rootWith(['extensions/*/composer.json']), files);
		expect(result.merged).toEqual(['extensions/a/composer.json', 'extensions/b/composer.json']);
	});

	it('follows a nested merge-plugin section relative to the file that names it', () => {
		const files = new Map([
			[
				'mods/a/composer.json',
				JSON.stringify({ extra: { 'merge-plugin': { include: ['b.json'] } } })
			],
			['mods/a/b.json', JSON.stringify({ require: { 'acme/b': '^1' } })]
		]);
		const result = mergeIncludes(rootWith(['mods/a/composer.json']), files);
		expect(result.merged).toEqual(['mods/a/composer.json', 'mods/a/b.json']);
		expect(result.composerJson.require).toMatchObject({ 'acme/b': '^1' });
	});

	it('stops at the first level when recurse is off', () => {
		const files = new Map([
			['a.json', JSON.stringify({ extra: { 'merge-plugin': { include: ['b.json'] } } })],
			['b.json', '{}']
		]);
		const result = mergeIncludes(rootWith(['a.json'], { recurse: false }), files);
		expect(result.merged).toEqual(['a.json']);
	});

	it('keeps the root constraint on a clash and warns, unless replace is set', () => {
		const files = new Map([['a.json', JSON.stringify({ require: { 'acme/root': '^2.0' } })]]);
		const kept = mergeIncludes(rootWith(['a.json']), files);
		expect(kept.composerJson.require).toEqual({ 'acme/root': '^1.0' });
		expect(kept.warnings).toEqual([
			'merge-plugin: acme/root ^1.0 from the root kept, ^2.0 in a.json ignored'
		]);

		const replaced = mergeIncludes(rootWith(['a.json'], { replace: true }), files);
		expect(replaced.composerJson.require).toEqual({ 'acme/root': '^2.0' });
		expect(replaced.warnings).toEqual([]);

		const first = mergeIncludes(rootWith(['a.json'], { 'ignore-duplicates': true }), files);
		expect(first.composerJson.require).toEqual({ 'acme/root': '^1.0' });
		expect(first.warnings).toEqual([]);
	});

	it('skips require-dev and autoload-dev when merge-dev is off', () => {
		const files = new Map([
			[
				'a.json',
				JSON.stringify({
					'require-dev': { 'acme/dev': '^1' },
					'autoload-dev': { 'psr-4': { 'Acme\\Dev\\': 'dev/' } }
				})
			]
		]);
		const result = mergeIncludes(rootWith(['a.json'], { 'merge-dev': false }), files);
		expect(result.composerJson['require-dev']).toBeUndefined();
		expect(result.composerJson['autoload-dev']).toBeUndefined();
	});

	it('merges extra only with merge-extra, and keeps root keys on a clash', () => {
		const root = rootWith(['a.json'], {}, { keep: 'root' });
		const files = new Map([['a.json', JSON.stringify({ extra: { keep: 'inc', added: 1 } })]]);
		expect(mergeIncludes(root, files).composerJson.extra).toMatchObject({ keep: 'root' });
		expect(mergeIncludes(root, files).composerJson.extra).not.toHaveProperty('added');

		const on = mergeIncludes(
			rootWith(['a.json'], { 'merge-extra': true }, { keep: 'root' }),
			files
		);
		expect(on.composerJson.extra).toMatchObject({ keep: 'root', added: 1 });
	});

	it('warns on a missing include and throws on a missing required file', () => {
		const warned = mergeIncludes(rootWith(['gone.json']), new Map());
		expect(warned.merged).toEqual([]);
		expect(warned.warnings).toEqual(['merge-plugin: include gone.json matched no file']);

		const code = codeOf(() =>
			mergeIncludes(rootWith([], { require: ['gone.json'] }), new Map())
		);
		expect(code).toBe('LockMismatch');
	});

	it('merges each file once when two files include each other', () => {
		const files = new Map([
			['a.json', JSON.stringify({ extra: { 'merge-plugin': { include: ['b.json'] } } })],
			['b.json', JSON.stringify({ extra: { 'merge-plugin': { include: ['a.json'] } } })]
		]);
		const result = mergeIncludes(rootWith(['a.json']), files);
		expect(result.merged).toEqual(['a.json', 'b.json']);
	});

	it('refuses an included file that is not a JSON object', () => {
		const files = new Map([['a.json', '[1, 2]']]);
		expect(codeOf(() => mergeIncludes(rootWith(['a.json']), files))).toBe('LockMismatch');
	});

	it('merges the webform 6.2 composer.libraries.json and leaves the root unchanged', () => {
		const root = rootWith(['vendor/drupal/webform/composer.libraries.json']);
		const before = JSON.stringify(root);
		const files = new Map([['vendor/drupal/webform/composer.libraries.json', webform]]);
		const result = mergeIncludes(root, files);
		expect(result.composerJson.require).toMatchObject({ 'popperjs/popperjs': '*' });
		expect(result.composerJson.repositories).toMatchObject({
			popperjs: { type: 'package', package: { name: 'popperjs/popperjs', version: '2.11.6' } }
		});
		expect(result.merged).toEqual(['vendor/drupal/webform/composer.libraries.json']);
		expect(JSON.stringify(root)).toBe(before);
	});
});
