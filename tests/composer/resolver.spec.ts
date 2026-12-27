import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { composerLockText, composerResolver } from '../../src/composer/resolver';
import type { SolveResult } from '../../src/composer/solver';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import type { Plan, Policy, Relaxation, Target } from '../../src/core/types';
import { installComposer } from '../../src/engine/composer';
import type { Ctx } from '../../src/engine/context';
import { newAccumulator } from '../../src/engine/receipt';
import { createMemoryHost } from '../../src/hosts/memory';
import { createMemoryBlobStore, readBytes } from '../../src/storage/cas';

const REPO = 'https://repo.test';
const enc = (text: string) => new TextEncoder().encode(text);

interface FakePackage {
	versions: string[];
	require?: Record<string, string>;
}

function fakeFetch(packages: Record<string, FakePackage>): typeof fetch {
	const served = new Map<string, Uint8Array>([
		[`${REPO}/packages.json`, enc(JSON.stringify({ 'metadata-url': '/p2/%package%.json' }))]
	]);
	for (const [name, { versions, require = {} }] of Object.entries(packages)) {
		const list = versions.map((version) => {
			const url = `${REPO}/dist/${name}-${version}.zip`;
			served.set(url, zipSync({ 'x.txt': [enc(`${name} ${version}`), {}] }));
			return {
				name: `acme/${name}`,
				version,
				version_normalized: `${version}.0`,
				type: 'library',
				dist: { type: 'zip', url },
				require
			};
		});
		served.set(
			`${REPO}/p2/acme/${name}.json`,
			enc(JSON.stringify({ packages: { [`acme/${name}`]: list } }))
		);
	}
	const fetch = async (input: string | URL | Request) => {
		const bytes = served.get(String(input));
		if (!bytes) return new Response(null, { status: 404 });
		return new Response(bytes as BodyInit, { status: 200 });
	};
	return fetch as unknown as typeof fetch;
}

function optionsFor(packages: Record<string, FakePackage>) {
	return {
		host: {
			fetch: fakeFetch(packages),
			blobs: createMemoryBlobStore(),
			credentials: { lease: async () => null }
		},
		meter: new BudgetMeter(defaultBudget('latency')),
		platform: { php: '8.3.0' }
	};
}

const rootWith = (require: Record<string, string>) => ({
	require,
	repositories: [{ type: 'composer', url: REPO }, { 'packagist.org': false }]
});

// acme/bad needs acme/a ^9, which the repository never has, so the solve cannot succeed
const PACKAGES: Record<string, FakePackage> = {
	a: { versions: ['1.0.0', '1.1.0', '2.0.0'] },
	bad: { versions: ['1.0.0'], require: { 'acme/a': '^9.0' } },
	b: { versions: ['1.0.0'] }
};

describe('composerResolver', () => {
	it('solves a root that has no lock into the newest version its constraint allows', async () => {
		const resolve = composerResolver(optionsFor(PACKAGES));
		const lock = await resolve({ composerJson: rootWith({ 'acme/a': '^1' }) });
		expect(lock.packages.map((p) => [p.name, p.version])).toEqual([['acme/a', '1.1.0']]);
	});

	it('writes require-dev packages into packages-dev, as composer update does', async () => {
		const root = {
			...rootWith({ 'acme/a': '^1' }),
			'require-dev': { 'acme/b': '^1' }
		};
		const parsed = JSON.parse(await composerLockText(optionsFor(PACKAGES))(root));
		expect(parsed.packages.map((p: { name: string }) => p.name)).toEqual(['acme/a']);
		expect(parsed['packages-dev'].map((p: { name: string }) => p.name)).toEqual(['acme/b']);
	});

	it('writes the lock text with the plugin api version composer 2.9 reports', async () => {
		const text = await composerLockText(optionsFor(PACKAGES))(rootWith({ 'acme/a': '*' }));
		expect(JSON.parse(text)['plugin-api-version']).toBe('2.9.0');
	});

	it('refuses an unsatisfiable root when nothing is optional', async () => {
		const resolve = composerResolver(optionsFor(PACKAGES));
		const error = await resolve({ composerJson: rootWith({ 'acme/bad': '*' }) }).catch(
			(e: unknown) => e
		);
		expect(isBuildsmithError(error) && error.code).toBe('Unsatisfiable');
	});

	it('leaves out an optional package that stops the solve, and records it', async () => {
		const left: Relaxation[] = [];
		const solved: SolveResult[] = [];
		const options = {
			...optionsFor(PACKAGES),
			optional: [{ name: 'acme/bad', rule: 'dev-helper' }],
			onLeftOut: (r: Relaxation) => left.push(r),
			onSolved: (r: SolveResult) => solved.push(r)
		};
		const root = rootWith({ 'acme/a': '^1', 'acme/bad': '*' });
		const text = await composerLockText(options)(root);
		expect(root.require).toEqual({ 'acme/a': '^1' });
		expect(JSON.parse(text).packages.map((p: { name: string }) => p.name)).toEqual(['acme/a']);
		expect(left).toHaveLength(1);
		expect(left[0]).toMatchObject({
			subject: 'acme/bad',
			requested: '*',
			effective: 'left out',
			rule: 'dev-helper'
		});
		expect(solved).toHaveLength(1);
	});

	it('keeps an optional package that does not stop the solve', async () => {
		const left: Relaxation[] = [];
		const options = {
			...optionsFor(PACKAGES),
			optional: [{ name: 'acme/a', rule: 'r' }],
			onLeftOut: (r: Relaxation) => left.push(r)
		};
		const root = rootWith({ 'acme/a': '*' });
		await composerLockText(options)(root);
		expect(root.require).toEqual({ 'acme/a': '*' });
		expect(left).toEqual([]);
	});
});

describe('installComposer: optional packages', () => {
	const policy: Policy = {
		lock: 'prefer',
		objective: 'latency',
		compression: { mode: 'none' },
		trustScope: 'resolver-test',
		budget: defaultBudget('latency')
	};
	const target: Target = { os: 'linux', arch: 'x64', runtime: { name: 'php', version: '8.3.0' } };

	it('writes the tree composer.json without the optional package it left out', async () => {
		const host = createMemoryHost({ fetch: fakeFetch(PACKAGES) });
		const ctx = {
			plan: { policy, target } as unknown as Plan,
			host,
			meter: new BudgetMeter(defaultBudget('latency')),
			acc: newAccumulator(),
			clock: () => 0,
			produced: new Map(),
			emit: () => {},
			step: () => undefined
		} as unknown as Ctx;
		const composerText = JSON.stringify({
			require: { 'acme/a': '^1', 'acme/bad': '*' },
			repositories: [{ type: 'composer', url: REPO }, { 'packagist.org': false }]
		});
		const { manifest } = await installComposer(ctx, {
			composerText,
			optional: [{ name: 'acme/bad', rule: 'project:drush' }]
		});
		const entry = manifest.entries.find((e) => e.path === 'composer.json');
		const bytes = await readBytes(host.blobs, entry!.digest!);
		expect(JSON.parse(new TextDecoder().decode(bytes!)).require).toEqual({ 'acme/a': '^1' });
		expect(ctx.acc.relaxations).toEqual([
			expect.objectContaining({
				subject: 'acme/bad',
				effective: 'left out',
				rule: 'project:drush'
			})
		]);
	});
});
