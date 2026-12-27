import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import { installNpmLock } from '../../src/npm/install';
import { lockedPackage } from '../../src/npm/lock';
import { parseBunLock } from '../../src/npm/lock-bun';
import { createMemoryBlobStore } from '../../src/storage/cas';
import {
	codeOf,
	enc,
	fakeHost,
	fileText,
	installOptions,
	noCredentials,
	policyFor,
	rejectionOf,
	servedPackage,
	sri1,
	sri512,
	tgz
} from './helpers';

const entryOf = (result: Awaited<ReturnType<typeof installNpmLock>>, path: string) =>
	result.manifest.entries.find((e) => e.path === path);

describe('installNpmLock layout', () => {
	it('writes packages where the lock says, with bins, modes and scoped names', async () => {
		const fake = fakeHost();
		const blobs = createMemoryBlobStore();
		const a = await servedPackage(
			fake,
			'node_modules/a',
			'1.0.0',
			{
				'package.json': { text: '{"name":"a"}' },
				'lib/index.js': { text: 'module.exports = 1' },
				'bin/a.js': { text: '#!/usr/bin/env node', mode: 0o755 }
			},
			{ bin: { a: './bin/a.js' } }
		);
		const nested = await servedPackage(fake, 'node_modules/a/node_modules/b', '2.0.0', {
			'index.js': { text: 'b2' }
		});
		const top = await servedPackage(fake, 'node_modules/b', '1.0.0', {
			'index.js': { text: 'b1' }
		});
		const scoped = await servedPackage(
			fake,
			'node_modules/@s/tool',
			'0.1.0',
			{
				'cli.js': { text: 'cli', mode: 0o644 }
			},
			{ bin: { tool: 'cli.js' } }
		);
		const result = await installNpmLock(
			installOptions([a, nested, top, scoped], fake, { blobs })
		);

		expect(await fileText(result, blobs, 'node_modules/a/lib/index.js')).toBe(
			'module.exports = 1'
		);
		expect(await fileText(result, blobs, 'node_modules/a/node_modules/b/index.js')).toBe('b2');
		expect(await fileText(result, blobs, 'node_modules/b/index.js')).toBe('b1');
		expect(entryOf(result, 'node_modules/a/bin/a.js')?.mode).toBe('100755');
		expect(entryOf(result, 'node_modules/a/lib/index.js')?.mode).toBe('100644');
		expect(entryOf(result, 'node_modules/.bin/a')).toMatchObject({
			mode: '120000',
			target: '../a/bin/a.js'
		});
		// a bin target becomes executable even when the tarball did not mark it
		expect(entryOf(result, 'node_modules/@s/tool/cli.js')?.mode).toBe('100755');
		expect(entryOf(result, 'node_modules/.bin/tool')?.target).toBe('../@s/tool/cli.js');
		expect(result.selected.map((s) => [s.location, s.provenance])).toEqual([
			['node_modules/@s/tool', 'lock-digest'],
			['node_modules/a', 'lock-digest'],
			['node_modules/a/node_modules/b', 'lock-digest'],
			['node_modules/b', 'lock-digest']
		]);
	});

	it('puts a nested package bin in the .bin beside it', async () => {
		const fake = fakeHost();
		const parent = await servedPackage(fake, 'node_modules/p', '1.0.0', { 'index.js': {} });
		const child = await servedPackage(
			fake,
			'node_modules/p/node_modules/c',
			'1.0.0',
			{ 'run.js': { mode: 0o755 } },
			{ bin: { run: 'run.js' } }
		);
		const result = await installNpmLock(installOptions([parent, child], fake));
		expect(entryOf(result, 'node_modules/p/node_modules/.bin/run')?.target).toBe('../c/run.js');
	});

	it('writes under a project directory', async () => {
		const fake = fakeHost();
		const a = await servedPackage(
			fake,
			'node_modules/a',
			'1.0.0',
			{ 'x.js': { text: 'x' } },
			{
				bin: { a: 'x.js' }
			}
		);
		const result = await installNpmLock(installOptions([a], fake, { directory: 'web/theme' }));
		expect(entryOf(result, 'web/theme/node_modules/a/x.js')).toBeDefined();
		expect(entryOf(result, 'web/theme/node_modules/.bin/a')?.target).toBe('../a/x.js');
	});

	it('stores a .gitignore as .npmignore the way npm does, and a .npmignore wins over it', async () => {
		const fake = fakeHost();
		const blobs = createMemoryBlobStore();
		const plain = await servedPackage(fake, 'node_modules/ignored', '1.0.0', {
			'stubs/.gitignore': { text: 'git' },
			'both/.gitignore': { text: 'git-both' },
			'both/.npmignore': { text: 'npm-both' },
			'late/.npmignore': { text: 'npm-late' },
			'late/.gitignore': { text: 'git-late' }
		});
		const result = await installNpmLock(installOptions([plain], fake, { blobs }));
		expect(await fileText(result, blobs, 'node_modules/ignored/stubs/.npmignore')).toBe('git');
		expect(entryOf(result, 'node_modules/ignored/stubs/.gitignore')).toBeUndefined();
		expect(await fileText(result, blobs, 'node_modules/ignored/both/.npmignore')).toBe(
			'npm-both'
		);
		expect(await fileText(result, blobs, 'node_modules/ignored/late/.npmignore')).toBe(
			'npm-late'
		);
		expect(entryOf(result, 'node_modules/ignored/late/.gitignore')).toBeUndefined();
	});

	it('warns and skips a bin whose file is missing, and keeps the first of two equal bin names', async () => {
		const fake = fakeHost();
		const a = await servedPackage(
			fake,
			'node_modules/a',
			'1.0.0',
			{ 'x.js': {} },
			{
				bin: { gone: 'missing.js', dup: 'x.js' }
			}
		);
		const b = await servedPackage(
			fake,
			'node_modules/b',
			'1.0.0',
			{ 'y.js': {} },
			{
				bin: { dup: 'y.js', 'bad/name': 'y.js', up: '../x.js' }
			}
		);
		const result = await installNpmLock(installOptions([a, b], fake));
		expect(entryOf(result, 'node_modules/.bin/gone')).toBeUndefined();
		expect(entryOf(result, 'node_modules/.bin/dup')?.target).toBe('../a/x.js');
		expect(entryOf(result, 'node_modules/.bin/up')).toBeUndefined();
		expect(result.warnings.map((w) => w.message).join('\n')).toMatch(/missing\.js/);
		expect(result.warnings.length).toBe(4);
	});

	it('links a workspace and its bin, and refuses a link that leaves the project', async () => {
		const fake = fakeHost();
		const ws = lockedPackage({
			location: 'node_modules/@s/ws',
			name: '@s/ws',
			version: '1.0.0',
			kind: 'link',
			resolved: 'packages/ws',
			bin: { ws: 'cli.js' }
		});
		const result = await installNpmLock(installOptions([ws], fake));
		expect(entryOf(result, 'node_modules/@s/ws')).toMatchObject({
			mode: '120000',
			target: '../../packages/ws'
		});
		expect(entryOf(result, 'node_modules/.bin/ws')?.target).toBe('../@s/ws/cli.js');

		const out = lockedPackage({
			location: 'node_modules/out',
			name: 'out',
			version: '1.0.0',
			kind: 'link',
			resolved: '../shared'
		});
		const error = await rejectionOf(installNpmLock(installOptions([out], fake)));
		expect(codeOf(error)).toBe('PolicyDenied');
	});
});

describe('installNpmLock selection', () => {
	it('skips dev, optional, platform and bundled packages and lists unsupported sources', async () => {
		const fake = fakeHost();
		const prod = await servedPackage(fake, 'node_modules/prod', '1.0.0', { 'i.js': {} });
		const dev = await servedPackage(
			fake,
			'node_modules/dev',
			'1.0.0',
			{ 'i.js': {} },
			{ dev: true }
		);
		const mac = await servedPackage(
			fake,
			'node_modules/mac',
			'1.0.0',
			{ 'i.js': {} },
			{
				optional: true,
				os: ['darwin']
			}
		);
		const arm = await servedPackage(
			fake,
			'node_modules/arm',
			'1.0.0',
			{ 'i.js': {} },
			{
				optional: true,
				cpu: ['arm64']
			}
		);
		const musl = await servedPackage(
			fake,
			'node_modules/musl',
			'1.0.0',
			{ 'i.js': {} },
			{
				optional: true,
				libc: ['musl']
			}
		);
		const glibc = await servedPackage(
			fake,
			'node_modules/glibc',
			'1.0.0',
			{ 'i.js': {} },
			{
				optional: true,
				libc: ['glibc']
			}
		);
		const none = await servedPackage(
			fake,
			'node_modules/none',
			'1.0.0',
			{ 'i.js': {} },
			{
				optional: true,
				os: ['none']
			}
		);
		const bundled = lockedPackage({
			location: 'node_modules/prod/node_modules/in-bundle',
			name: 'in-bundle',
			version: '1.0.0',
			kind: 'tarball',
			bundled: true
		});
		const git = lockedPackage({
			location: 'node_modules/g',
			name: 'g',
			version: '1.0.0',
			kind: 'unsupported',
			reason: 'git+ssh: sources are not installed'
		});
		const all = [prod, dev, mac, arm, musl, glibc, none, bundled, git];
		const result = await installNpmLock(installOptions(all, fake));
		expect(result.selected.map((s) => s.name)).toEqual(['glibc', 'prod']);
		expect(Object.fromEntries(result.skipped.map((s) => [s.name, s.cause]))).toEqual({
			dev: 'dev',
			mac: 'platform',
			arm: 'platform',
			musl: 'platform',
			none: 'platform',
			'in-bundle': 'bundled',
			g: 'unsupported'
		});
		expect(result.warnings.map((w) => w.location)).toEqual(['node_modules/g']);

		const withDev = await installNpmLock(installOptions([prod, dev], fake, { dev: true }));
		expect(withDev.selected.map((s) => s.name)).toEqual(['dev', 'prod']);
		const noOptional = await installNpmLock(
			installOptions([prod, glibc], fake, { optional: false })
		);
		expect(noOptional.selected.map((s) => s.name)).toEqual(['prod']);
	});

	it('skips a package only a skipped package needed and keeps one another package also needs', async () => {
		const fake = fakeHost();
		const host = await servedPackage(
			fake,
			'node_modules/host',
			'1.0.0',
			{ 'i.js': {} },
			{ dependencies: { shared: '1' }, optionalDependencies: { arm: '1' } }
		);
		const shared = await servedPackage(fake, 'node_modules/shared', '1.0.0', { 'i.js': {} });
		const arm = await servedPackage(
			fake,
			'node_modules/arm',
			'1.0.0',
			{ 'i.js': {} },
			{ optional: true, cpu: ['arm64'], dependencies: { child: '1', shared: '1' } }
		);
		const child = await servedPackage(
			fake,
			'node_modules/child',
			'1.0.0',
			{ 'i.js': {} },
			{
				optional: true
			}
		);
		const base = installOptions([host, shared, arm, child], fake);
		const result = await installNpmLock(
			installOptions([host, shared, arm, child], fake, {
				lock: { ...base.lock, root: { ...base.lock.root, dependencies: { host: '1' } } }
			})
		);
		expect(result.selected.map((s) => s.name)).toEqual(['host', 'shared']);
		expect(Object.fromEntries(result.skipped.map((s) => [s.name, s.cause]))).toEqual({
			arm: 'platform',
			child: 'orphan'
		});
	});

	it('reaches a nested copy through the nearest package, and a workspace dependency through its member', async () => {
		const fake = fakeHost();
		const top = await servedPackage(fake, 'node_modules/x', '1.0.0', { 'i.js': {} });
		const nested = await servedPackage(fake, 'node_modules/p/node_modules/x', '2.0.0', {
			'i.js': {}
		});
		const parent = await servedPackage(
			fake,
			'node_modules/p',
			'1.0.0',
			{ 'i.js': {} },
			{ dependencies: { x: '2' } }
		);
		const wsDep = await servedPackage(fake, 'packages/w/node_modules/y', '1.0.0', {
			'i.js': {}
		});
		const base = installOptions([top, nested, parent, wsDep], fake);
		const result = await installNpmLock(
			installOptions([top, nested, parent, wsDep], fake, {
				lock: {
					...base.lock,
					root: { ...base.lock.root, dependencies: { p: '1' } },
					workspaces: [
						{
							path: 'packages/w',
							name: 'w',
							dependencies: { y: '1' },
							devDependencies: {},
							optionalDependencies: {},
							peerDependencies: {}
						}
					]
				}
			})
		);
		expect(result.selected.map((s) => s.location)).toEqual([
			'node_modules/p',
			'node_modules/p/node_modules/x',
			'packages/w/node_modules/y'
		]);
		expect(result.skipped.map((s) => [s.location, s.cause])).toEqual([
			['node_modules/x', 'orphan']
		]);
	});

	it('warns about a required package that does not fit the platform', async () => {
		const fake = fakeHost();
		const win = await servedPackage(
			fake,
			'node_modules/win',
			'1.0.0',
			{ 'i.js': {} },
			{
				os: ['win32']
			}
		);
		const result = await installNpmLock(installOptions([win], fake));
		expect(result.selected).toEqual([]);
		expect(result.warnings[0]?.message).toMatch(/required/);
	});

	it('maps target names the way npm names platforms', async () => {
		const fake = fakeHost();
		const pkg = await servedPackage(
			fake,
			'node_modules/m',
			'1.0.0',
			{ 'i.js': {} },
			{
				os: ['darwin'],
				cpu: ['arm64']
			}
		);
		const result = await installNpmLock(
			installOptions([pkg], fake, { target: { os: 'macos', arch: 'aarch64' } })
		);
		expect(result.selected).toHaveLength(1);
	});

	it('reports packages with install scripts and the script names, and runs none', async () => {
		const fake = fakeHost();
		const pkg = await servedPackage(
			fake,
			'node_modules/native',
			'1.0.0',
			{
				'package.json': {
					text: '{"scripts":{"postinstall":"node x","test":"t","preinstall":"y"}}'
				}
			},
			{ hasInstallScript: true }
		);
		const gyp = await servedPackage(
			fake,
			'node_modules/gyp',
			'1.0.0',
			{ 'binding.gyp': {} },
			{
				hasInstallScript: true
			}
		);
		const result = await installNpmLock(installOptions([pkg, gyp], fake));
		expect(result.requiresExecution).toEqual([
			{ location: 'node_modules/gyp', name: 'gyp', version: '1.0.0', scripts: ['install'] },
			{
				location: 'node_modules/native',
				name: 'native',
				version: '1.0.0',
				scripts: ['preinstall', 'postinstall']
			}
		]);
	});
});

describe('installNpmLock fetching', () => {
	it('fetches one tarball per integrity and none on a warm run', async () => {
		const fake = fakeHost();
		const blobs = createMemoryBlobStore();
		const first = await servedPackage(fake, 'node_modules/a', '1.0.0', {
			'i.js': { text: 'same' }
		});
		const second = { ...first, location: 'node_modules/x/node_modules/a' };
		const cold = await installNpmLock(installOptions([first, second], fake, { blobs }));
		expect(fake.hits).toHaveLength(1);
		expect(cold.stats).toMatchObject({ requests: 1, extracted: 2 });
		expect(cold.known.size).toBe(1);

		fake.hits.length = 0;
		const warm = await installNpmLock(
			installOptions([first, second], fake, { blobs, known: cold.known })
		);
		expect(fake.hits).toHaveLength(0);
		expect(warm.stats).toMatchObject({ requests: 0, reused: 1 });
		expect(warm.manifest.digest).toBe(cold.manifest.digest);
	});

	it('refuses a tarball that does not match its sha512 and stores nothing', async () => {
		const fake = fakeHost();
		const blobs = createMemoryBlobStore();
		const pkg = await servedPackage(fake, 'node_modules/a', '1.0.0', { 'i.js': {} });
		fake.served.set(pkg.resolved!, await tgz({ 'i.js': { text: 'tampered' } }));
		const error = await rejectionOf(installNpmLock(installOptions([pkg], fake, { blobs })));
		expect(codeOf(error)).toBe('IntegrityMismatch');
		expect(blobs.keys()).toEqual([]);
	});

	it('accepts a sha1-only lock and refuses a sha1 mismatch', async () => {
		const fake = fakeHost();
		const bytes = await tgz({ 'i.js': { text: 'old' } });
		const url = 'https://registry.example.com/old/-/old-1.0.0.tgz';
		fake.served.set(url, bytes);
		const pkg = lockedPackage({
			location: 'node_modules/old',
			name: 'old',
			version: '1.0.0',
			kind: 'tarball',
			resolved: url,
			integrity: sri1(bytes)
		});
		const ok = await installNpmLock(installOptions([pkg], fake));
		expect(entryOf(ok, 'node_modules/old/i.js')).toBeDefined();

		const blobs = createMemoryBlobStore();
		fake.served.set(url, await tgz({ 'i.js': { text: 'other' } }));
		const error = await rejectionOf(installNpmLock(installOptions([pkg], fake, { blobs })));
		expect(codeOf(error)).toBe('IntegrityMismatch');
		expect(blobs.keys()).toEqual([]);
	});

	it('refuses an integrity string it cannot read and takes a package with none on first use', async () => {
		const fake = fakeHost();
		const bytes = await tgz({ 'i.js': {} });
		const url = 'https://registry.example.com/n/-/n-1.0.0.tgz';
		fake.served.set(url, bytes);
		const base = {
			location: 'node_modules/n',
			name: 'n',
			version: '1.0.0',
			kind: 'tarball' as const,
			resolved: url
		};
		const bad = await rejectionOf(
			installNpmLock(
				installOptions([lockedPackage({ ...base, integrity: 'md5-AAAA' })], fake)
			)
		);
		expect(codeOf(bad)).toBe('LockMismatch');
		const none = await installNpmLock(installOptions([lockedPackage(base)], fake));
		expect(none.selected[0]?.provenance).toBe('trust-on-first-use');
	});

	it('derives the tarball URL from the registry when the lock has none', async () => {
		const fake = fakeHost();
		const bytes = await tgz({ 'i.js': {} });
		const corp = await tgz({ 'i.js': { text: 'corp' } });
		fake.served.set('https://registry.npmjs.org/@s/n/-/n-1.2.3.tgz', bytes);
		fake.served.set('https://npm.corp.example/@corp/p/-/p-2.0.0.tgz', corp);
		const pkgs = [
			lockedPackage({
				location: 'node_modules/@s/n',
				name: '@s/n',
				version: '1.2.3',
				kind: 'tarball',
				integrity: sri512(bytes)
			}),
			lockedPackage({
				location: 'node_modules/alias',
				name: 'alias',
				packageName: '@corp/p',
				version: '2.0.0',
				kind: 'tarball',
				integrity: sri512(corp)
			})
		];
		const result = await installNpmLock(
			installOptions(pkgs, fake, {
				registry: { npmrc: { '@corp:registry': 'https://npm.corp.example/' } }
			})
		);
		expect(result.selected).toHaveLength(2);
		expect(fake.hits.sort()).toEqual([
			'https://npm.corp.example/@corp/p/-/p-2.0.0.tgz',
			'https://registry.npmjs.org/@s/n/-/n-1.2.3.tgz'
		]);
	});

	it('refuses http, private hosts and endless redirects, and guards each redirect hop', async () => {
		const fake = fakeHost();
		const bytes = await tgz({ 'i.js': {} });
		const make = (resolved: string) =>
			lockedPackage({
				location: 'node_modules/n',
				name: 'n',
				version: '1.0.0',
				kind: 'tarball',
				resolved,
				integrity: sri512(bytes)
			});
		for (const resolved of [
			'http://registry.example.com/n.tgz',
			'https://localhost/n.tgz',
			'https://10.0.0.5/n.tgz'
		]) {
			const error = await rejectionOf(installNpmLock(installOptions([make(resolved)], fake)));
			expect(codeOf(error)).toBe('PolicyDenied');
		}
		fake.served.set('https://registry.example.com/hop', 'https://192.168.1.1/n.tgz');
		const hop = await rejectionOf(
			installNpmLock(installOptions([make('https://registry.example.com/hop')], fake))
		);
		expect(codeOf(hop)).toBe('PolicyDenied');
		fake.served.set('https://registry.example.com/a', 'https://registry.example.com/b');
		fake.served.set('https://registry.example.com/b', 'https://registry.example.com/a');
		const loop = await rejectionOf(
			installNpmLock(installOptions([make('https://registry.example.com/a')], fake))
		);
		expect(codeOf(loop)).toBe('NetworkFailure');
		expect(fake.hits.some((url) => url.includes('localhost') || url.startsWith('http:'))).toBe(
			false
		);
	});

	it('sends a credential lease only to its own host and never reports it', async () => {
		const fake = fakeHost();
		const bytes = await tgz({ 'i.js': {} });
		fake.served.set('https://private.example.com/n.tgz', bytes);
		const pkg = lockedPackage({
			location: 'node_modules/n',
			name: 'n',
			version: '1.0.0',
			kind: 'tarball',
			resolved: 'https://private.example.com/n.tgz',
			integrity: sri512(bytes)
		});
		const result = await installNpmLock(
			installOptions([pkg], fake, {
				host: {
					fetch: fake.fetch,
					blobs: createMemoryBlobStore(),
					credentials: {
						lease: async ({ host }) =>
							host === 'private.example.com'
								? { scheme: 'bearer', value: 'sekret' }
								: null
					}
				}
			})
		);
		expect(fake.headers[0]?.get('authorization')).toBe('Bearer sekret');
		expect(JSON.stringify([result.warnings, result.skipped, result.selected])).not.toContain(
			'sekret'
		);
	});

	it('runs no more downloads at once than the budget allows', async () => {
		const fake = fakeHost(10);
		const packages = [];
		for (let i = 0; i < 8; i++) {
			packages.push(
				await servedPackage(fake, `node_modules/p${i}`, '1.0.0', {
					'i.js': { text: String(i) }
				})
			);
		}
		const budget = { ...defaultBudget('latency'), maxConcurrentFetches: 2 };
		await installNpmLock(
			installOptions(packages, fake, {
				meter: new BudgetMeter(budget),
				policy: policyFor(undefined, budget)
			})
		);
		expect(fake.gauge.max).toBe(2);
		expect(fake.hits).toHaveLength(8);
	});

	it('stops when the transfer budget is spent', async () => {
		const fake = fakeHost();
		const pkg = await servedPackage(fake, 'node_modules/a', '1.0.0', {
			'big.js': { bytes: new Uint8Array(4096).map((_, i) => (i * 31) % 251) }
		});
		const budget = { ...defaultBudget('latency'), maxTransferBytes: 100 };
		const error = await rejectionOf(
			installNpmLock(
				installOptions([pkg], fake, {
					meter: new BudgetMeter(budget),
					policy: policyFor(undefined, budget)
				})
			)
		);
		expect(codeOf(error)).toBe('BudgetExhausted');
	});
});

describe('installNpmLock archive safety', () => {
	const make = async (files: Parameters<typeof tgz>[0], prefix?: string) => {
		const fake = fakeHost();
		const bytes = await tgz(files, prefix);
		const url = 'https://registry.example.com/n/-/n-1.0.0.tgz';
		fake.served.set(url, bytes);
		const pkg = lockedPackage({
			location: 'node_modules/n',
			name: 'n',
			version: '1.0.0',
			kind: 'tarball',
			resolved: url,
			integrity: sri512(bytes)
		});
		return { fake, pkg };
	};

	it('refuses a path that climbs out of the package', async () => {
		const { fake, pkg } = await make({ '../../evil.js': { text: 'x' } });
		const error = await rejectionOf(installNpmLock(installOptions([pkg], fake)));
		expect(codeOf(error)).toBe('PolicyDenied');
	});

	it('refuses a link that points out of the package and keeps one that stays inside', async () => {
		const outside = await make({ 'l.js': { link: '../../outside' } });
		const escaped = await rejectionOf(
			installNpmLock(installOptions([outside.pkg], outside.fake))
		);
		expect(codeOf(escaped)).toBe('PolicyDenied');

		const inside = await make({ 'real.js': { text: 'r' }, 'alias.js': { link: 'real.js' } });
		const result = await installNpmLock(installOptions([inside.pkg], inside.fake));
		expect(entryOf(result, 'node_modules/n/alias.js')).toMatchObject({
			mode: '120000',
			target: 'real.js'
		});
	});

	it('refuses a .git entry and a file two packages write', async () => {
		const git = await make({ '.git/config': { text: 'x' } });
		expect(codeOf(await rejectionOf(installNpmLock(installOptions([git.pkg], git.fake))))).toBe(
			'PolicyDenied'
		);

		const fake = fakeHost();
		const parent = await servedPackage(fake, 'node_modules/p', '1.0.0', {
			'node_modules/c/i.js': { text: 'from parent' }
		});
		const child = await servedPackage(fake, 'node_modules/p/node_modules/c', '1.0.0', {
			'i.js': { text: 'from child' }
		});
		const error = await rejectionOf(installNpmLock(installOptions([parent, child], fake)));
		expect(codeOf(error)).toBe('Conflict');
	});

	it('refuses bytes that are not a gzip tarball', async () => {
		const fake = fakeHost();
		const bytes = enc('this is not a tarball');
		const url = 'https://registry.example.com/n/-/n-1.0.0.tgz';
		fake.served.set(url, bytes);
		const pkg = lockedPackage({
			location: 'node_modules/n',
			name: 'n',
			version: '1.0.0',
			kind: 'tarball',
			resolved: url,
			integrity: sri512(bytes)
		});
		const error = await rejectionOf(installNpmLock(installOptions([pkg], fake)));
		expect(isBuildsmithError(error)).toBe(true);
		expect(codeOf(error)).toBe('PolicyDenied');
	});
});

describe('installNpmLock repairs and retries', () => {
	it('warns once per case collision and installs both files', async () => {
		const fake = fakeHost();
		const a = await servedPackage(fake, 'node_modules/a', '1.0.0', {
			'Readme.md': { text: 'upper' },
			'readme.md': { text: 'lower' },
			'ok.js': {}
		});
		const result = await installNpmLock(installOptions([a], fake));
		expect(entryOf(result, 'node_modules/a/Readme.md')).toBeDefined();
		expect(entryOf(result, 'node_modules/a/readme.md')).toBeDefined();
		expect(result.warnings.map((w) => w.message)).toEqual([
			'paths differ only by case: node_modules/a/Readme.md, node_modules/a/readme.md'
		]);
	});

	it('warns and skips a package with no tarball URL that can be resolved', async () => {
		const fake = fakeHost();
		const good = await servedPackage(fake, 'node_modules/good', '1.0.0', { 'i.js': {} });
		const broken = lockedPackage({
			location: 'node_modules/broken',
			name: 'broken',
			version: '1.0.0',
			kind: 'tarball',
			resolved: 'https://'
		});
		const result = await installNpmLock(installOptions([good, broken], fake));
		expect(result.selected.map((s) => s.name)).toEqual(['good']);
		expect(result.skipped).toMatchObject([{ name: 'broken', cause: 'unsupported' }]);
		expect(result.warnings[0]?.message).toMatch(/no resolvable tarball URL/);
	});

	const flaky = async (statuses: number[]) => {
		const fake = fakeHost();
		const pkg = await servedPackage(fake, 'node_modules/a', '1.0.0', { 'i.js': {} });
		const bytes = fake.served.get(pkg.resolved!) as Uint8Array;
		let calls = 0;
		const fetchFn = (async () => {
			const status = statuses[calls++] ?? 200;
			return status === 200
				? new Response(bytes, { status })
				: new Response('no', { status });
		}) as unknown as typeof fetch;
		return {
			pkg,
			calls: () => calls,
			options: installOptions([pkg], fake, {
				retryDelayMs: 1,
				host: { fetch: fetchFn, blobs: createMemoryBlobStore(), credentials: noCredentials }
			})
		};
	};

	it('retries a server error and then succeeds', async () => {
		const { options, calls } = await flaky([503, 429]);
		const result = await installNpmLock(options);
		expect(result.selected).toHaveLength(1);
		expect(calls()).toBe(3);
	});

	it('fails hard when the tarball still cannot be fetched after the retries', async () => {
		const { options, calls } = await flaky([500, 500, 500, 500]);
		const error = await rejectionOf(installNpmLock(options));
		expect(codeOf(error)).toBe('NetworkFailure');
		expect(calls()).toBe(3);
	});

	it('does not retry a missing tarball', async () => {
		const { options, calls } = await flaky([404, 404]);
		expect(codeOf(await rejectionOf(installNpmLock(options)))).toBe('NetworkFailure');
		expect(calls()).toBe(1);
	});
});

describe('installNpmLock patches', () => {
	const PATCH = [
		'diff --git a/index.js b/index.js',
		'--- a/index.js',
		'+++ b/index.js',
		'@@ -1,2 +1,2 @@',
		' one',
		'-two',
		'+patched',
		''
	].join('\n');

	const setup = async () => {
		const fake = fakeHost();
		const a = await servedPackage(fake, 'node_modules/a', '1.0.0', {
			'index.js': { text: 'one\ntwo\n' }
		});
		const nested = await servedPackage(fake, 'node_modules/x/node_modules/a', '1.0.0', {
			'index.js': { text: 'one\ntwo\n' }
		});
		const other = await servedPackage(fake, 'node_modules/x/node_modules/b', '1.0.0', {
			'index.js': { text: 'one\ntwo\n' }
		});
		const scoped = await servedPackage(fake, 'node_modules/@s/pkg', '2.0.0', {
			'index.js': { text: 'one\ntwo\n' }
		});
		return { fake, packages: [a, nested, other, scoped] };
	};

	it('applies a patch to the copy at its own path, scoped and nested names included', async () => {
		const { fake, packages } = await setup();
		const blobs = createMemoryBlobStore();
		const result = await installNpmLock(
			installOptions(packages, fake, {
				blobs,
				patchFiles: [
					{ fileName: 'a+1.0.0.patch', text: PATCH },
					{ fileName: 'a+9.9.9.patch', text: PATCH },
					{ fileName: '@s+pkg+2.0.0.patch', text: PATCH },
					{ fileName: 'x++b+1.0.0.patch', text: PATCH },
					{ fileName: 'a+1.0.0.dev.patch', text: PATCH }
				]
			})
		);
		const patched = async (path: string) =>
			(await fileText(result, blobs, `${path}/index.js`)) === 'one\npatched\n';
		expect(await patched('node_modules/a')).toBe(true);
		expect(await patched('node_modules/@s/pkg')).toBe(true);
		expect(await patched('node_modules/x/node_modules/b')).toBe(true);
		// a plain name patches the top-level copy only, never the one nested under x
		expect(await patched('node_modules/x/node_modules/a')).toBe(false);
		const byStatus = result.patches
			.map((p) => `${p.status}:${p.package}:${p.location ?? ''}`)
			.sort();
		expect(byStatus).toEqual([
			'applied:@s/pkg:node_modules/@s/pkg',
			'applied:a:node_modules/a',
			'applied:x/b:node_modules/x/node_modules/b',
			'skipped:a+1.0.0.dev.patch:',
			'skipped:a:'
		]);
	});

	it('stops on a patch that does not apply under exit and records it under tolerate', async () => {
		const { fake, packages } = await setup();
		const bad = PATCH.replace('-two', '-three');
		const patchFiles = [{ fileName: 'a+1.0.0.patch', text: bad }];
		const error = await rejectionOf(
			installNpmLock(
				installOptions(packages, fake, {
					patchFiles,
					policy: policyFor({ mode: 'apply', onFailure: 'exit' })
				})
			)
		);
		expect(codeOf(error)).toBe('Conflict');
		const tolerated = await installNpmLock(
			installOptions(packages, fake, {
				patchFiles,
				policy: policyFor({ mode: 'apply', onFailure: 'tolerate' })
			})
		);
		expect(tolerated.patches.filter((p) => p.status === 'failed')).toHaveLength(1);
		expect(tolerated.warnings.length).toBe(1);
	});

	it('skips patches under mode skip and for skipPackages', async () => {
		const { fake, packages } = await setup();
		const patchFiles = [{ fileName: 'a+1.0.0.patch', text: PATCH }];
		for (const patches of [
			{ mode: 'skip' as const, onFailure: 'exit' as const },
			{ mode: 'apply' as const, onFailure: 'exit' as const, skipPackages: ['a'] }
		]) {
			const result = await installNpmLock(
				installOptions(packages, fake, { patchFiles, policy: policyFor(patches) })
			);
			expect(result.patches.map((p) => p.status)).toEqual(['skipped']);
		}
	});

	it('passes a frozen policy because the digest comes from the patch file', async () => {
		const { fake, packages } = await setup();
		const result = await installNpmLock(
			installOptions(packages, fake, {
				patchFiles: [{ fileName: 'a+1.0.0.patch', text: PATCH }],
				policy: { ...policyFor(), lock: 'frozen' }
			})
		);
		expect(result.patches.every((p) => p.sha256?.length === 64)).toBe(true);
	});
});

const WORKER_LOCK = '/Users/gamer/gmitch215/drupflare/worker/bun.lock';

describe.skipIf(!existsSync(WORKER_LOCK))('installNpmLock on a real lock layout', () => {
	it('places every package of the worker lock where the lock says, with synthetic tarballs', async () => {
		const lock = parseBunLock(readFileSync(WORKER_LOCK, 'utf8'));
		const fake = fakeHost();
		const packages = [];
		for (const pkg of lock.packages) {
			const files: Record<string, { text?: string; mode?: number }> = {
				'package.json': {
					text: JSON.stringify({ name: pkg.packageName, version: pkg.version })
				}
			};
			for (const path of Object.values(pkg.bin))
				files[path.replace(/^\.\//, '')] = { text: '#!/bin/sh' };
			const bytes = await tgz(files);
			const url = `https://registry.npmjs.org/${pkg.packageName}/-/${pkg.packageName.split('/').pop()}-${pkg.version}.tgz`;
			fake.served.set(url, bytes);
			// the real integrity belongs to the real tarball, so this run takes each one on first use
			packages.push({ ...pkg, integrity: undefined });
		}
		const result = await installNpmLock(
			installOptions(packages, fake, {
				lock: { ...lock, packages },
				dev: true
			})
		);
		const installed = new Set(result.selected.map((s) => s.location));
		expect(result.selected.length + result.skipped.length).toBe(lock.packages.length);
		for (const pkg of lock.packages) {
			if (!installed.has(pkg.location)) continue;
			expect(entryOf(result, `${pkg.location}/package.json`), pkg.location).toBeDefined();
			expect(pkg.os.length === 0 || pkg.os.includes('linux'), pkg.location).toBe(true);
			expect(pkg.cpu.length === 0 || pkg.cpu.includes('x64'), pkg.location).toBe(true);
		}
		const bins = result.manifest.entries.filter((e) => e.path.includes('/.bin/'));
		expect(bins.length).toBeGreaterThan(0);
		for (const bin of bins) expect(bin.mode).toBe('120000');
		// two packages can ship one bin name; the first location keeps it, as bun and npm do
		expect(result.warnings.filter((w) => !/already linked/.test(w.message))).toEqual([]);
		// one request per distinct tarball, though the same version sits at several locations
		const distinct = new Set(result.selected.map((s) => `${s.name}@${s.version}`));
		expect(result.stats.requests).toBe(distinct.size);
	});
});
