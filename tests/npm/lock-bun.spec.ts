import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBunLock, stripJsonc } from '../../src/npm/lock-bun';
import { codeOf, rejectionOf } from './helpers';

const REPOS = '/Users/gamer/gmitch215/drupflare';

describe('stripJsonc', () => {
	it('drops comments and trailing commas but leaves strings alone', () => {
		const text = `{
			// line comment
			"a": "x,}//not a comment /* nor this */",
			"b": [1, 2,], /* block */
			"c": { "d": "e\\"," , },
		}`;
		expect(JSON.parse(stripJsonc(text))).toEqual({
			a: 'x,}//not a comment /* nor this */',
			b: [1, 2],
			c: { d: 'e",' }
		});
	});
});

// output of `bun install --linker hoisted` (Bun 1.4.4) for a root with two workspace members
const WORKSPACE_LOCK = `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "root",
      "devDependencies": {
        "a": "workspace:*",
      },
    },
    "packages/a": {
      "name": "a",
      "version": "1.2.3",
      "bin": {
        "acli": "cli.js",
      },
      "dependencies": {
        "@s/b": "workspace:*",
        "left-pad": "^1.0.0",
      },
    },
    "packages/b": {
      "name": "@s/b",
      "version": "0.0.1",
    },
  },
  "packages": {
    "@s/b": ["@s/b@workspace:packages/b"],

    "a": ["a@workspace:packages/a"],

    "left-pad": ["left-pad@1.3.0", "", {}, "sha512-AAAA"],

    "dev-tool": ["dev-tool@2.0.0", "", { "dependencies": { "left-pad": "^1.0.0" }, "bin": { "dt": "cli.js" } }, "sha512-BBBB"],
  }
}
`;

describe('parseBunLock', () => {
	it('reads workspace members as links with their bin and the workspace edges as flags', () => {
		const lock = parseBunLock(WORKSPACE_LOCK);
		expect(lock.format).toBe('bun.lock');
		expect(lock.lockfileVersion).toBe(2);
		expect(lock.workspaces).toMatchObject([
			{ path: 'packages/a', name: 'a' },
			{ path: 'packages/b', name: '@s/b' }
		]);
		const link = lock.packages.find((p) => p.name === 'a')!;
		expect(link).toMatchObject({
			kind: 'link',
			location: 'node_modules/a',
			resolved: 'packages/a',
			version: '1.2.3',
			bin: { acli: 'cli.js' }
		});
		expect(lock.packages.find((p) => p.name === '@s/b')).toMatchObject({
			kind: 'link',
			location: 'node_modules/@s/b'
		});
		// left-pad is a dependency of the workspace member a, so it is not dev
		expect(lock.packages.find((p) => p.name === 'left-pad')?.dev).toBe(false);
		expect(lock.packages.find((p) => p.name === 'dev-tool')).toMatchObject({
			kind: 'tarball',
			bin: { dt: 'cli.js' },
			integrity: 'sha512-BBBB'
		});
	});

	it('puts a copy keyed under a workspace member in that member own node_modules', () => {
		// output of bun 1.4.5 for workspaces a and b, a wanting is-number 6 and the root and b wanting 7
		const lock = parseBunLock(`{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": { "name": "wsroot", "devDependencies": { "is-number": "^7.0.0", }, },
    "packages/a": { "name": "a", "version": "1.0.0", "dependencies": { "is-number": "^6.0.0", }, },
    "packages/b": { "name": "b", "version": "1.0.0", "dependencies": { "is-number": "^7.0.0", }, },
  },
  "packages": {
    "a": ["a@workspace:packages/a"],
    "b": ["b@workspace:packages/b"],
    "is-number": ["is-number@7.0.0", "", {}, "sha512-AAAA"],
    "a/is-number": ["is-number@6.0.0", "", {}, "sha512-BBBB"],
  }
}`);
		expect(lock.packages.map((p) => [p.location, p.version, p.dev])).toEqual([
			['node_modules/a', '1.0.0', false],
			['node_modules/b', '1.0.0', false],
			['node_modules/is-number', '7.0.0', false],
			['packages/a/node_modules/is-number', '6.0.0', false]
		]);
	});

	it('reads nested keys, aliases, platform fields and unsupported sources', () => {
		const lock = parseBunLock(
			JSON.stringify({
				lockfileVersion: 1,
				workspaces: { '': { name: 'r', dependencies: { p: '1', alias: 'npm:real@1' } } },
				packages: {
					p: ['p@1.0.0', '', { dependencies: { c: '^2' }, os: 'none' }, 'sha512-P'],
					'p/c': ['c@2.0.0', '', { cpu: ['x64', 'arm64'], libc: 'musl' }, 'sha512-C'],
					c: ['c@1.0.0', '', { hasInstallScript: true, bundled: true }, 'sha512-C1'],
					alias: ['real@1.5.0', 'https://npm.example/', {}, 'sha512-R'],
					'@s/gh': ['@s/gh@github:user/repo#abc'],
					'@s/n': ['@s/n@3.0.0', '', { bin: 'cli.js' }, 'sha512-N']
				}
			})
		);
		const at = (location: string) => lock.packages.find((p) => p.location === location)!;
		expect(at('node_modules/p/node_modules/c')).toMatchObject({
			name: 'c',
			cpu: ['x64', 'arm64'],
			libc: ['musl']
		});
		expect(at('node_modules/p').os).toEqual(['none']);
		expect(at('node_modules/c')).toMatchObject({ hasInstallScript: true, bundled: true });
		expect(at('node_modules/alias')).toMatchObject({
			name: 'alias',
			packageName: 'real',
			registry: 'https://npm.example/'
		});
		expect(at('node_modules/@s/gh')).toMatchObject({ kind: 'unsupported' });
		expect(at('node_modules/@s/n').bin).toEqual({ n: 'cli.js' });
	});

	it('refuses what it does not know by name', async () => {
		const base = (packages: unknown, extra: Record<string, unknown> = {}) =>
			JSON.stringify({
				lockfileVersion: 1,
				workspaces: { '': { name: 'r' }, w: { name: 'w' } },
				packages,
				...extra
			});
		const cases: [string, string][] = [
			[
				JSON.stringify({ lockfileVersion: 3, workspaces: {}, packages: {} }),
				'lockfileVersion 3'
			],
			[base({}, { patchedDependencies: {} }), 'patchedDependencies'],
			[base({ a: ['a@1.0.0', '', { weird: 1 }, 'sha512-A'] }), 'weird'],
			[base({ a: ['a@1.0.0', ''] }), 'shape the reader does not know'],
			[base({ a: 'a@1.0.0' }), 'tuple the reader does not know']
		];
		for (const [text, mention] of cases) {
			const error = await rejectionOf(Promise.resolve().then(() => parseBunLock(text)));
			expect(codeOf(error), mention).toBe('UnsupportedFeature');
			expect((error as Error).message).toContain(mention);
		}
		const bad = await rejectionOf(Promise.resolve().then(() => parseBunLock('{ nope')));
		expect(codeOf(bad)).toBe('LockMismatch');
	});
});

const REAL = ['drangler', 'dashboard', 'worker'].filter((name) =>
	existsSync(join(REPOS, name, 'bun.lock'))
);

describe.skipIf(REAL.length === 0)('real bun.lock files', () => {
	it.each(REAL)(
		'%s parses to the packages its text lists and its package.json asks for',
		(name) => {
			const text = readFileSync(join(REPOS, name, 'bun.lock'), 'utf8');
			const manifest = JSON.parse(
				readFileSync(join(REPOS, name, 'package.json'), 'utf8')
			) as {
				dependencies?: Record<string, string>;
				devDependencies?: Record<string, string>;
			};
			const lock = parseBunLock(text);
			const listed = text.match(/^ {4}"[^"]+": \[/gm) ?? [];
			expect(lock.packages.length).toBe(listed.length);
			// a sibling checked out beside this one is a file: source, which is listed and not installed
			const local = lock.packages.filter((p) => p.kind !== 'tarball');
			expect(local.filter((p) => !p.version.startsWith('file:'))).toEqual([]);
			const fetched = lock.packages.filter((p) => p.kind === 'tarball');
			expect(fetched.every((p) => p.integrity?.startsWith('sha512-'))).toBe(true);

			expect(lock.root.dependencies).toEqual(manifest.dependencies ?? {});
			expect(lock.root.devDependencies).toEqual(manifest.devDependencies ?? {});
			const at = new Map(lock.packages.map((p) => [p.location, p] as const));
			for (const dep of Object.keys(manifest.dependencies ?? {})) {
				expect(at.get(`node_modules/${dep}`)?.dev, dep).toBe(false);
			}
			for (const dep of Object.keys(manifest.devDependencies ?? {})) {
				expect(at.has(`node_modules/${dep}`), dep).toBe(true);
			}
			expect(lock.packages.some((p) => p.dev)).toBe(true);
		}
	);
});
