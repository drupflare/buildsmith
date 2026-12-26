import { describe, expect, it } from 'vitest';
import { planBuild, type BuildRequest } from '../../../src/cms/drupal/steps';
import { isBuildsmithError } from '../../../src/core/errors';

const SHA = '50686db3e03c3749588dc9aa7a65cf8cea8b0879';
const PLUGINS = { 'composer/installers': true };

// the same three entries the Dashboard's resolveSteps tests build, as build requests
const thunder: BuildRequest = {
	id: 'thunder',
	source: { kind: 'commit', repo: 'https://github.com/thunder/thunder-distribution', sha: SHA },
	profile: 'thunder',
	mode: 'template',
	template: 'thunder/thunder-project',
	package: 'thunder/thunder-distribution',
	allowPlugins: PLUGINS,
	patchTolerant: true
};
const govcms: BuildRequest = {
	id: 'govcms',
	source: {
		kind: 'commit',
		repo: 'https://github.com/govCMS/GovCMS',
		sha: 'b68803ff8d0f71d62a58a747b3dfac3a992f3991'
	},
	profile: 'govcms',
	mode: 'custom',
	template: 'drupal/recommended-project:11.4.10',
	package: 'govcms/govcms',
	extra: ['drush/drush'],
	allowPlugins: PLUGINS,
	auditOff: true,
	enablePatching: true
};
const farmos: BuildRequest = {
	id: 'farmos',
	source: {
		kind: 'commit',
		repo: 'https://github.com/farmOS/farmOS',
		sha: '414a671338bebc22eea7dd942108092cfebb8c4a'
	},
	profile: 'farm',
	mode: 'template',
	template: 'farmos/project:4.x-dev',
	package: 'farmos/farmos',
	allowPlugins: PLUGINS,
	auditOff: true
};

const idsOf = (request: BuildRequest) => planBuild(request).map((step) => step.id);

const TAIL = [
	'require',
	'solve',
	'install',
	'scaffold',
	'autoload',
	'webroot',
	'site-install',
	'cache-rebuild',
	'export:database',
	'export:files',
	'audit',
	'php-version',
	'export:bundle'
];

describe('planBuild', () => {
	it('plans the template mode the way the Dashboard runs it', () => {
		expect(idsOf(thunder)).toEqual([
			'fetch',
			'create-project',
			'profile-repository',
			'config:allow-plugins.composer/installers',
			'config:composer-exit-on-patch-failure',
			...TAIL
		]);
	});

	it('plans the custom mode with the asset repository, the patch switch and the audit switch', () => {
		expect(idsOf(govcms)).toEqual([
			'fetch',
			'create-project',
			'profile-repositories',
			'config:minimum-stability',
			'config:prefer-stable',
			'config:repositories.assets',
			'config:allow-plugins.composer/installers',
			'config:audit.block-insecure',
			'config:enable-patching',
			...TAIL
		]);
	});

	it('switches the audit block off and leaves patch failures fatal for farmOS', () => {
		const steps = planBuild(farmos);
		expect(idsOf(farmos)).toEqual([
			'fetch',
			'create-project',
			'profile-repository',
			'config:allow-plugins.composer/installers',
			'config:audit.block-insecure',
			...TAIL
		]);
		expect(steps.find((s) => s.id === 'config:audit.block-insecure')).toMatchObject({
			input: { key: 'audit.block-insecure', value: false }
		});
	});

	it('fetches the pinned commit with a structured source and no shell text', () => {
		expect(planBuild(thunder)[0]).toEqual({
			id: 'fetch',
			kind: 'fetch',
			input: { source: thunder.source }
		});
	});

	it('plans an https tarball as the source', () => {
		const steps = planBuild({
			...thunder,
			source: { kind: 'tarball', url: 'https://example.test/thunder.tar.gz' }
		});
		expect(steps[0]).toEqual({
			id: 'fetch',
			kind: 'fetch',
			input: { source: { kind: 'tarball', url: 'https://example.test/thunder.tar.gz' } }
		});
	});

	it('allows only the plugins the caller lists, never a broad allow', () => {
		const steps = planBuild({
			...thunder,
			allowPlugins: { 'drupal/core-vendor-hardening': false }
		});
		const plugin = steps.filter(
			(s) => s.kind === 'config' && s.input.key.startsWith('allow-plugins')
		);
		expect(plugin).toEqual([
			{
				id: 'config:allow-plugins.drupal/core-vendor-hardening',
				kind: 'config',
				input: { key: 'allow-plugins.drupal/core-vendor-hardening', value: false }
			}
		]);
		expect(steps.some((s) => s.kind === 'config' && s.input.key === 'allow-plugins')).toBe(
			false
		);
	});

	it('ignores enablePatching in template mode, as the Dashboard does', () => {
		expect(idsOf({ ...thunder, enablePatching: true })).not.toContain('config:enable-patching');
	});

	it('requires the root package at dev with the extra packages, without installing', () => {
		expect(planBuild(govcms).find((s) => s.kind === 'require')).toEqual({
			id: 'require',
			kind: 'require',
			input: { packages: ['govcms/govcms:@dev', 'drush/drush'], update: 'with-dependencies' }
		});
	});

	it('refuses a source off GitHub, a short commit and a plain http tarball', () => {
		const refusals: BuildRequest[] = [
			{ ...thunder, source: { kind: 'commit', repo: 'https://evil.test/a/b', sha: SHA } },
			{
				...thunder,
				source: {
					kind: 'commit',
					repo: thunder.source.kind === 'commit' ? thunder.source.repo : '',
					sha: 'abc123'
				}
			},
			{ ...thunder, source: { kind: 'tarball', url: 'http://example.test/a.tar' } }
		];
		for (const request of refusals) {
			expect(() => planBuild(request)).toThrow();
		}
	});

	it('refuses a field that would reach a command unchecked, with PolicyDenied', () => {
		try {
			planBuild({ ...thunder, template: '--stability=x/y' });
			expect.unreachable();
		} catch (error) {
			expect(isBuildsmithError(error, 'PolicyDenied')).toBe(true);
		}
	});

	it('refuses a plugin name that is not a package name', () => {
		expect(() => planBuild({ ...thunder, allowPlugins: { 'a b': true } })).toThrow(
			expect.objectContaining({ code: 'PolicyDenied' })
		);
	});

	it('refuses a mode other than template or custom', () => {
		expect(() => planBuild({ ...thunder, mode: 'both' as 'template' })).toThrow(
			expect.objectContaining({ code: 'PolicyDenied' })
		);
	});
});
