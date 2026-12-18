import { describe, expect, it, vi } from 'vitest';
import type { CommitChanges } from '../../../src/git/providers/generic';
import { providerFor } from '../../../src/git/providers/select';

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
