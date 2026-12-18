import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isBuildsmithError } from '../../src/core/errors';
import { makePlan } from '../../src/make/plan';
import { resolveMake, type ResolveOptions, type ResolvedMake } from '../../src/make/resolve';

const PANOPOLY = '/Users/gamer/gmitch215/drupflare/corpus-native/panopoly/site/profiles/panopoly';
const CK =
	'/Users/gamer/gmitch215/drupflare/corpus-native/commerce_kickstart/site/profiles/commerce_kickstart';

function filesOf(files: Record<string, string>): ResolveOptions {
	return {
		read: async (path: string) => {
			const text = files[path];
			if (text === undefined) throw new Error(`no fixture for ${path}`);
			return text;
		}
	};
}

function diskAt(root: string): ResolveOptions {
	return { read: async (path: string) => readFileSync(join(root, path), 'utf8') };
}

async function resolveText(text: string): Promise<ResolvedMake> {
	return resolveMake('entry.make', filesOf({ 'entry.make': text }));
}

async function codeOf(run: () => unknown): Promise<string | undefined> {
	try {
		await run();
	} catch (error) {
		return isBuildsmithError(error) ? error.code : 'not-a-BuildsmithError';
	}
	return undefined;
}

async function messageOf(run: () => Promise<unknown>): Promise<string> {
	return run().then(
		() => '',
		(error: Error) => error.message
	);
}

describe('makePlan: release names and destinations', () => {
	it('names drupal.org releases and places each kind under its directory', async () => {
		const resolved = await resolveText(
			[
				'core = 7.x',
				'projects[drupal][type] = core',
				'projects[drupal][version] = 7.82',
				'projects[views][version] = 3.0-alpha2',
				'projects[views][subdir] = contrib',
				'projects[ctools][version] = 1.x',
				'projects[bartik][type] = theme',
				'projects[bartik][version] = 1.0',
				'libraries[backbone][download][type] = get',
				'libraries[backbone][download][url] = https://e.test/backbone.zip',
				''
			].join('\n')
		);
		const plan = makePlan(resolved, { tarballUrl: () => undefined });
		expect(plan.core).toMatchObject({ kind: 'core', release: 'drupal-7.82', destination: '.' });
		const byName = new Map(plan.projects.map((p) => [p.name, p]));
		expect(byName.get('views')).toMatchObject({
			release: 'views-7.x-3.0-alpha2',
			destination: 'modules/contrib/views'
		});
		expect(byName.get('ctools')?.release).toBe('ctools-7.x-1.x-dev');
		expect(byName.get('bartik')).toMatchObject({ kind: 'theme', destination: 'themes/bartik' });
		expect(plan.libraries[0]).toMatchObject({
			kind: 'library',
			download: 'file',
			destination: 'libraries/backbone',
			pin: { kind: 'archive', value: 'https://e.test/backbone.zip' }
		});
	});

	it('refuses a drupal.org release in a make file with no core branch', async () => {
		const resolved = await resolveText('projects[views][version] = 3.0\n');
		expect(await codeOf(() => makePlan(resolved))).toBe('Unsatisfiable');
	});

	it('maps drupal.org releases to the ftp host by default', async () => {
		const resolved = await resolveText('core = 7.x\nprojects[views][version] = 3.0\n');
		const plan = makePlan(resolved);
		expect(plan.unresolved).toEqual([]);
		expect(plan.projects[0]?.url).toBe(
			'https://ftp.drupal.org/files/projects/views-7.x-3.0.tar.gz'
		);
	});

	it('lets a tarball override leave an entry unresolved, or point it elsewhere', async () => {
		const resolved = await resolveText('core = 7.x\nprojects[views][version] = 3.0\n');
		expect(makePlan(resolved, { tarballUrl: () => undefined }).unresolved).toEqual(['views']);
		const mirrored = makePlan(resolved, {
			tarballUrl: ({ release }) => `https://mirror.test/${release}.tar.gz`
		});
		expect(mirrored.unresolved).toEqual([]);
		expect(mirrored.projects[0]?.url).toBe('https://mirror.test/views-7.x-3.0.tar.gz');
	});

	it('skips an entry whose version is not a release, with a warning naming its line', async () => {
		const resolved = await resolveText(
			'core = 7.x\nprojects[views][version] = not a version\n'
		);
		const plan = makePlan(resolved);
		expect(plan.projects).toEqual([]);
		expect(plan.warnings).toEqual([
			{
				file: 'entry.make',
				line: 2,
				text: 'views',
				action: 'skipped',
				reason: 'version not a version is not a release'
			}
		]);
	});

	it('still refuses a drupal.org release with no core branch', async () => {
		const resolved = await resolveText('projects[views][version] = 3.0\n');
		expect(await codeOf(() => makePlan(resolved))).toBe('Unsatisfiable');
	});
});

describe('makePlan: pins', () => {
	it('pins a git entry by revision and reads no unpinned entry', async () => {
		const resolved = await resolveText(
			[
				'projects[navbar][download][type] = git',
				'projects[navbar][download][url] = https://git.drupalcode.org/project/navbar.git',
				'projects[navbar][download][revision] = 455f81d',
				'projects[navbar][download][branch] = 7.x-1.x',
				''
			].join('\n')
		);
		const plan = makePlan(resolved);
		expect(plan.unpinned).toEqual([]);
		expect(plan.projects[0]?.pin).toEqual({ kind: 'revision', value: '455f81d' });
	});

	it('keeps a branch-only git entry as unpinned, with a kept warning', async () => {
		const resolved = await resolveText(
			'projects[navbar][download][type] = git\nprojects[navbar][download][branch] = 7.x-1.x\n'
		);
		const plan = makePlan(resolved);
		expect(plan.unpinned).toEqual(['navbar']);
		expect(plan.projects[0]?.pin).toEqual({ kind: 'branch', value: '7.x-1.x' });
		expect(plan.warnings).toMatchObject([
			{ file: 'entry.make', text: 'navbar', action: 'kept' }
		]);
	});

	it('skips an entry whose download type the reader does not place, with a warning', async () => {
		const resolved = await resolveText(
			'core = 7.x\nprojects[x][download][type] = svn\nprojects[x][download][url] = https://e.test/x\n'
		);
		const plan = makePlan(resolved);
		expect(plan.projects).toEqual([]);
		expect(plan.warnings).toEqual([
			{
				file: 'entry.make',
				line: 2,
				text: 'x',
				action: 'skipped',
				reason: 'download type svn is not read; use git, file or get'
			}
		]);
	});

	it('skips an entry whose project type is not one the plan places, and keeps the others', async () => {
		const resolved = await resolveText(
			'core = 7.x\nprojects[x][type] = bogus\nprojects[x][version] = 1.0\nprojects[views][version] = 3.0\n'
		);
		const plan = makePlan(resolved);
		expect(plan.projects.map((entry) => entry.name)).toEqual(['views']);
		expect(plan.warnings).toMatchObject([
			{
				action: 'skipped',
				text: 'x',
				reason: 'type bogus is not read; use module, theme, profile, theme_engine or core'
			}
		]);
	});
});

describe('makePlan: patches and safety', () => {
	it('carries project patches as depth-1 specs keyed by project name', async () => {
		const resolved = await resolveText(
			'core = 7.x\nprojects[admin][version] = 2.0\nprojects[admin][patch][1334804] = http://e.test/a.patch\n'
		);
		const plan = makePlan(resolved);
		expect(plan.patches.get('admin')).toEqual([
			{ description: 'patch 1334804', url: 'http://e.test/a.patch', depth: 1, source: 'make' }
		]);
	});

	it('refuses a final destination that escapes the tree, even when resolve was skipped', async () => {
		const resolved: ResolvedMake = {
			files: ['entry.make'],
			warnings: [],
			core: '7.x',
			projects: new Map([
				[
					'x',
					{
						name: 'x',
						file: 'entry.make',
						version: '1.0',
						subdir: '..',
						patches: [],
						unhandled: []
					}
				]
			]),
			libraries: new Map()
		};
		expect(await codeOf(() => makePlan(resolved))).toBe('PolicyDenied');
	});
});

describe('makePlan: real make files', () => {
	it.skipIf(!existsSync(join(PANOPOLY, 'drupal-org-core.make')))(
		'plans the Panopoly core, its ftp tarball, and its keyed core patch',
		async () => {
			const resolved = await resolveMake('drupal-org-core.make', diskAt(PANOPOLY));
			const plan = makePlan(resolved);
			expect(plan.core).toMatchObject({
				release: 'drupal-7.82',
				destination: '.',
				url: 'https://ftp.drupal.org/files/projects/drupal-7.82.tar.gz'
			});
			expect(plan.patches.get('drupal')).toEqual([
				{
					description: 'patch 1973278',
					url: 'http://www.drupal.org/files/issues/image-accommodate_missing_definition-1973278-16.patch',
					depth: 1,
					source: 'make'
				}
			]);
		}
	);

	it.skipIf(!existsSync(join(PANOPOLY, 'drupal-org.make')))(
		'parses and resolves the Panopoly drupal-org.make with its real counts',
		async () => {
			const resolved = await resolveMake('drupal-org.make', diskAt(PANOPOLY));
			expect(resolved.projects.size).toBe(62);
			expect(resolved.libraries.size).toBe(7);
			const count = (entries: Iterable<{ patches: unknown[] }>) =>
				[...entries].reduce((n, entry) => n + entry.patches.length, 0);
			expect(count(resolved.projects.values())).toBe(36);
			expect(count(resolved.libraries.values())).toBe(3);
		}
	);

	it.skipIf(!existsSync(join(CK, 'drupal-org.make')))(
		'counts the Commerce Kickstart drupal-org.make once line 81 is repaired in memory',
		async () => {
			const text = readFileSync(join(CK, 'drupal-org.make'), 'utf8');
			const repaired = text.replace(
				'projects[service_links]download][branch]',
				'projects[service_links][download][branch]'
			);
			const resolved = await resolveMake(
				'drupal-org.make',
				filesOf({ 'drupal-org.make': repaired })
			);
			expect(resolved.projects.size).toBe(94);
			expect(resolved.libraries.size).toBe(7);
			const plan = makePlan(resolved, { tarballUrl: () => undefined });
			expect(plan.projects.length).toBe(94);
			expect(plan.unpinned).toEqual([]);
		}
	);

	it.skipIf(!existsSync(join(CK, 'drupal-org.make')))(
		'repairs the Commerce Kickstart drupal-org.make at line 81 with one exact warning',
		async () => {
			const resolved = await resolveMake('drupal-org.make', diskAt(CK));
			expect(resolved.projects.size).toBe(94);
			expect(resolved.libraries.size).toBe(7);
			expect(resolved.warnings).toHaveLength(1);
			expect(resolved.warnings[0]).toMatchObject({
				file: 'drupal-org.make',
				line: 81,
				action: 'repaired',
				text: 'projects[service_links]download][branch] = 7.x-2.x'
			});
		}
	);
});

describe('makePlan: warnings', () => {
	it('carries resolve warnings through in file order, with plan warnings after them', async () => {
		const resolved = await resolveMake(
			'entry.make',
			filesOf({
				'entry.make':
					'includes[] = base.make\ncore = 7.x\nprojects[navbar][download][type] = git\nprojects[navbar][download][branch] = 7.x-1.x\n',
				'base.make': 'projects[a]version] = 1.0\n'
			})
		);
		const plan = makePlan(resolved, { tarballUrl: () => undefined });
		expect(plan.warnings.map((warning) => warning.file)).toEqual(['base.make', 'entry.make']);
	});
});
