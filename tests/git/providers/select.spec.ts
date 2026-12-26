import { describe, expect, it, vi } from 'vitest';
import type { CommitChanges } from '../../../src/git/providers/generic';
import { forgeFor, providerFor } from '../../../src/git/providers/select';

const commitChanges = vi.fn() as unknown as CommitChanges;
const artifacts = { accountId: 'a'.repeat(32), namespace: 'ns' };

describe('providerFor', () => {
	it('picks GitHub for github.com and GitLab for gitlab.com', () => {
		expect(providerFor('https://github.com/acme/site.git').kind).toBe('github');
		expect(providerFor('https://gitlab.com/group/sub/project.git').kind).toBe('gitlab');
	});

	it('picks GitLab for a configured self-hosted origin and Artifacts for a configured host', () => {
		const options = {
			gitlabOrigins: ['https://git.example.test/'],
			artifactsHosts: ['artifacts.example.test'],
			artifacts
		};
		expect(providerFor('https://git.example.test/team/app.git', options).kind).toBe('gitlab');
		expect(providerFor('https://artifacts.example.test/git/ns/app.git', options).kind).toBe(
			'artifacts'
		);
	});

	it('falls back to a generic provider for any other https remote', () => {
		const provider = providerFor('https://git.example.test/a/b.git', { commitChanges });
		expect(provider.kind).toBe('generic');
	});

	it('lets an explicit provider override host detection', () => {
		expect(
			providerFor('https://github.com/acme/site.git', { provider: 'generic', commitChanges })
				.kind
		).toBe('generic');
	});

	it('refuses a generic remote without a commit function and an invalid URL', () => {
		expect(() => providerFor('https://git.example.test/a/b.git')).toThrow(TypeError);
		expect(() => providerFor('not a url')).toThrow(TypeError);
	});

	it('refuses a GitHub remote whose path is not owner and name', () => {
		expect(() => providerFor('https://github.com/acme/site/extra.git')).toThrow(TypeError);
	});
});

describe('forgeFor', () => {
	it('picks the public forge for each known host and strips .git', () => {
		expect(forgeFor('https://github.com/acme/site.git')).toEqual({
			kind: 'github',
			repo: 'acme/site'
		});
		expect(forgeFor('https://bitbucket.org/w/s')).toEqual({ kind: 'bitbucket', repo: 'w/s' });
		expect(forgeFor('https://gitlab.com/g/sub/p.git')).toEqual({
			kind: 'gitlab',
			repo: 'g/sub/p'
		});
	});

	it('takes a self-hosted GitLab and a Gitea by their configured origins', () => {
		expect(
			forgeFor('https://git.example.org/g/p.git', {
				gitlabOrigins: ['https://git.example.org']
			})
		).toEqual({ kind: 'gitlab', repo: 'g/p', host: 'https://git.example.org' });
		expect(
			forgeFor('https://f.example.org/o/r', { giteaOrigins: ['https://f.example.org'] })
		).toEqual({ kind: 'gitea', repo: 'o/r', host: 'https://f.example.org' });
	});

	it('returns undefined for a host with no forge API, which is a plain Git server', () => {
		expect(forgeFor('https://git.example.org/o/r.git')).toBeUndefined();
	});

	it('lets an explicit provider override detection and carries the GitHub Enterprise API path', () => {
		expect(forgeFor('https://ghe.example.org/acme/site.git', { provider: 'github' })).toEqual({
			kind: 'github',
			repo: 'acme/site',
			host: 'https://ghe.example.org/api/v3'
		});
	});

	it('refuses a remote URL that does not parse', () => {
		expect(() => forgeFor('not a url')).toThrow(TypeError);
	});
});
