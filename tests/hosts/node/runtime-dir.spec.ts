import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BakedFile } from '../../../src/bake/types';
import { BuildsmithError } from '../../../src/core/errors';
import { checkoutBranch, gitTrackedFiles, writeRuntime } from '../../../src/hosts/node/runtime-dir';

const enc = new TextEncoder();
const dec = new TextDecoder();
const CORE = [{ path: 'assets/core', dir: true }];

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'runtime-dir-'));
});

afterEach(() => {
	if (existsSync(join(root, 'assets/ro'))) chmodSync(join(root, 'assets/ro'), 0o755);
	rmSync(root, { recursive: true, force: true });
});

function put(rel: string, body: string): void {
	const abs = join(root, rel);
	mkdirSync(join(abs, '..'), { recursive: true });
	writeFileSync(abs, body);
}

function read(rel: string): string | undefined {
	const abs = join(root, rel);
	return existsSync(abs) ? dec.decode(readFileSync(abs)) : undefined;
}

function file(path: string, body: string): BakedFile {
	return { path, bytes: enc.encode(body) };
}

describe('writeRuntime', () => {
	it('replaces an owned directory as a whole and prunes what it leaves empty', () => {
		put('assets/core/old.js', 'old');
		put('assets/core/sub/z.js', 'z');
		put('assets/core/keep.js', 'tracked');
		put('assets/core/a.js', 'stale');

		const report = writeRuntime(root, [file('assets/core/a.js', 'fresh')], {
			owned: CORE,
			tracked: new Set(['assets/core/keep.js'])
		});

		expect(read('assets/core/a.js')).toBe('fresh');
		expect(read('assets/core/old.js')).toBeUndefined();
		expect(existsSync(join(root, 'assets/core/sub'))).toBe(false);
		expect(read('assets/core/keep.js')).toBe('tracked');
		expect(report.written).toEqual(['assets/core/a.js']);
		expect(report.removed).toEqual(['assets/core/old.js', 'assets/core/sub/z.js']);
		expect(readdirSync(root).some((n) => n.startsWith('.runtime-stage-'))).toBe(false);
	});

	it('keeps a tracked file the payload carries and reports drift from its copy', () => {
		put('assets/robots.txt', 'LOCAL');
		put('assets/driver.json', 'same');

		const report = writeRuntime(
			root,
			[file('assets/robots.txt', 'PAYLOAD'), file('assets/driver.json', 'same')],
			{
				owned: [{ path: 'assets/robots.txt' }, { path: 'assets/driver.json' }],
				tracked: new Set(['assets/robots.txt', 'assets/driver.json'])
			}
		);

		expect(read('assets/robots.txt')).toBe('LOCAL');
		expect(report.kept).toEqual(['assets/driver.json', 'assets/robots.txt']);
		expect(report.drifted).toEqual(['assets/robots.txt']);
		expect(report.written).toEqual([]);
	});

	it('writes a tracked file the payload carries when the checkout lacks it', () => {
		const report = writeRuntime(root, [file('assets/robots.txt', 'PAYLOAD')], {
			owned: [{ path: 'assets/robots.txt' }],
			tracked: new Set(['assets/robots.txt'])
		});
		expect(read('assets/robots.txt')).toBe('PAYLOAD');
		expect(report.written).toEqual(['assets/robots.txt']);
	});

	it('never removes a tracked file the payload does not carry, even inside an owned directory', () => {
		put('assets/core/tracked-extra.js', 'mine');
		put('assets/core/a.js', 'x');

		const report = writeRuntime(root, [file('assets/core/a.js', 'y')], {
			owned: CORE,
			tracked: new Set(['assets/core/tracked-extra.js'])
		});

		expect(read('assets/core/tracked-extra.js')).toBe('mine');
		expect(report.removed).toEqual([]);
	});

	it('refuses a payload file outside the paths it owns and leaves the tree alone', () => {
		put('assets/core/a.js', 'before');
		expect(() =>
			writeRuntime(root, [file('assets/core/a.js', 'after'), file('assets/other.js', 'x')], {
				owned: CORE,
				tracked: new Set()
			})
		).toThrow(BuildsmithError);
		expect(read('assets/core/a.js')).toBe('before');
		expect(read('assets/other.js')).toBeUndefined();
	});

	it('refuses a path that would be written through a link and writes nothing outside the root', () => {
		const outside = mkdtempSync(join(tmpdir(), 'runtime-outside-'));
		try {
			mkdirSync(join(root, 'assets'), { recursive: true });
			symlinkSync(outside, join(root, 'assets/linked'));
			expect(() =>
				writeRuntime(root, [file('assets/linked/x.js', 'escape')], {
					owned: [{ path: 'assets/linked', dir: true }],
					tracked: new Set()
				})
			).toThrow('is a link');
			expect(existsSync(join(outside, 'x.js'))).toBe(false);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it('refuses a file where the payload needs a directory', () => {
		put('assets/d', 'a file');
		expect(() =>
			writeRuntime(root, [file('assets/d/f.txt', 'x')], {
				owned: [{ path: 'assets/d', dir: true }],
				tracked: new Set()
			})
		).toThrow('assets/d is not a directory');
		expect(read('assets/d')).toBe('a file');
	});

	it('leaves a kept directory as it is: no payload file lands in it and nothing in it is removed', () => {
		put('assets/drupal-sql/site.sqlite', 'user db');
		put('assets/drupal-sql/old.json', 'old');
		mkdirSync(join(root, 'assets/drupal-sql/empty'), { recursive: true });
		put('assets/core/a.js', 'stale');

		const report = writeRuntime(
			root,
			[file('assets/drupal-sql/0001.json', 'shipped'), file('assets/core/a.js', 'fresh')],
			{
				owned: [
					{ path: 'assets/core', dir: true },
					{ path: 'assets/drupal-sql', dir: true }
				],
				tracked: new Set(),
				keep: ['assets/drupal-sql']
			}
		);

		expect(read('assets/drupal-sql/0001.json')).toBeUndefined();
		expect(read('assets/drupal-sql/site.sqlite')).toBe('user db');
		expect(read('assets/drupal-sql/old.json')).toBe('old');
		expect(existsSync(join(root, 'assets/drupal-sql/empty'))).toBe(true);
		expect(read('assets/core/a.js')).toBe('fresh');
		expect(report.held).toEqual(['assets/drupal-sql/0001.json']);
		expect(report.written).toEqual(['assets/core/a.js']);
		expect(report.removed).toEqual([]);
	});

	it('matches a keep path by whole segments only', () => {
		put('assets/drupal-sql/x.json', 'stale');

		const report = writeRuntime(root, [file('assets/drupal-sql/y.json', 'y')], {
			owned: [{ path: 'assets/drupal-sql', dir: true }],
			tracked: new Set(),
			keep: ['assets/drupal']
		});

		expect(read('assets/drupal-sql/y.json')).toBe('y');
		expect(read('assets/drupal-sql/x.json')).toBeUndefined();
		expect(report.held).toEqual([]);
	});

	it('refuses a keep path that is not relative', () => {
		expect(() =>
			writeRuntime(root, [], { owned: CORE, tracked: new Set(), keep: ['../assets'] })
		).toThrow('keep path ../assets is not a relative path');
	});

	it.skipIf(process.getuid?.() === 0)(
		'puts every moved file back when a later move fails',
		() => {
			put('assets/a.txt', 'old a');
			put('assets/gone.txt', 'old gone');
			mkdirSync(join(root, 'assets/ro'));
			chmodSync(join(root, 'assets/ro'), 0o555);

			expect(() =>
				writeRuntime(
					root,
					[file('assets/a.txt', 'new a'), file('assets/ro/x.txt', 'new x')],
					{
						owned: [
							{ path: 'assets/a.txt' },
							{ path: 'assets/gone.txt' },
							{ path: 'assets/ro/x.txt' }
						],
						tracked: new Set()
					}
				)
			).toThrow('the tree is as it was');

			chmodSync(join(root, 'assets/ro'), 0o755);
			expect(read('assets/a.txt')).toBe('old a');
			expect(read('assets/gone.txt')).toBe('old gone');
			expect(existsSync(join(root, 'assets/ro/x.txt'))).toBe(false);
			expect(readdirSync(root).some((n) => n.startsWith('.runtime-stage-'))).toBe(false);
		}
	);
});

describe('checkout helpers', () => {
	it('lists no tracked files for a directory outside git', () => {
		expect(gitTrackedFiles(root).size).toBe(0);
	});

	it('takes the branch from the environment before git, and falls back to master', () => {
		expect(checkoutBranch(root, { DRUPFLARE_DEV_BRANCH: ' feat/x ' })).toBe('feat/x');
		expect(checkoutBranch(root, {})).toBe('master');
	});
});
