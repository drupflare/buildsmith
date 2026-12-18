import { describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { parsePackageLock } from '../../src/npm/lock-npm';
import type { NpmRegistry, NpmVersion } from '../../src/npm/metadata';
import { resolveNpm, writePackageLock, type NpmResolveOptions } from '../../src/npm/resolve';
import { codeOf, rejectionOf } from './helpers';

type VersionSpec = Partial<NpmVersion>;
type Spec = Record<
	string,
	{ tags?: Record<string, string>; versions: Record<string, VersionSpec> }
>;

function registryOf(spec: Spec): NpmRegistry & { asked: string[] } {
	const asked: string[] = [];
	return {
		asked,
		async packument(name) {
			asked.push(name);
			const entry = spec[name];
			if (!entry) return null;
			const versions: Record<string, NpmVersion> = {};
			for (const [version, partial] of Object.entries(entry.versions)) {
				versions[version] = {
					version,
					dependencies: {},
					optionalDependencies: {},
					peerDependencies: {},
					optionalPeers: [],
					os: [],
					cpu: [],
					libc: [],
					bin: {},
					hasInstallScript: false,
					tarball: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`,
					integrity: `sha512-${name}-${version}`,
					...partial
				};
			}
			return { name, distTags: entry.tags ?? {}, versions };
		}
	};
}

const placed = (result: Awaited<ReturnType<typeof resolveNpm>>) =>
	Object.fromEntries(result.selected.map((s) => [s.location, s.version]));

const run = (
	manifest: Record<string, unknown>,
	spec: Spec,
	extra: Partial<NpmResolveOptions> = {}
) => resolveNpm({ manifest, registry: registryOf(spec), ...extra });

describe('resolveNpm placement', () => {
	it('hoists to the top and nests the conflicting version under its parent', async () => {
		const result = await run(
			{ dependencies: { a: '^1', b: '^1' } },
			{
				a: { versions: { '1.0.0': { dependencies: { c: '^1' } } } },
				b: { versions: { '1.0.0': { dependencies: { c: '^2' } } } },
				c: { versions: { '1.0.0': {}, '1.4.0': {}, '2.0.0': {} } }
			}
		);
		expect(placed(result)).toEqual({
			'node_modules/a': '1.0.0',
			'node_modules/b': '1.0.0',
			'node_modules/c': '1.4.0',
			'node_modules/b/node_modules/c': '2.0.0'
		});
	});

	it('reuses a version that already fits instead of fetching the highest', async () => {
		const registry = registryOf({
			a: { versions: { '1.0.0': { dependencies: { d: '1.0.0' } } } },
			b: { versions: { '1.0.0': { dependencies: { d: '^1' } } } },
			d: { versions: { '1.0.0': {}, '1.5.0': {} } }
		});
		const result = await resolveNpm({
			manifest: { dependencies: { a: '1', b: '1' } },
			registry
		});
		expect(placed(result)).toMatchObject({ 'node_modules/d': '1.0.0' });
		expect(Object.keys(placed(result)).filter((l) => l.endsWith('/d'))).toHaveLength(1);
	});

	it('handles a cycle and a dependency that points back up the tree', async () => {
		const result = await run(
			{ dependencies: { a: '1' } },
			{
				a: { versions: { '1.0.0': { dependencies: { b: '1' } } } },
				b: { versions: { '1.0.0': { dependencies: { a: '1' } } } }
			}
		);
		expect(placed(result)).toEqual({ 'node_modules/a': '1.0.0', 'node_modules/b': '1.0.0' });
	});

	it('picks latest when it fits, avoids deprecated versions, and reads tags and aliases', async () => {
		const result = await run(
			{ dependencies: { p: '^1', q: '^1', t: 'beta', al: 'npm:real@^2' } },
			{
				p: { tags: { latest: '1.2.0' }, versions: { '1.2.0': {}, '1.5.0': {} } },
				q: {
					tags: { latest: '2.0.0' },
					versions: { '1.1.0': {}, '1.9.0': { deprecated: 'bad' }, '2.0.0': {} }
				},
				t: {
					tags: { beta: '3.0.0-beta.1' },
					versions: { '2.0.0': {}, '3.0.0-beta.1': {} }
				},
				real: { versions: { '2.1.0': {}, '3.0.0': {} } }
			}
		);
		expect(placed(result)).toEqual({
			'node_modules/p': '1.2.0',
			'node_modules/q': '1.1.0',
			'node_modules/t': '3.0.0-beta.1',
			'node_modules/al': '2.1.0'
		});
		const alias = result.lock.packages.find((p) => p.location === 'node_modules/al')!;
		expect(alias.packageName).toBe('real');
		expect(alias.resolved).toContain('/real/-/real-2.1.0.tgz');
	});
});

describe('resolveNpm failures', () => {
	it('skips a required dependency nothing satisfies, warns, and lists it as missing', async () => {
		const result = await run(
			{ name: 'app', dependencies: { a: '^1', absent: '1' } },
			{
				a: { versions: { '1.0.0': { dependencies: { gone: '^1', sibling: '1' } } } },
				gone: { versions: { '0.1.0': {} } },
				sibling: { versions: { '1.0.0': {} } }
			}
		);
		expect(placed(result)).toEqual({
			'node_modules/a': '1.0.0',
			'node_modules/sibling': '1.0.0'
		});
		expect(result.missing).toEqual([
			{ name: 'absent', range: '1', requiredBy: 'app' },
			{ name: 'gone', range: '^1', requiredBy: 'a' }
		]);
		expect(result.warnings.map((w) => w.message)).toEqual([
			'unsatisfiable: absent@1 required by app: not on the registry; skipped',
			'unsatisfiable: gone@^1 required by a: no version fits; skipped'
		]);
	});

	it('throws only for a root package.json that is not an object', async () => {
		for (const manifest of [null, [], 'x']) {
			const error = await rejectionOf(
				resolveNpm({ manifest: manifest as never, registry: registryOf({}) })
			);
			expect(codeOf(error)).toBe('Unsatisfiable');
		}
	});

	it('skips an unsatisfiable optional dependency, and a required one below it, without listing them as missing', async () => {
		const result = await run(
			{ dependencies: { a: '1' }, optionalDependencies: { fancy: '^9', ghost: '1' } },
			{
				a: { versions: { '1.0.0': {} } },
				fancy: { versions: { '1.0.0': {} } },
				ghost: { versions: { '1.0.0': { dependencies: { nowhere: '1' } } } }
			}
		);
		expect(Object.keys(placed(result)).sort()).toEqual([
			'node_modules/a',
			'node_modules/ghost'
		]);
		expect(result.warnings.map((w) => [w.kind, w.from, w.dependency])).toEqual([
			['unsatisfiable', '(root)', 'fancy'],
			['unsatisfiable', 'ghost', 'nowhere']
		]);
		expect(result.missing).toEqual([]);
	});

	it('warns about a peer that conflicts or is missing, stays quiet for an optional peer, and installs none', async () => {
		const result = await run(
			{ dependencies: { host: '1', react: '^18' } },
			{
				host: {
					versions: {
						'1.0.0': {
							peerDependencies: { react: '^17', missing: '1', optionalOne: '1' },
							optionalPeers: ['optionalOne']
						}
					}
				},
				react: { versions: { '18.2.0': {} } },
				missing: { versions: { '1.0.0': {} } }
			}
		);
		expect(Object.keys(placed(result))).not.toContain('node_modules/missing');
		expect(result.warnings.map((w) => [w.kind, w.dependency])).toEqual([
			['peer-conflict', 'react'],
			['missing-peer', 'missing']
		]);
	});

	it('warns and skips specs that are not registry ranges', async () => {
		const result = await run(
			{
				dependencies: {
					a: '1',
					g: 'github:user/repo',
					f: 'file:../x',
					u: 'https://x.example/t.tgz'
				}
			},
			{ a: { versions: { '1.0.0': {} } } }
		);
		expect(Object.keys(placed(result))).toEqual(['node_modules/a']);
		expect(result.warnings.map((w) => [w.kind, w.dependency])).toEqual([
			['unsupported-spec', 'g'],
			['unsupported-spec', 'f'],
			['unsupported-spec', 'u']
		]);
	});

	it('counts decisions on the meter', async () => {
		const budget = { ...defaultBudget('latency'), maxDecisions: 1 };
		const error = await rejectionOf(
			run(
				{ dependencies: { a: '1', b: '1' } },
				{ a: { versions: { '1.0.0': {} } }, b: { versions: { '1.0.0': {} } } },
				{ meter: new BudgetMeter(budget) }
			)
		);
		expect(codeOf(error)).toBe('BudgetExhausted');
	});
});

describe('resolveNpm overrides', () => {
	const spec: Spec = {
		a: { versions: { '1.0.0': { dependencies: { c: '^1' } } } },
		b: { versions: { '1.0.0': { dependencies: { c: '^1' } } } },
		c: { versions: { '1.0.0': {}, '1.9.0': {}, '2.0.0': {} } }
	};
	const manifest = { dependencies: { a: '1', b: '1' } };

	it('applies an npm override to every request and one level under a parent', async () => {
		const all = await run({ ...manifest, overrides: { c: '2.0.0' } }, spec);
		expect(placed(all)['node_modules/c']).toBe('2.0.0');
		const nested = await run(
			{ dependencies: { b: '1', a: '1' }, overrides: { a: { c: '1.0.0' } } },
			spec
		);
		expect(placed(nested)).toMatchObject({
			'node_modules/c': '1.9.0',
			'node_modules/a/node_modules/c': '1.0.0'
		});
		const ranged = await run({ ...manifest, overrides: { 'c@^1': '2.0.0' } }, spec);
		expect(placed(ranged)['node_modules/c']).toBe('2.0.0');
	});

	it('applies resolutions by name, with a glob and under a parent, and $ references', async () => {
		const glob = await run({ ...manifest, resolutions: { '**/c': '1.0.0' } }, spec);
		expect(placed(glob)['node_modules/c']).toBe('1.0.0');
		const parent = await run({ ...manifest, resolutions: { 'b/c': '2.0.0' } }, spec);
		expect(placed(parent)).toMatchObject({ 'node_modules/b/node_modules/c': '2.0.0' });
		const ref = await run(
			{ dependencies: { a: '1', b: '1', c: '2.0.0' }, overrides: { c: '$c' } },
			spec
		);
		expect(placed(ref)['node_modules/c']).toBe('2.0.0');
	});

	it('warns about an override nested deeper than one level', async () => {
		const result = await run({ ...manifest, overrides: { a: { b: { c: '1.0.0' } } } }, spec);
		expect(result.warnings.map((w) => w.kind)).toEqual(['override']);
	});
});

describe('resolveNpm output', () => {
	const spec: Spec = {
		prod: {
			versions: {
				'1.0.0': { bin: { prod: 'cli.js' }, hasInstallScript: true, os: ['linux'] }
			}
		},
		dev: { versions: { '1.0.0': { integrity: undefined } } },
		opt: { versions: { '1.0.0': {} } }
	};
	const manifest = {
		name: 'app',
		version: '1.0.0',
		dependencies: { prod: '1' },
		devDependencies: { dev: '1' },
		optionalDependencies: { opt: '1' }
	};

	it('flags dev and optional packages and gives each a provenance', async () => {
		const result = await run(manifest, spec);
		const by = Object.fromEntries(result.lock.packages.map((p) => [p.name, p]));
		expect([by.prod?.dev, by.dev?.dev, by.opt?.optional]).toEqual([false, true, true]);
		expect(Object.fromEntries(result.selected.map((s) => [s.name, s.provenance]))).toEqual({
			dev: 'trust-on-first-use',
			opt: 'publisher-digest',
			prod: 'publisher-digest'
		});
		const noDev = await run(manifest, spec, { dev: false });
		expect(noDev.selected.map((s) => s.name)).toEqual(['opt', 'prod']);
	});

	it('writes a package-lock.json that reads back to the same packages', async () => {
		const result = await run(manifest, spec);
		const text = writePackageLock(result.lock);
		expect(text.endsWith('\n')).toBe(true);
		expect(JSON.parse(text).lockfileVersion).toBe(3);
		const back = parsePackageLock(text);
		expect(back.root).toEqual(result.lock.root);
		expect(back.packages).toEqual(result.lock.packages);
		expect(writePackageLock(back)).toBe(text);
	});

	it('keeps an alias, a workspace link and optional peers through the lock text', () => {
		const lock = parsePackageLock(
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					'': { name: 'x' },
					'node_modules/al': {
						name: 'real',
						version: '1.0.0',
						resolved: 'https://registry.npmjs.org/real/-/real-1.0.0.tgz',
						integrity: 'sha512-AAAA',
						peerDependencies: { p: '1' },
						peerDependenciesMeta: { p: { optional: true } },
						os: ['linux']
					},
					'node_modules/ws': { resolved: 'packages/ws', link: true },
					'packages/ws': { name: 'ws', version: '1.0.0' }
				}
			})
		);
		const again = parsePackageLock(writePackageLock(lock));
		expect(again.packages).toEqual(lock.packages);
	});
});
