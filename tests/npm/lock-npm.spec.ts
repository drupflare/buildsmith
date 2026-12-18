import { describe, expect, it } from 'vitest';
import { parsePackageLock } from '../../src/npm/lock-npm';
import { codeOf, rejectionOf } from './helpers';

const lockText = (packages: Record<string, unknown>, lockfileVersion = 3, extra = {}) =>
	JSON.stringify({ name: 'app', lockfileVersion, requires: true, packages, ...extra });

const SAMPLE = {
	'': {
		name: 'app',
		version: '2.0.0',
		dependencies: { a: '^1.0.0', ws: '*' },
		devDependencies: { d: '^1.0.0' },
		workspaces: ['packages/*']
	},
	'node_modules/a': {
		version: '1.2.0',
		resolved: 'https://registry.npmjs.org/a/-/a-1.2.0.tgz',
		integrity: 'sha512-AAAA',
		bin: { a: 'bin/a.js' },
		dependencies: { b: '^2.0.0' },
		peerDependencies: { p: '1' },
		peerDependenciesMeta: { p: { optional: true } },
		hasInstallScript: true
	},
	'node_modules/a/node_modules/b': {
		version: '2.0.0',
		resolved: 'https://registry.npmjs.org/b/-/b-2.0.0.tgz',
		integrity: 'sha1-BBBB',
		os: ['linux', 'darwin'],
		cpu: 'x64',
		libc: ['glibc'],
		optional: true
	},
	'node_modules/@s/n': {
		version: '3.0.0',
		resolved: 'https://registry.npmjs.org/@s/n/-/n-3.0.0.tgz',
		integrity: 'sha512-CCCC',
		bin: 'cli.js'
	},
	'node_modules/d': {
		version: '1.0.0',
		resolved: 'https://registry.npmjs.org/d/-/d-1.0.0.tgz',
		integrity: 'sha512-DDDD',
		dev: true,
		devOptional: true
	},
	'node_modules/alias': {
		name: 'real',
		version: '4.0.0',
		resolved: 'https://registry.npmjs.org/real/-/real-4.0.0.tgz',
		integrity: 'sha512-EEEE'
	},
	'node_modules/inner': {
		version: '1.0.0',
		resolved: 'https://registry.npmjs.org/inner/-/inner-1.0.0.tgz',
		inBundle: true
	},
	'node_modules/g': {
		version: '1.0.0',
		resolved: 'git+ssh://git@github.com/x/g.git#abc'
	},
	'node_modules/ws': { resolved: 'packages/ws', link: true },
	'packages/ws': { name: 'ws', version: '0.5.0', bin: { ws: 'cli.js' } }
};

describe('parsePackageLock', () => {
	const lock = parsePackageLock(lockText(SAMPLE));
	const byLocation = (location: string) => lock.packages.find((p) => p.location === location)!;

	it('reads the root, workspaces and one package per location', () => {
		expect(lock.format).toBe('package-lock');
		expect(lock.lockfileVersion).toBe(3);
		expect(lock.root).toMatchObject({
			name: 'app',
			version: '2.0.0',
			dependencies: { a: '^1.0.0', ws: '*' },
			devDependencies: { d: '^1.0.0' }
		});
		expect(lock.workspaces).toMatchObject([{ path: 'packages/ws', name: 'ws' }]);
		expect(lock.packages.map((p) => p.location)).toEqual([
			'node_modules/@s/n',
			'node_modules/a',
			'node_modules/a/node_modules/b',
			'node_modules/alias',
			'node_modules/d',
			'node_modules/g',
			'node_modules/inner',
			'node_modules/ws'
		]);
	});

	it('keeps locations, integrity, flags, platform, bins and scripts', () => {
		expect(byLocation('node_modules/a')).toMatchObject({
			name: 'a',
			packageName: 'a',
			version: '1.2.0',
			kind: 'tarball',
			integrity: 'sha512-AAAA',
			bin: { a: 'bin/a.js' },
			hasInstallScript: true,
			dependencies: { b: '^2.0.0' },
			optionalPeers: ['p']
		});
		expect(byLocation('node_modules/a/node_modules/b')).toMatchObject({
			optional: true,
			os: ['linux', 'darwin'],
			cpu: ['x64'],
			libc: ['glibc']
		});
		expect(byLocation('node_modules/d')).toMatchObject({ dev: true, devOptional: true });
		expect(byLocation('node_modules/@s/n')).toMatchObject({
			name: '@s/n',
			bin: { n: 'cli.js' }
		});
		expect(byLocation('node_modules/inner').bundled).toBe(true);
	});

	it('reads an alias, a workspace link with the workspace bin, and a git source', () => {
		expect(byLocation('node_modules/alias')).toMatchObject({
			name: 'alias',
			packageName: 'real'
		});
		expect(byLocation('node_modules/ws')).toMatchObject({
			kind: 'link',
			resolved: 'packages/ws',
			version: '0.5.0',
			bin: { ws: 'cli.js' }
		});
		expect(byLocation('node_modules/g')).toMatchObject({ kind: 'unsupported' });
		expect(byLocation('node_modules/g').reason).toMatch(/git\+ssh:/);
	});

	it('reads version 2 the same way and ignores its dependencies tree', () => {
		const v2 = parsePackageLock(
			lockText({ ...SAMPLE }, 2, { dependencies: { a: { version: '9' } } })
		);
		expect(v2.lockfileVersion).toBe(2);
		expect(v2.packages).toHaveLength(8);
	});

	it('accepts an already parsed object', () => {
		expect(parsePackageLock(JSON.parse(lockText(SAMPLE))).packages).toHaveLength(8);
	});

	it('refuses version 1 and unknown versions by name', async () => {
		for (const version of [1, 4, undefined]) {
			const text = JSON.stringify({ lockfileVersion: version, packages: {} });
			const error = await rejectionOf(Promise.resolve().then(() => parsePackageLock(text)));
			expect(codeOf(error)).toBe('UnsupportedFeature');
			expect((error as Error).message).toContain(`lockfileVersion ${String(version)}`);
		}
	});

	it('refuses text that is not a usable lock', async () => {
		const cases = [
			'{not json',
			'[]',
			JSON.stringify({ lockfileVersion: 3 }),
			lockText({ 'node_modules/a': { resolved: 'https://x/a.tgz' } }),
			lockText({ 'node_modules/../a': { version: '1.0.0' } }),
			lockText({ 'node_modules/a': { link: true } })
		];
		for (const text of cases) {
			const error = await rejectionOf(Promise.resolve().then(() => parsePackageLock(text)));
			expect(codeOf(error), text).toBe('LockMismatch');
		}
	});
});
