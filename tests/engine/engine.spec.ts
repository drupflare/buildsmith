import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PROVISION_OPERATION } from '../../src/cms/drupal/install';
import { contentHash } from '../../src/composer/content-hash';
import type { PatchOutcome } from '../../src/composer/install';
import { solveComposer } from '../../src/composer/resolver';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import type { Digest } from '../../src/core/hash';
import type {
	BuildEvent,
	Checkpoint,
	CheckpointStore,
	Plan,
	Policy,
	Request,
	Solver,
	Target,
	TreeEntry
} from '../../src/core/types';
import { plan, run, type EngineHost } from '../../src/engine';
import { addRecipes, layoutPath } from '../../src/engine/cms/drupal';
import { unappliedPatches, unreadPatchFiles } from '../../src/engine/composer';
import { createMemoryHost } from '../../src/hosts/memory';
import { putBytes, readBytes } from '../../src/storage/cas';
import { buildManifest } from '../../src/storage/manifest';
// The anachron package entry cannot load under vitest; its tokenizer module loads directly.
import { tokenize } from '../../node_modules/@drupflare/anachron/dist/php-tokens.js';
import { fakeHost, sri512, tgz } from '../npm/helpers';
import { hasGit } from '../utils/git';
import { startReceiveServer, type ReceiveServer } from '../utils/receive-server';
import { makeTreeRepo } from '../utils/tree-repo';

const enc = (text: string) => new TextEncoder().encode(text);
/** The report path provisionDrupal reads from the runner's outputs. */
const RESULT_PATH = 'tmp/buildsmith-result.json';
const CLOCK_MS = 1_700_000_000_000;
const target: Target = { os: 'linux', arch: 'x64', runtime: { name: 'php', version: '8.3.0' } };
const policy: Policy = {
	lock: 'prefer',
	objective: 'latency',
	compression: { mode: 'none' },
	trustScope: 'engine-test',
	budget: defaultBudget('latency')
};

function memoryCheckpoint(): CheckpointStore & { data: Map<string, Checkpoint> } {
	const data = new Map<string, Checkpoint>();
	return {
		data,
		async load(job) {
			return data.get(job) ?? null;
		},
		async save(job, checkpoint) {
			data.set(job, checkpoint);
		}
	};
}

function hostWith(extra: Partial<EngineHost> = {}): EngineHost {
	return { ...createMemoryHost({ clock: () => CLOCK_MS }), tokenize, ...extra };
}

async function paths(host: EngineHost, digest: Digest): Promise<string[]> {
	const manifest = await host.trees.get(digest);
	return manifest?.entries.map((e) => e.path) ?? [];
}

describe('engine: plan and run', () => {
	const scratch: string[] = [];
	let server: ReceiveServer | undefined;
	afterAll(async () => {
		await server?.close();
		for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
	});

	it('fetches an archive source, extracts it, and replays from the checkpoint', async () => {
		const fake = fakeHost();
		const url = 'https://files.example.test/app.tgz';
		fake.served.set(
			url,
			await tgz({ 'composer.json': { text: '{"require":{}}' }, 'src/a.txt': { text: 'a' } })
		);
		const checkpoint = memoryCheckpoint();
		const host = hostWith({ fetch: fake.fetch, checkpoint });
		const request: Request = {
			kind: 'source',
			source: { kind: 'archive', url, strip: 1 },
			target
		};

		const first = await plan(request, { host, policy });
		expect(first.digest).toBe((await plan(request, { host, policy })).digest);
		const receipt = await run(first, host);
		expect(receipt.outcome).toBe('complete');
		expect(receipt.tree).toBeDefined();
		expect(await paths(host, receipt.tree!)).toEqual(['composer.json', 'src/a.txt']);

		const hits = fake.hits.length;
		const again = await run(first, host);
		expect(again.outcome).toBe('complete');
		expect(again.reuse.tasksSkipped).toBe(2);
		expect(again.tree).toBe(receipt.tree);
		expect(fake.hits.length).toBe(hits);
	});

	it('refuses a plan whose content changed after sealing', async () => {
		const host = hostWith();
		const digest = await putBytes(host.blobs, enc('{"require":{}}'));
		const sealed = await plan(
			{
				kind: 'package',
				ecosystem: 'pip',
				manifest: { path: 'requirements.txt', digest },
				target
			},
			{ host, policy }
		);
		const tampered: Plan = { ...sealed, policy: { ...sealed.policy, lock: 'frozen' } };
		const receipt = await run(tampered, host);
		expect(receipt.outcome).toBe('failed');
		expect(receipt.error?.code).toBe('IntegrityMismatch');
	});

	it('resolves a git source to its commit and fetches the tree', async () => {
		if (!hasGit) return;
		const repo = makeTreeRepo();
		const scratchDir = mkdtempSync(join(tmpdir(), 'buildsmith-engine-'));
		scratch.push(scratchDir, repo.dir);
		const bare = join(scratchDir, 'repo.git');
		execFileSync('git', ['clone', '-q', '--bare', repo.dir, bare]);
		server = await startReceiveServer(bare);
		const remote = 'https://git.example.test/owner/repo.git';
		const host = hostWith({
			fetch: ((input: string | URL | Request, init?: RequestInit) =>
				globalThis.fetch(
					String(input).replace('https://git.example.test', server!.url),
					init
				)) as typeof fetch
		});
		const built = await plan(
			{ kind: 'source', source: { kind: 'git', remote, ref: 'main' }, target },
			{ host, policy }
		);
		expect(built.pins['source.commit']).toBe(repo.commit);
		const receipt = await run(built, host);
		expect(receipt.outcome).toBe('complete');
		expect(await paths(host, receipt.tree!)).toContain('src/a.php');
		repo.cleanup();
	});

	it('replays an npm lock into node_modules and lists the package it installed', async () => {
		const fake = fakeHost();
		const tarball = await tgz({ 'index.js': { text: 'module.exports = 1;' } });
		const resolved = 'https://registry.example.test/left-pad/-/left-pad-1.0.0.tgz';
		fake.served.set(resolved, tarball);
		const lock = JSON.stringify({
			name: 'app',
			version: '1.0.0',
			lockfileVersion: 3,
			requires: true,
			packages: {
				'': { name: 'app', version: '1.0.0', dependencies: { 'left-pad': '1.0.0' } },
				'node_modules/left-pad': {
					version: '1.0.0',
					resolved,
					integrity: sri512(tarball)
				}
			}
		});
		const host = hostWith({ fetch: fake.fetch });
		const manifest = await putBytes(host.blobs, enc('{"name":"app"}'));
		const lockDigest = await putBytes(host.blobs, enc(lock));
		const built = await plan(
			{
				kind: 'package',
				ecosystem: 'npm',
				manifest: { path: 'package.json', digest: manifest },
				lock: { path: 'package-lock.json', digest: lockDigest },
				target
			},
			{ host, policy }
		);
		const receipt = await run(built, host);
		expect(receipt.outcome).toBe('complete');
		expect(await paths(host, receipt.tree!)).toContain('node_modules/left-pad/index.js');
		expect(receipt.selected.map((s) => s.name)).toEqual(['left-pad']);
	});

	it('installs a lock beside the tree it is given, in the directory its manifest is in', async () => {
		const fake = fakeHost();
		const prod = await tgz({ 'index.js': { text: 'module.exports = 1;' } });
		const dev = await tgz({ 'index.js': { text: 'module.exports = 2;' } });
		const prodUrl = 'https://registry.example.test/left-pad/-/left-pad-1.0.0.tgz';
		const devUrl = 'https://registry.example.test/only-dev/-/only-dev-1.0.0.tgz';
		fake.served.set(prodUrl, prod);
		fake.served.set(devUrl, dev);
		const lock = JSON.stringify({
			name: 'sage',
			lockfileVersion: 3,
			requires: true,
			packages: {
				'': {
					name: 'sage',
					dependencies: { 'left-pad': '1.0.0' },
					devDependencies: { 'only-dev': '1.0.0' }
				},
				'node_modules/left-pad': {
					version: '1.0.0',
					resolved: prodUrl,
					integrity: sri512(prod)
				},
				'node_modules/only-dev': {
					version: '1.0.0',
					resolved: devUrl,
					integrity: sri512(dev),
					dev: true
				}
			}
		});
		const host = hostWith({ fetch: fake.fetch });
		const base = await host.trees.put([
			{
				path: 'web/app/themes/sage/functions.php',
				mode: '100644',
				size: 2,
				digest: await putBytes(host.blobs, enc('<?'))
			}
		]);
		const manifest = await putBytes(host.blobs, enc('{"name":"sage"}'));
		const lockDigest = await putBytes(host.blobs, enc(lock));
		const request = {
			kind: 'package',
			ecosystem: 'npm',
			manifest: { path: 'web/app/themes/sage/package.json', digest: manifest },
			lock: { path: 'web/app/themes/sage/package-lock.json', digest: lockDigest },
			target,
			tree: base.digest
		} as const;

		const prodOnly = await run(await plan(request, { host, policy }), host);
		expect(prodOnly.outcome).toBe('complete');
		const prodPaths = await paths(host, prodOnly.tree!);
		expect(prodPaths).toContain('web/app/themes/sage/functions.php');
		expect(prodPaths).toContain('web/app/themes/sage/node_modules/left-pad/index.js');
		expect(prodPaths.some((p) => p.includes('only-dev'))).toBe(false);

		const devPlan = await plan({ ...request, dev: true }, { host, policy });
		const withDev = await run(devPlan, host);
		expect(withDev.outcome).toBe('complete');
		expect(await paths(host, withDev.tree!)).toContain(
			'web/app/themes/sage/node_modules/only-dev/index.js'
		);
		// a cached install must not be reused for another tree or dev setting
		const keyOf = (p: Plan) => p.tasks.find((t) => t.kind === 'npm-install')!.idempotencyKey;
		expect(keyOf(devPlan)).not.toBe(keyOf(await plan(request, { host, policy })));
	});

	it('solves a composer project that has no lock, and refuses a frozen policy without one', async () => {
		const host = hostWith();
		const manifest = await putBytes(host.blobs, enc('{"require":{}}'));
		const built = await plan(
			{
				kind: 'package',
				ecosystem: 'composer',
				manifest: { path: 'composer.json', digest: manifest },
				target
			},
			{ host, policy }
		);
		const receipt = await run(built, host);
		expect(receipt.outcome).toBe('complete');
		expect(receipt.constraints.effective).toEqual({ lock: 'solved' });
		expect(await paths(host, receipt.tree!)).toContain('composer.lock');

		const lockEntry = (await host.trees.get(receipt.tree!))!.entries.find(
			(e) => e.path === 'composer.lock'
		)!;
		const replay = await plan(
			{
				kind: 'package',
				ecosystem: 'composer',
				manifest: { path: 'composer.json', digest: manifest },
				lock: { path: 'composer.lock', digest: lockEntry.digest! },
				target
			},
			{ host, policy }
		);
		const replayed = await run(replay, host);
		expect(replayed.outcome).toBe('complete');
		expect(replayed.constraints.effective).toEqual({ lock: 'replayed' });

		const frozen = await plan(
			{
				kind: 'package',
				ecosystem: 'composer',
				manifest: { path: 'composer.json', digest: manifest },
				target
			},
			{ host, policy: { ...policy, lock: 'frozen' } }
		);
		const refused = await run(frozen, host);
		expect(refused.outcome).toBe('failed');
		expect(refused.error?.code).toBe('LockMismatch');
	});

	it('provides php-64bit on a 64-bit target, as composer does', async () => {
		const host = hostWith();
		const manifest = await putBytes(host.blobs, enc('{"require":{"php-64bit":"^8.3"}}'));
		const built = await plan(
			{
				kind: 'package',
				ecosystem: 'composer',
				manifest: { path: 'composer.json', digest: manifest },
				target
			},
			{ host, policy }
		);
		const receipt = await run(built, host);
		expect(receipt.error).toBeUndefined();
		expect(receipt.outcome).toBe('complete');
	});

	it('adds a package to a stale lock without moving or looking up the locked ones', async () => {
		const fake = fakeHost();
		const repo = 'https://repo.example.test';
		const version = async (name: string, v: string, require = {}) => {
			const url = `${repo}/dist/${name}-${v}.tgz`;
			fake.served.set(url, await tgz({ 'x.txt': { text: `${name} ${v}` } }));
			return {
				name: `acme/${name}`,
				version: v,
				version_normalized: `${v}.0`,
				type: 'library',
				dist: { type: 'tar', url },
				require
			};
		};
		const [a, newer, b] = await Promise.all([
			version('a', '1.0.0'),
			version('a', '1.1.0'),
			version('b', '1.0.0', {
				'acme/a': '^1.0',
				'composer-plugin-api': '^2.3',
				'composer-runtime-api': '^2.2'
			})
		]);
		fake.served.set(
			`${repo}/packages.json`,
			enc(JSON.stringify({ 'metadata-url': '/p2/%package%.json' }))
		);
		for (const [name, versions] of [
			['a', [newer, a]],
			['b', [b]]
		] as const) {
			fake.served.set(
				`${repo}/p2/acme/${name}.json`,
				enc(JSON.stringify({ packages: { [`acme/${name}`]: versions } }))
			);
		}
		const repositories = [{ type: 'composer', url: repo }, { 'packagist.org': false }];
		const before = { require: { 'acme/a': '^1' }, repositories };
		const host = hostWith({ fetch: fake.fetch });
		const lock = await putBytes(
			host.blobs,
			enc(
				JSON.stringify({
					'content-hash': contentHash(before),
					packages: [a],
					'packages-dev': []
				})
			)
		);
		const manifest = await putBytes(
			host.blobs,
			enc(JSON.stringify({ require: { 'acme/a': '^1', 'acme/b': '^1' }, repositories }))
		);
		const built = await plan(
			{
				kind: 'package',
				ecosystem: 'composer',
				manifest: { path: 'composer.json', digest: manifest },
				lock: { path: 'composer.lock', digest: lock },
				target
			},
			{ host, policy }
		);
		const receipt = await run(built, host);
		expect(receipt.error).toBeUndefined();
		expect(receipt.selected.map((s) => `${s.name} ${s.version}`).sort()).toEqual([
			'acme/a 1.0.0',
			'acme/b 1.0.0'
		]);
		expect(fake.hits).not.toContain(`${repo}/p2/acme/a.json`);
	});

	it('waits for the handler before a task starts, and outlives a handler that rejects', async () => {
		const fake = fakeHost();
		const url = 'https://files.example.test/app.tgz';
		fake.served.set(url, await tgz({ 'a.txt': { text: 'a' } }));
		const order: string[] = [];
		const host = hostWith({
			fetch: (async (input: string, init?: RequestInit) => {
				order.push('fetch');
				return fake.fetch(input, init);
			}) as typeof fetch
		});
		const built = await plan(
			{ kind: 'source', source: { kind: 'archive', url }, target },
			{ host, policy }
		);
		order.length = 0;
		const receipt = await run(built, host, {
			onEvent: async (event) => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				if (event.message === 'Downloading source archive') order.push('sent');
				throw new Error('the progress store is down');
			}
		});
		expect(receipt.outcome).toBe('complete');
		expect(order.indexOf('sent')).toBeGreaterThanOrEqual(0);
		if (order.includes('fetch')) {
			expect(order.indexOf('sent')).toBeLessThan(order.indexOf('fetch'));
		}
	});

	it('reports a count per package and progress that only moves forward to 1', async () => {
		const fake = fakeHost();
		const packages = [];
		for (const name of ['a', 'b', 'c']) {
			const url = `https://files.example.test/${name}.tgz`;
			fake.served.set(url, await tgz({ 'x.txt': { text: name } }));
			packages.push({
				name: `acme/${name}`,
				version: '1.0.0',
				type: 'library',
				dist: { type: 'tar', url }
			});
		}
		const host = hostWith({ fetch: fake.fetch });
		const manifest = await putBytes(host.blobs, enc('{"require":{}}'));
		const lock = await putBytes(
			host.blobs,
			enc(
				JSON.stringify({
					'content-hash': contentHash({ require: {} }),
					packages,
					'packages-dev': []
				})
			)
		);
		const built = await plan(
			{
				kind: 'package',
				ecosystem: 'composer',
				manifest: { path: 'composer.json', digest: manifest },
				lock: { path: 'composer.lock', digest: lock },
				target
			},
			{ host, policy }
		);
		const events: BuildEvent[] = [];
		const receipt = await run(built, host, { onEvent: (event) => events.push(event) });
		expect(receipt.error).toBeUndefined();
		expect(receipt.outcome).toBe('complete');

		const ids = built.tasks.map((t) => t.id);
		expect(events.every((e) => ids.includes(e.task))).toBe(true);
		const values = events.map((e) => e.progress!);
		expect(values).toEqual([...values].sort((x, y) => x - y));
		expect(values[0]).toBe(0);
		expect(values.at(-1)).toBe(1);
		expect(events.filter((e) => e.step).map((e) => e.step)).toEqual([
			{ done: 1, total: 3 },
			{ done: 2, total: 3 },
			{ done: 3, total: 3 }
		]);
		expect(events.at(-1)?.message).toBe('Installed Composer packages');
		const lines = events.map((e) => e.message).filter((m) => m.startsWith('- '));
		expect(lines.filter((m) => m.startsWith('- Downloading acme/'))).toHaveLength(3);
		expect(lines.filter((m) => m.endsWith(': Extracting archive'))).toHaveLength(3);
	});

	it('blocks an ecosystem with no installer', async () => {
		const host = hostWith();
		const digest = await putBytes(host.blobs, enc('cargo'));
		const built = await plan(
			{
				kind: 'package',
				ecosystem: 'cargo',
				manifest: { path: 'Cargo.toml', digest },
				target
			},
			{ host, policy }
		);
		const receipt = await run(built, host);
		expect(receipt.outcome).toBe('blocked');
		expect(receipt.error?.code).toBe('UnsupportedFeature');
	});

	it('blocks a provision with no runner, keeps the prepared tree, and finishes from the checkpoint', async () => {
		const checkpoint = memoryCheckpoint();
		const host = hostWith({ checkpoint });
		const digests = await Promise.all([
			putBytes(host.blobs, enc('{"require":{}}')),
			putBytes(host.blobs, enc('<?php')),
			putBytes(host.blobs, enc('<?php'))
		]);
		const entries: TreeEntry[] = [
			{ path: 'composer.json', mode: '100644', size: 14, digest: digests[0]! },
			{
				path: 'core/includes/install.core.inc',
				mode: '100644',
				size: 5,
				digest: digests[1]!
			},
			{ path: 'autoload.php', mode: '100644', size: 5, digest: digests[2]! }
		];
		const source = await buildManifest(entries);
		await host.trees.put(source.entries);

		const request: Request = {
			kind: 'provision',
			source: { kind: 'tree', digest: source.digest },
			cms: { name: 'drupal', version: '11.0.0' },
			target,
			input: { site: { name: 'Test site' } }
		};
		const built = await plan(request, { host, policy });
		expect(built.requires).toEqual([{ language: 'php', operations: [PROVISION_OPERATION] }]);

		const blocked = await run(built, host);
		expect(blocked.outcome).toBe('blocked');
		expect(blocked.error?.code).toBe('ExecutionRequired');
		expect(blocked.error?.detail).toEqual({
			capability: { language: 'php', operations: [PROVISION_OPERATION] }
		});
		expect(blocked.tree).toBeDefined();
		expect(blocked.outputs['provision.install/tree']).toBe('missing');

		const report = enc(
			JSON.stringify({
				phpVersion: '8.3.0',
				tables: 1,
				installTasks: 1,
				extraModules: [],
				database: 'sites/default/site.sqlite'
			})
		);
		const reportDigest = await putBytes(host.blobs, report);
		const dbDigest = await putBytes(host.blobs, enc('CREATE TABLE t(x);'));
		const withRunner: EngineHost = {
			...host,
			runner: {
				capabilities: [{ language: 'php', operations: [PROVISION_OPERATION] }],
				async run() {
					return {
						exitCode: 0,
						done: true,
						outputs: {
							[RESULT_PATH]: reportDigest,
							'sites/default/site.sqlite': dbDigest
						},
						wallMs: 1,
						limits: { memoryBytes: 1 }
					};
				}
			}
		};
		const finished = await run(built, withRunner);
		expect(finished.outcome).toBe('complete');
		expect(finished.assurance).toBe('initialized');
		expect(finished.reuse.tasksSkipped).toBe(2);
		expect(finished.execution?.[0]?.operation).toBe(PROVISION_OPERATION);
		expect(await paths(host, finished.tree!)).toContain('sites/default/site.sqlite');

		// the wasm interpreter lists '*' instead of naming operations
		await checkpoint.save(built.digest, {
			...(await checkpoint.load(built.digest))!,
			done: ['source.tree', 'provision.prepare']
		});
		const any = await run(built, {
			...withRunner,
			runner: {
				...withRunner.runner!,
				capabilities: [{ language: 'php', operations: ['*'] }]
			}
		});
		expect(any.outcome).toBe('complete');
	});

	it('commits an edit on the branch and returns the new commit', async () => {
		if (!hasGit) return;
		const repo = makeTreeRepo();
		const scratchDir = mkdtempSync(join(tmpdir(), 'buildsmith-edit-'));
		scratch.push(scratchDir, repo.dir);
		const bare = join(scratchDir, 'repo.git');
		execFileSync('git', ['clone', '-q', '--bare', repo.dir, bare]);
		server = await startReceiveServer(bare);
		const remote = 'https://git.example.test/owner/repo.git';
		const host = hostWith({
			fetch: ((input: string | URL | Request, init?: RequestInit) =>
				globalThis.fetch(
					String(input).replace('https://git.example.test', server!.url),
					init
				)) as typeof fetch
		});
		const built = await plan(
			{
				kind: 'edit',
				base: { remote, commit: repo.commit },
				edits: [{ op: 'write', path: 'NEW.txt', content: 'hello\n' }],
				branch: 'main',
				author: { name: 'Engine Test', email: 'engine@example.test' },
				message: 'add NEW.txt'
			} as Request & { kind: 'edit' },
			{ host, policy }
		);
		const receipt = await run(built, host);
		expect(receipt.outcome).toBe('complete');
		expect(receipt.commit).toMatch(/^[0-9a-f]{40}$/);
		expect(
			execFileSync('git', ['rev-parse', 'main'], { cwd: bare, encoding: 'utf8' }).trim()
		).toBe(receipt.commit);
		repo.cleanup();
	});

	it('writes a DFTB1 bundle from a tree through the host exporter', async () => {
		const host = hostWith({
			exporter: {
				async dump() {
					return enc('CREATE TABLE t(x);\nINSERT INTO t VALUES (1);\n');
				}
			}
		});
		const db = await putBytes(host.blobs, enc('sqlite'));
		const file = await putBytes(host.blobs, enc('a'));
		const composer = await putBytes(host.blobs, enc('{"require":{}}'));
		const lock = await putBytes(host.blobs, enc('{}'));
		const manifest = await buildManifest([
			{ path: 'composer.json', mode: '100644', size: 14, digest: composer },
			{ path: 'composer.lock', mode: '100644', size: 2, digest: lock },
			{ path: 'sites/default/site.sqlite', mode: '100644', size: 6, digest: db },
			{ path: 'sites/default/files/a.txt', mode: '100644', size: 1, digest: file }
		]);
		await host.trees.put(manifest.entries);
		const built = await plan(
			{
				kind: 'export',
				format: 'dftb1',
				tree: manifest.digest,
				input: {
					entryId: 'site-1',
					commit: 'a'.repeat(40),
					phpVersion: '8.3.0',
					buildSeconds: 12,
					databasePath: 'sites/default/site.sqlite',
					filesRoot: 'sites/default/files'
				}
			},
			{ host, policy }
		);
		const receipt = await run(built, host);
		expect(receipt.error).toBeUndefined();
		expect(receipt.outcome).toBe('complete');
		const bundle = await readBytes(host.blobs, receipt.bundle as Digest);
		expect(new TextDecoder().decode(bundle!.subarray(0, 6))).toBe('DFTB1\n');
	});

	it('refuses an edit that names an expectedBlob', async () => {
		const host = hostWith();
		await expect(
			plan(
				{
					kind: 'edit',
					base: { remote: 'https://git.example.test/o/r.git', commit: 'a'.repeat(40) },
					edits: [{ op: 'delete', path: 'x', expectedBlob: 'sha1:' + 'b'.repeat(40) }],
					branch: 'main',
					author: { name: 'n', email: 'e@example.test' }
				} as Request & { kind: 'edit' },
				{ host, policy }
			)
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});
});

describe('engine: a solve in another object', () => {
	const composerJson = JSON.stringify({
		require: { 'acme/lib': '^1' },
		repositories: [
			{
				type: 'package',
				package: { name: 'acme/lib', version: '1.0.0', type: 'metapackage' }
			},
			{ 'packagist.org': false }
		]
	});
	const build = async (solver: Solver) => {
		const host = hostWith({ solver });
		const digest = await putBytes(host.blobs, enc(composerJson));
		const request: Request = {
			kind: 'package',
			ecosystem: 'composer',
			manifest: { path: 'composer.json', digest },
			target
		};
		const receipt = await run(await plan(request, { host, policy }), host);
		const tree = receipt.tree ? await host.trees.get(receipt.tree) : null;
		const entry = tree?.entries.find((e) => e.path === 'composer.lock');
		const lock = entry
			? new TextDecoder().decode((await readBytes(host.blobs, entry.digest!))!)
			: '';
		return { ...receipt, lock };
	};

	it('asks host.solver for the lock, with plain data both ways', async () => {
		const asked: string[][] = [];
		const receipt = await build({
			async solve(request) {
				asked.push(Object.keys(request.composerJson.require as object));
				// the round trip RPC would make
				const reply = await solveComposer(JSON.parse(JSON.stringify(request)), {
					host: hostWith(),
					meter: new BudgetMeter(defaultBudget('latency'))
				});
				return JSON.parse(JSON.stringify(reply));
			}
		});
		expect(receipt.outcome).toBe('complete');
		expect(receipt.constraints.effective).toEqual({ lock: 'solved' });
		expect(asked).toEqual([['acme/lib']]);
		expect(receipt.lock).toContain('"name": "acme/lib"');
	});

	it('keeps the error code a remote solve reports', async () => {
		const receipt = await build({
			async solve() {
				return {
					ok: false,
					error: { code: 'BudgetExhausted', message: 'too large', retrySafe: false }
				};
			}
		});
		expect(receipt.outcome).toBe('failed');
		expect(receipt.error?.code).toBe('BudgetExhausted');
	});
});

describe('engine: each CMS plans its own steps', () => {
	const provision = (name: 'wordpress' | 'joomla', version: string, site: object): Request => ({
		kind: 'provision',
		cms: { name, version },
		target,
		input: { site }
	});

	it('refuses a WordPress install whose host has no driver map', async () => {
		const request = provision('wordpress', '7.1', {
			name: 'Site',
			origin: 'https://site.example.test'
		});
		await expect(plan(request, { host: hostWith(), policy })).rejects.toThrow(
			/no WordPress driver/
		);
	});

	it('plans a WordPress install with no Drupal or composer step', async () => {
		const request = provision('wordpress', '7.1', {
			name: 'Site',
			origin: 'https://site.example.test'
		});
		const host = hostWith({ wordpressDriver: { 'wp-content/db.php': '<?php // bridge' } });
		const built = await plan(request, { host, policy });
		expect(built.tasks.map((t) => t.kind)).toEqual(['wordpress-prepare', 'wordpress-install']);
		expect(built.requires).toEqual([
			{ language: 'php', operations: ['install-wordpress', 'activate-wordpress'] }
		]);
	});

	it('plans a Joomla install and keeps the database out of the plan', async () => {
		const request = provision('joomla', '6', { name: 'Site', adminEmail: 'a@example.test' });
		const host = hostWith({
			database: {
				host: 'db',
				name: 'joomla',
				user: 'joomla',
				password: 'plan-must-not-hold-this',
				prefix: 'j_'
			}
		});
		const built = await plan(request, { host, policy });
		expect(built.tasks.map((t) => t.kind)).toEqual(['joomla-prepare', 'joomla-install']);
		expect(JSON.stringify(built)).not.toContain('plan-must-not-hold-this');
	});

	it('plans a WordPress project from its source, composer install first', async () => {
		const request = {
			...provision('wordpress', '7.1', { name: 'S', origin: 'https://s.example.test' }),
			source: { kind: 'tree', digest: 'sha1:00' as Digest }
		} as Request;
		const host = hostWith({ wordpressDriver: { 'wp-content/db.php': '<?php // bridge' } });
		const built = await plan(request, { host, policy });
		expect(built.tasks.map((t) => t.kind)).toEqual([
			'tree-load',
			'wordpress-prepare',
			'wordpress-install'
		]);
		expect(built.tasks[1]!.needs).toEqual(['source.tree']);
	});

	it('leaves a project checking only the PHP version, since the runtime stands in for extensions', async () => {
		const seen: string[] = [];
		let blobs: EngineHost['blobs'] | undefined;
		let trees: EngineHost['trees'] | undefined;
		const host = hostWith({
			wordpressDriver: { 'wp-content/db.php': '<?php // bridge' },
			runner: {
				capabilities: [
					{ language: 'php', operations: ['install-wordpress', 'activate-wordpress'] }
				],
				async run(_job, handle) {
					const entries = (await trees!.get(handle.digest))!.entries;
					const check = entries.find((e) =>
						e.path.endsWith('composer/platform_check.php')
					);
					const bytes = check?.digest ? await readBytes(blobs!, check.digest) : null;
					seen.push(bytes ? new TextDecoder().decode(bytes) : '');
					throw new Error('stop after the tree is read');
				}
			}
		});
		blobs = host.blobs;
		trees = host.trees;
		const composer = JSON.stringify({ require: { php: '>=8.1', 'ext-iconv': '*' } });
		const lock = JSON.stringify({ 'content-hash': contentHash(composer), packages: [] });
		const files = [];
		for (const [path, text] of [
			['composer.json', composer],
			['composer.lock', lock]
		] as const) {
			const bytes = new TextEncoder().encode(text);
			const digest = await putBytes(host.blobs, bytes);
			files.push({ path, mode: '100644' as const, size: bytes.byteLength, digest });
		}
		const source = await host.trees.put(files);
		const request = {
			...provision('wordpress', '7.1', { name: 'S', origin: 'https://s.example.test' }),
			source: { kind: 'tree', digest: source.digest }
		} as Request;
		await run(await plan(request, { host, policy }), host);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toContain('PHP_VERSION_ID');
		expect(seen[0]).not.toContain('iconv');
	});

	it('checks only the PHP version on a Drupal tree too', async () => {
		const seen: string[] = [];
		let blobs: EngineHost['blobs'] | undefined;
		let trees: EngineHost['trees'] | undefined;
		const host = hostWith({
			runner: {
				capabilities: [{ language: 'php', operations: [PROVISION_OPERATION] }],
				async run(_job, handle) {
					const entries = (await trees!.get(handle.digest))!.entries;
					const check = entries.find((e) =>
						e.path.endsWith('composer/platform_check.php')
					);
					const bytes = check?.digest ? await readBytes(blobs!, check.digest) : null;
					seen.push(bytes ? new TextDecoder().decode(bytes) : '');
					throw new Error('stop after the tree is read');
				}
			}
		});
		blobs = host.blobs;
		trees = host.trees;
		const composer = JSON.stringify({ require: { php: '>=8.1', 'ext-iconv': '*' } });
		const lock = JSON.stringify({ 'content-hash': contentHash(composer), packages: [] });
		const files = [];
		for (const [path, text] of [
			['autoload.php', '<?php'],
			['composer.json', composer],
			['composer.lock', lock],
			['core/includes/install.core.inc', '<?php']
		] as const) {
			const bytes = new TextEncoder().encode(text);
			const digest = await putBytes(host.blobs, bytes);
			files.push({ path, mode: '100644' as const, size: bytes.byteLength, digest });
		}
		const source = await host.trees.put(files);
		const request: Request = {
			kind: 'provision',
			source: { kind: 'tree', digest: source.digest },
			cms: { name: 'drupal', version: '11.0.0' },
			target,
			input: { site: { name: 'Test site' } }
		};
		await run(await plan(request, { host, policy }), host);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toContain('PHP_VERSION_ID');
		expect(seen[0]).not.toContain('iconv');
	});

	it('installs on a copy whose Fibers use the stand-in and hands back the files unchanged', async () => {
		let ran: Record<string, string> = {};
		let blobs: EngineHost['blobs'] | undefined;
		let trees: EngineHost['trees'] | undefined;
		const read = async (digest: Digest) => {
			const out: Record<string, string> = {};
			for (const entry of (await trees!.get(digest))!.entries) {
				const bytes = await readBytes(blobs!, entry.digest!);
				out[entry.path] = new TextDecoder().decode(bytes!);
			}
			return out;
		};
		const host = hostWith({
			runner: {
				capabilities: [{ language: 'php', operations: [PROVISION_OPERATION] }],
				async run(_job, handle) {
					ran = await read(handle.digest);
					throw new Error('stop after the tree is read');
				}
			}
		});
		blobs = host.blobs;
		trees = host.trees;
		const renderer = 'core/lib/Drupal/Core/Render/Renderer.php';
		const files = [];
		for (const [path, text] of [
			['autoload.php', '<?php'],
			['composer.json', '{"require":{}}'],
			['core/includes/install.core.inc', '<?php'],
			[renderer, '<?php new \\Fiber($run);'],
			['modules/contrib/x/x.module', '<?php \\Fiber::suspend();']
		] as const) {
			const bytes = new TextEncoder().encode(text);
			const digest = await putBytes(host.blobs, bytes);
			files.push({ path, mode: '100644' as const, size: bytes.byteLength, digest });
		}
		const source = await host.trees.put(files);
		const request: Request = {
			kind: 'provision',
			source: { kind: 'tree', digest: source.digest },
			cms: { name: 'drupal', version: '11.0.0' },
			target,
			input: { site: { name: 'Test site' } }
		};
		const receipt = await run(await plan(request, { host, policy }), host);
		expect(ran[renderer]).toBe('<?php new \\PhpWasmSyncFiber($run);');
		expect(ran['modules/contrib/x/x.module']).toBe('<?php \\PhpWasmSyncFiber::suspend();');
		expect((await read(receipt.tree!))[renderer]).toBe('<?php new \\Fiber($run);');
	});

	it('refuses a WordPress project that also names packages in input', async () => {
		const request = {
			...provision('wordpress', '7.1', { name: 'S', origin: 'https://s.example.test' }),
			input: {
				site: { name: 'S', origin: 'https://s.example.test' },
				packages: [{ from: 'wporg', type: 'plugin', slug: 'x', version: '1.0.0' }]
			},
			source: { kind: 'tree', digest: 'sha1:00' as Digest }
		} as Request;
		const host = hostWith({ wordpressDriver: { 'wp-content/db.php': '<?php // bridge' } });
		await expect(plan(request, { host, policy })).rejects.toThrow(/composer\.json/);
	});
});

describe('engine: a profile lays out its recipes and starter theme', () => {
	it('maps the profile copies to the paths the install reads', () => {
		expect(layoutPath('profile/recipes/droopler/recipe.yml')).toBe(
			'recipes/droopler/recipe.yml'
		);
		expect(layoutPath('profile/starter-theme/theme.info.yml')).toBe(
			'themes/custom/theme.info.yml'
		);
		expect(layoutPath('profile/droopler.profile')).toBeUndefined();
		expect(layoutPath('recipes/droopler/recipe.yml')).toBeUndefined();
	});

	it('lists a recipe under its recipes key, or adds the key', () => {
		expect(addRecipes('name: droopler\n', ['page_content_type'])).toBe(
			'recipes:\n  - page_content_type\nname: droopler\n'
		);
		expect(addRecipes('recipes:\n  - a\nname: x\n', ['b'])).toBe(
			'recipes:\n  - b\n  - a\nname: x\n'
		);
	});
});

describe('unappliedPatches', () => {
	const patch = (status: PatchOutcome['status'], reason?: string): PatchOutcome => ({
		package: 'drupal/gin',
		description: 'fix gin',
		url: 'https://patches.test/gin.patch',
		status,
		...(reason ? { reason } : {})
	});

	it('lists every patch that did not apply, with its status and reason, and no applied one', () => {
		expect(
			unappliedPatches([
				patch('applied'),
				patch('failed', 'does not match'),
				patch('skipped', 'package is not in the lock')
			])
		).toEqual([
			'patch fix gin for drupal/gin failed: does not match',
			'patch fix gin for drupal/gin skipped: package is not in the lock'
		]);
	});

	it('names a root patches-file, scoped or top level, that this path does not read', () => {
		expect(unreadPatchFiles({ extra: { 'patches-file': 'p.json' } })).toEqual([
			'patches-file p.json was not read, so its patches did not apply'
		]);
		expect(
			unreadPatchFiles({ extra: { 'composer-patches': { 'patches-file': 'q.json' } } })
		).toEqual(['patches-file q.json was not read, so its patches did not apply']);
		expect(unreadPatchFiles({ extra: { patches: {} } })).toEqual([]);
	});
});
