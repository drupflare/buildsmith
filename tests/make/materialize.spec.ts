import { tarStream, type TarWriteEntry } from '@drupflare/untarl';
import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { gzip } from '../../src/archive/gzip';
import { defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import type { TreeManifest } from '../../src/core/types';
import { materialize, type MaterializeOptions } from '../../src/make/materialize';
import { makePlan } from '../../src/make/plan';
import { resolveMake } from '../../src/make/resolve';
import { createMemoryBlobStore, readBytes } from '../../src/storage/cas';
import { hasGit, serve, smartAdvertisement } from '../utils/git';
import { makeTreeRepo } from '../utils/tree-repo';

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Serves bytes by URL and answers 404 for anything else. */
function fakeNet(served: Record<string, Uint8Array | string>) {
	const hits: string[] = [];
	const fetch = async (input: string | URL | Request) => {
		const url = String(input);
		hits.push(url);
		const item = served[url];
		if (item === undefined) return new Response('missing', { status: 404 });
		return new Response(typeof item === 'string' ? enc(item) : (item as BodyInit), {
			status: 200
		});
	};
	return { fetch: fetch as unknown as typeof fetch, hits };
}

async function targz(files: Record<string, string>): Promise<Uint8Array> {
	const entries: TarWriteEntry[] = Object.entries(files).map(([path, text]) => {
		const body = enc(text);
		return { path, mode: 0o644, size: body.byteLength, body };
	});
	return new Uint8Array(await new Response(gzip(tarStream(entries))).arrayBuffer());
}

const zipOf = (files: Record<string, string>) =>
	zipSync(Object.fromEntries(Object.entries(files).map(([p, t]) => [p, enc(t)])));

async function planOf(make: string) {
	const resolved = await resolveMake('entry.make', { read: async () => make });
	return makePlan(resolved);
}

const CORE_URL = 'https://ftp.drupal.org/files/projects/drupal-7.82.tar.gz';
const VIEWS_URL = 'https://ftp.drupal.org/files/projects/views-7.x-3.0.tar.gz';
const COLORBOX_URL = 'https://example.org/colorbox.zip';

const MAKE = `
core = 7.x
api = 2
projects[drupal][type] = core
projects[drupal][version] = 7.82
projects[views][version] = 3.0
projects[views][subdir] = contrib
libraries[colorbox][download][type] = file
libraries[colorbox][download][url] = ${COLORBOX_URL}
`;

async function served() {
	return {
		[CORE_URL]: await targz({
			'drupal-7.82/index.php': '<?php // core',
			'drupal-7.82/modules/system/system.module': '<?php // system'
		}),
		[VIEWS_URL]: await targz({
			'views-7.x-3.0/views.module': '<?php\n// old\n',
			'views-7.x-3.0/includes/view.inc': 'view'
		}),
		[COLORBOX_URL]: zipOf({ 'colorbox/js/colorbox.js': 'box', 'colorbox/README.txt': 'readme' })
	};
}

function hostFor(net: ReturnType<typeof fakeNet>) {
	return {
		fetch: net.fetch,
		blobs: createMemoryBlobStore(),
		credentials: { lease: async () => null }
	};
}

async function run(make: string, extra: Partial<MaterializeOptions> = {}, files = served()) {
	const net = fakeNet(await files);
	const host = hostFor(net);
	const plan = await planOf(make);
	const result = await materialize({ plan, host, ...extra });
	return { result, host, net };
}

const pathsOf = (manifest: { entries: readonly { path: string }[] }) =>
	manifest.entries.map((e) => e.path);

async function textAt(host: ReturnType<typeof hostFor>, path: string, manifest: TreeManifest) {
	const entry = manifest.entries.find((e) => e.path === path);
	if (!entry?.digest) return undefined;
	const bytes = await readBytes(host.blobs, entry.digest);
	return bytes ? dec(bytes) : undefined;
}

describe('materialize', () => {
	it('places core at the root, projects at their destinations and libraries under libraries', async () => {
		const { result } = await run(MAKE);
		expect(result.warnings).toEqual([]);
		expect(result.patches).toEqual([]);
		expect(pathsOf(result.manifest)).toEqual([
			'index.php',
			'libraries/colorbox/README.txt',
			'libraries/colorbox/js/colorbox.js',
			'modules/contrib/views/includes/view.inc',
			'modules/contrib/views/views.module',
			'modules/system/system.module'
		]);
	});

	it('records provenance and the archive digest per entry', async () => {
		const { result } = await run(MAKE);
		const byName = new Map(result.entries.map((e) => [e.name, e]));
		expect(byName.get('drupal')).toMatchObject({
			kind: 'core',
			destination: '.',
			pin: 'drupal-7.82',
			provenance: 'trust-on-first-use',
			url: CORE_URL,
			files: 2
		});
		expect(byName.get('views')).toMatchObject({
			kind: 'module',
			destination: 'modules/contrib/views',
			pin: 'views-7.x-3.0',
			files: 2
		});
		expect(byName.get('views')?.archive).toMatch(/^sha256:/);
		expect(byName.get('colorbox')).toMatchObject({ kind: 'library', source: 'file' });
	});

	it('leaves a contrib entry out with a warning that names it, and keeps the build going', async () => {
		const make = `${MAKE}\nprojects[missing][version] = 1.0\n`;
		const { result } = await run(make);
		expect(result.warnings).toEqual([
			expect.objectContaining({
				name: 'missing',
				reason: expect.stringContaining('not on the server')
			})
		]);
		expect(result.entries.map((e) => e.name)).not.toContain('missing');
		expect(pathsOf(result.manifest)).toContain('index.php');
	});

	it('fails the build when core cannot be fetched', async () => {
		const files = served().then((all) => {
			const { [CORE_URL]: _core, ...rest } = all;
			return rest;
		});
		const net = fakeNet(await files);
		const plan = await planOf(MAKE);
		const error = await materialize({ plan, host: hostFor(net) }).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'NetworkFailure')).toBe(true);
	});

	it('applies a patch under the entry destination through the patch engine', async () => {
		const diff =
			'--- a/views.module\n+++ b/views.module\n@@ -1,2 +1,2 @@\n <?php\n-// old\n+// patched\n';
		const make = `${MAKE}\nprojects[views][patch][] = https://example.org/views-fix.patch\n`;
		const files = served().then((all) => ({
			...all,
			'https://example.org/views-fix.patch': diff
		}));
		const { result, host } = await run(make, {}, files);
		expect(result.patches).toEqual([
			expect.objectContaining({
				package: 'views',
				status: 'applied',
				sha256: expect.any(String)
			})
		]);
		expect(await textAt(host, 'modules/contrib/views/views.module', result.manifest)).toBe(
			'<?php\n// patched\n'
		);
	});

	it('stops on a patch that does not apply under the default policy', async () => {
		const make = `${MAKE}\nprojects[views][patch][] = https://example.org/bad.patch\n`;
		const bad = '--- a/views.module\n+++ b/views.module\n@@ -1,1 +1,1 @@\n-nope\n+yes\n';
		const files = served().then((all) => ({ ...all, 'https://example.org/bad.patch': bad }));
		const error = await run(make, {}, files).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'Conflict')).toBe(true);
	});

	it('records a failed patch and leaves the file alone when the policy tolerates it', async () => {
		const make = `${MAKE}\nprojects[views][patch][] = https://example.org/bad.patch\n`;
		const bad = '--- a/views.module\n+++ b/views.module\n@@ -1,1 +1,1 @@\n-nope\n+yes\n';
		const files = served().then((all) => ({ ...all, 'https://example.org/bad.patch': bad }));
		const { result, host } = await run(
			make,
			{ policy: { patches: { mode: 'apply', onFailure: 'tolerate' } } },
			files
		);
		expect(result.patches).toEqual([expect.objectContaining({ status: 'failed' })]);
		expect(await textAt(host, 'modules/contrib/views/views.module', result.manifest)).toBe(
			'<?php\n// old\n'
		);
	});

	it('skips patches when the policy turns them off', async () => {
		const make = `${MAKE}\nprojects[views][patch][] = https://example.org/views-fix.patch\n`;
		const { result, net } = await run(make, {
			policy: { patches: { mode: 'skip', onFailure: 'exit' } }
		});
		expect(result.patches).toEqual([expect.objectContaining({ status: 'skipped' })]);
		expect(net.hits).not.toContain('https://example.org/views-fix.patch');
	});

	it('refuses two entries that write the same path without overwrite', async () => {
		const make = `${MAKE}\nprojects[views2][download][type] = file\nprojects[views2][download][url] = ${VIEWS_URL}\nprojects[views2][subdir] = contrib\nprojects[views2][directory_name] = views\n`;
		const error = await run(make).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'Conflict')).toBe(true);
	});

	it('stops with BudgetExhausted when the file count passes the budget', async () => {
		const budget = { ...defaultBudget('economy'), maxFiles: 2 };
		const error = await run(MAKE, { budget }).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'BudgetExhausted')).toBe(true);
	});
});

describe.skipIf(!hasGit)('materialize from git', () => {
	it('places a git entry at its revision with pinned-commit provenance', async () => {
		const repo = makeTreeRepo();
		try {
			const remote = 'https://git.example.test/owner/repo.git';
			const net = fakeNet(await served());
			const gitFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
				const url = String(input);
				const version =
					new Headers(init.headers).get('git-protocol') === 'version=2' ? 2 : 0;
				if (url.endsWith('/info/refs?service=git-upload-pack'))
					return new Response(smartAdvertisement(repo.dir, version));
				if (url.endsWith('/git-upload-pack'))
					return new Response(serve(repo.dir, init.body as Uint8Array, version));
				return net.fetch(input);
			}) as typeof fetch;
			const make = `${MAKE}\nprojects[tree][download][type] = git\nprojects[tree][download][url] = ${remote}\nprojects[tree][download][revision] = ${repo.commit}\n`;
			const plan = await planOf(make);
			const host = {
				fetch: gitFetch,
				blobs: createMemoryBlobStore(),
				credentials: { lease: async () => null }
			};
			const result = await materialize({ plan, host });
			expect(result.warnings).toEqual([]);
			const tree = result.entries.find((e) => e.name === 'tree');
			expect(tree).toMatchObject({
				destination: 'modules/tree',
				provenance: 'pinned-commit',
				commit: repo.commit
			});
			expect(pathsOf(result.manifest)).toContain('modules/tree/src/a.php');
			expect(await textAt(host, 'modules/tree/src/a.php', result.manifest)).toBe(
				repo.files['src/a.php']
			);
		} finally {
			repo.cleanup();
		}
	});

	it('names the cause of a failed git request in the warning', async () => {
		const net = fakeNet(await served());
		const gitFetch = (async (input: string | URL | Request) => {
			if (String(input).includes('git.example.test'))
				throw new TypeError('redirect mode is error');
			return net.fetch(input);
		}) as typeof fetch;
		const make = `${MAKE}\nprojects[broken][download][type] = git\nprojects[broken][download][url] = https://git.example.test/o/broken.git\nprojects[broken][download][revision] = 3b0d40a\n`;
		const host = {
			fetch: gitFetch,
			blobs: createMemoryBlobStore(),
			credentials: { lease: async () => null }
		};
		const result = await materialize({ plan: await planOf(make), host });
		expect(result.warnings).toEqual([
			expect.objectContaining({
				name: 'broken',
				reason: 'Git request to git.example.test failed: redirect mode is error'
			})
		]);
	});

	it('reads a git.drupal.org remote from git.drupalcode.org, where it redirects', async () => {
		const plan = await planOf(
			`${MAKE}\nprojects[navbar][download][type] = git\nprojects[navbar][download][url] = https://git.drupal.org/project/navbar.git\nprojects[navbar][download][revision] = 455f81d\n`
		);
		expect(plan.projects.find((e) => e.name === 'navbar')?.url).toBe(
			'https://git.drupalcode.org/project/navbar.git'
		);
	});

	it('takes the drupal.org git remote for a git project that names none', async () => {
		const plan = await planOf(
			`${MAKE}\nprojects[navbar][download][type] = git\nprojects[navbar][download][revision] = 455f81d\n`
		);
		expect(plan.projects.find((e) => e.name === 'navbar')?.url).toBe(
			'https://git.drupalcode.org/project/navbar.git'
		);
	});

	it('treats a download block that gives only a full_version as a drupal.org release', async () => {
		const plan = await planOf(`${MAKE}\nprojects[entity][download][full_version] = 7.x-1.9\n`);
		expect(plan.projects.find((e) => e.name === 'entity')).toMatchObject({
			download: 'drupal-org',
			release: 'entity-7.x-1.9',
			url: 'https://ftp.drupal.org/files/projects/entity-7.x-1.9.tar.gz'
		});
	});

	it('places a file download that is not an archive under its own file name', async () => {
		const make = `${MAKE}\nlibraries[spyc][download][type] = file\nlibraries[spyc][download][url] = https://example.org/Spyc.php\n`;
		const files = served().then((all) => ({
			...all,
			'https://example.org/Spyc.php': '<?php // spyc'
		}));
		const { result, host } = await run(make, {}, files);
		expect(result.warnings).toEqual([]);
		expect(await textAt(host, 'libraries/spyc/Spyc.php', result.manifest)).toBe(
			'<?php // spyc'
		);
	});

	it('takes the newest stable release for a drupal.org project that names no version', async () => {
		const history = `<project><releases>
<release><version>7.x-1.3-dev</version><version_major>1</version_major><version_patch>3</version_patch><version_extra>dev</version_extra><status>published</status></release>
<release><version>7.x-1.2</version><version_major>1</version_major><version_patch>2</version_patch><status>published</status></release>
<release><version>7.x-1.1</version><version_major>1</version_major><version_patch>1</version_patch><status>published</status></release>
</releases></project>`;
		const make = `${MAKE}\nprojects[recommend][subdir] = contrib\n`;
		const files = served().then(async (all) => ({
			...all,
			'https://updates.drupal.org/release-history/recommend/7.x': history,
			'https://ftp.drupal.org/files/projects/recommend-7.x-1.2.tar.gz': await targz({
				'recommend-7.x-1.2/recommend.module': '<?php // recommend'
			})
		}));
		const { result, host } = await run(make, {}, files);
		expect(result.warnings).toEqual([]);
		expect(result.entries.find((e) => e.name === 'recommend')).toMatchObject({
			pin: 'recommend-7.x-1.2',
			chosenBy: 'recommended'
		});
		expect(
			await textAt(host, 'modules/contrib/recommend/recommend.module', result.manifest)
		).toBe('<?php // recommend');
	});

	it('applies a project patch and not a library patch of the same name', async () => {
		const make = `${MAKE}\nprojects[chosen][version] = 2.1\nprojects[chosen][patch][] = https://example.org/chosen.patch\nlibraries[chosen][download][type] = file\nlibraries[chosen][download][url] = https://example.org/chosen.zip\n`;
		const files = served().then(async (all) => ({
			...all,
			'https://ftp.drupal.org/files/projects/chosen-7.x-2.1.tar.gz': await targz({
				'chosen/chosen.js': 'old\n'
			}),
			'https://example.org/chosen.zip': zipOf({ 'chosen.jquery.js': 'jq' }),
			'https://example.org/chosen.patch':
				'--- a/chosen.js\n+++ b/chosen.js\n@@ -1 +1 @@\n-old\n+new\n'
		}));
		const { result, host } = await run(make, {}, files);
		expect(result.warnings).toEqual([]);
		expect(result.patches).toEqual([
			expect.objectContaining({ package: 'chosen', status: 'applied' })
		]);
		expect(await textAt(host, 'modules/chosen/chosen.js', result.manifest)).toBe('new\n');
	});
});
