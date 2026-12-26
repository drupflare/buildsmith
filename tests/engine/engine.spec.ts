import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PROVISION_OPERATION } from '../../src/cms/drupal/install';
import { contentHash } from '../../src/composer/content-hash';
import { defaultBudget } from '../../src/core/budget';
import type { Digest } from '../../src/core/hash';
import type {
	BuildEvent,
	Checkpoint,
	CheckpointStore,
	Plan,
	Policy,
	Request,
	Target,
	TreeEntry
} from '../../src/core/types';
import { plan, run, type EngineHost } from '../../src/engine';
import { addRecipes, layoutPath } from '../../src/engine/cms/drupal';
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
				if (event.message === 'start archive-fetch') order.push('sent');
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
		expect(events.at(-1)?.message).toBe('done composer-install');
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

describe('engine: each CMS plans its own steps', () => {
	const provision = (name: 'wordpress' | 'joomla', version: string, site: object): Request => ({
		kind: 'provision',
		cms: { name, version },
		target,
		input: { site }
	});

	it('plans a WordPress install with no Drupal or composer step', async () => {
		const request = provision('wordpress', '7.1', {
			name: 'Site',
			origin: 'https://site.example.test'
		});
		const built = await plan(request, { host: hostWith(), policy });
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

	it('refuses a source on a CMS that takes its repositories as packages', async () => {
		const request = {
			...provision('wordpress', '7.1', { name: 'S', origin: 'https://s.example.test' }),
			source: { kind: 'tree', digest: 'sha1:00' as Digest }
		} as Request;
		await expect(plan(request, { host: hostWith(), policy })).rejects.toThrow(
			/takes no source/
		);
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
