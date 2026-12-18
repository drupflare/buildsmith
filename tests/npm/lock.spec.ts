import { describe, expect, it } from 'vitest';
import {
	lockedPackage,
	markFlags,
	parentBase,
	parseIntegrity,
	platformMatches,
	resolveFrom,
	splitLocation,
	tarballUrl
} from '../../src/npm/lock';
import { codeOf, rejectionOf } from './helpers';

describe('splitLocation', () => {
	it('splits plain, scoped, nested and workspace locations', () => {
		expect(splitLocation('node_modules/a')).toEqual({ prefix: '', names: ['a'] });
		expect(splitLocation('node_modules/@s/n/node_modules/b')).toEqual({
			prefix: '',
			names: ['@s/n', 'b']
		});
		expect(splitLocation('packages/w/node_modules/a')).toEqual({
			prefix: 'packages/w',
			names: ['a']
		});
		expect(splitLocation('packages/w')).toEqual({ prefix: 'packages/w', names: [] });
	});

	it('refuses names and paths that are not package locations', async () => {
		for (const bad of [
			'node_modules/',
			'node_modules/../x',
			'node_modules/.bin',
			'node_modules/@s',
			'node_modules/a/b',
			'node_modules/node_modules',
			'../x/node_modules/a',
			'a\\b/node_modules/c'
		]) {
			expect(() => splitLocation(bad), bad).toThrow();
		}
		const error = await rejectionOf(
			Promise.resolve().then(() => splitLocation('node_modules/..'))
		);
		expect(codeOf(error)).toBe('LockMismatch');
	});
});

describe('platformMatches', () => {
	it.each([
		[[], 'linux', true],
		[['linux'], 'linux', true],
		[['darwin', 'win32'], 'linux', false],
		[['!win32'], 'linux', true],
		[['!linux'], 'linux', false],
		[['none'], 'linux', false],
		[['linux'], undefined, true]
	] as const)('%j against %s is %s', (list, value, expected) => {
		expect(platformMatches(list, value)).toBe(expected);
	});
});

describe('integrity and URLs', () => {
	it('picks the strongest entry and rejects other algorithms', () => {
		expect(parseIntegrity('sha1-AAAA sha512-BBBB')).toEqual({
			algorithm: 'sha512',
			base64: 'BBBB'
		});
		expect(parseIntegrity('sha1-AAAA')?.algorithm).toBe('sha1');
		expect(parseIntegrity('md5-AAAA')).toBeUndefined();
	});

	it('builds the tarball URL registries serve', () => {
		expect(tarballUrl('https://r.example/', '@s/n', '1.0.0')).toBe(
			'https://r.example/@s/n/-/n-1.0.0.tgz'
		);
		expect(tarballUrl('https://r.example', 'plain', '2.0.0-beta.1')).toBe(
			'https://r.example/plain/-/plain-2.0.0-beta.1.tgz'
		);
	});
});

describe('node resolution', () => {
	const has = new Set(['node_modules/a', 'node_modules/a/node_modules/b', 'node_modules/b']);
	it('finds the nearest package on the way up', () => {
		const find = (from: string, name: string) => resolveFrom((l) => has.has(l), from, name);
		expect(find('node_modules/a', 'b')).toBe('node_modules/a/node_modules/b');
		expect(find('node_modules/b', 'b')).toBe('node_modules/b');
		expect(find('node_modules/a/node_modules/b', 'a')).toBe('node_modules/a');
		expect(find('', 'zzz')).toBeUndefined();
		expect(parentBase('packages/w/node_modules/x')).toBe('packages/w');
		expect(parentBase('packages/w')).toBe('');
	});
});

describe('markFlags', () => {
	const pkg = (
		name: string,
		deps: Record<string, string> = {},
		opt: Record<string, string> = {}
	) =>
		lockedPackage({
			location: `node_modules/${name}`,
			name,
			version: '1.0.0',
			kind: 'tarball',
			dependencies: deps,
			optionalDependencies: opt
		});

	it('flags dev, optional and devOptional the way npm defines them', () => {
		const packages = [
			pkg('prod', { shared: '1' }),
			pkg('shared'),
			pkg('devonly', { devdep: '1' }),
			pkg('devdep'),
			pkg('opt', { optchild: '1' }),
			pkg('optchild'),
			pkg('both'),
			pkg('orphan')
		];
		markFlags(packages, [
			{ from: '', name: 'prod', kind: 'prod' },
			{ from: '', name: 'devonly', kind: 'dev' },
			{ from: '', name: 'opt', kind: 'optional' },
			{ from: '', name: 'both', kind: 'dev' },
			{ from: '', name: 'both', kind: 'optional' },
			{ from: '', name: 'shared', kind: 'dev' }
		]);
		const flags = Object.fromEntries(
			packages.map((p) => [p.name, [p.dev, p.optional, p.devOptional].map(Number).join('')])
		);
		expect(flags).toEqual({
			prod: '000',
			shared: '000',
			devonly: '100',
			devdep: '100',
			opt: '010',
			optchild: '010',
			both: '001',
			orphan: '000'
		});
	});

	it('treats an optional peer as an optional edge and a required peer as a normal one', () => {
		const host = lockedPackage({
			location: 'node_modules/host',
			name: 'host',
			version: '1.0.0',
			kind: 'tarball',
			peerDependencies: { needed: '1', maybe: '1' },
			optionalPeers: ['maybe']
		});
		const needed = lockedPackage({
			location: 'node_modules/needed',
			name: 'needed',
			version: '1.0.0',
			kind: 'tarball'
		});
		const maybe = lockedPackage({
			location: 'node_modules/maybe',
			name: 'maybe',
			version: '1.0.0',
			kind: 'tarball'
		});
		markFlags([host, needed, maybe], [{ from: '', name: 'host', kind: 'prod' }]);
		expect([needed.optional, maybe.optional]).toEqual([false, true]);
	});
});
