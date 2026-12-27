import { describe, expect, it } from 'vitest';
import { buildHosts } from '../../src/project';

const names = (input: Parameters<typeof buildHosts>[0]) =>
	buildHosts(input).map((h) => `${h.host}:${h.port} ${h.from.join('+')}`);

describe('buildHosts', () => {
	it('lists what a locked composer build fetches: dists, sources, vcs repositories, patches', () => {
		const composerJson = {
			repositories: [
				{ type: 'vcs', url: 'git@git.corp.example:team/module.git' },
				{ type: 'path', url: '../local' },
				{
					type: 'package',
					package: { dist: { url: 'http://files.corp.example:8080/a.zip' } }
				}
			],
			extra: {
				patches: {
					'drupal/core': {
						fix: 'https://www.drupal.org/files/a.patch',
						local: 'patches/b.patch'
					},
					'drupal/token': [{ url: 'https://git.corp.example/p.diff' }]
				}
			}
		};
		const composerLock = JSON.stringify({
			packages: [{ dist: { url: 'https://ftp.drupal.org/files/token.zip' } }],
			'packages-dev': [{ source: { url: 'ssh://git@git.corp.example:2222/dev.git' } }]
		});
		expect(names({ composerJson, composerLock })).toEqual([
			'files.corp.example:8080 composer',
			'ftp.drupal.org:443 composer',
			'git.corp.example:22 composer',
			'git.corp.example:443 patch',
			'git.corp.example:2222 composer',
			'www.drupal.org:443 patch'
		]);
	});

	it('adds packagist when nothing is locked, unless composer.json turns it off', () => {
		expect(names({ composerJson: { require: {} } })).toEqual([
			'repo.packagist.org:443 composer'
		]);
		expect(
			names({
				composerJson: {
					repositories: {
						'packagist.org': false,
						corp: { type: 'composer', url: 'https://satis.corp.example' }
					}
				}
			})
		).toEqual(['satis.corp.example:443 composer']);
	});

	it('lists npm lock tarballs and the git remotes of the project', () => {
		const npmLock = {
			packages: {
				'': {},
				'node_modules/a': { resolved: 'https://npm.corp.example/a/-/a-1.0.0.tgz' },
				'node_modules/b': { resolved: 'https://npm.corp.example/b/-/b-1.0.0.tgz' }
			}
		};
		expect(names({ npmLock, gitRemotes: ['https://github.com/acme/site.git'] })).toEqual([
			'github.com:443 git',
			'npm.corp.example:443 npm'
		]);
	});

	it('returns nothing for an empty input', () => {
		expect(buildHosts({})).toEqual([]);
	});
});
