import type { ArtifactsBinding } from '../providers';
import { createArtifactsProvider } from './artifacts';
import { createGenericProvider, type CommitChanges } from './generic';
import { createGitHubProvider } from './github';
import { createGitLabProvider } from './gitlab';
import type { CommitProvider } from './types';

/** How {@link providerFor} chooses a provider and what it needs to build one. */
export interface ProviderSelection {
	/** An explicit provider. It overrides detection by host. */
	provider?: CommitProvider['kind'];
	/** Origins of self-hosted GitLab instances, such as `https://git.example.org`. */
	gitlabOrigins?: readonly string[];
	/** Hosts that serve Artifacts Git remotes. */
	artifactsHosts?: readonly string[];
	/** Namespace binding, or the account and namespace for REST. The repository name comes from the URL. */
	artifacts?: { binding?: ArtifactsBinding; accountId?: string; namespace?: string };
	/** Commit function for a generic remote. Required when the remote is not recognized. */
	commitChanges?: CommitChanges;
	/** Per-commit ceilings for GitHub and GitLab. */
	limits?: { maxChanges?: number; maxBytes?: number };
}

/**
 * Chooses the commit provider for a remote URL. An explicit `provider` wins. Otherwise
 * `github.com` selects GitHub, `gitlab.com` and the configured GitLab origins select GitLab, the
 * configured Artifacts hosts select Artifacts, and any other https remote is generic.
 *
 * @param remoteUrl - The repository's Git remote URL.
 * @param options - Explicit choice, host lists and per-provider settings.
 * @returns A commit provider for the remote.
 * @throws {TypeError} If the URL is invalid, a generic remote has no `commitChanges`, or the path
 * does not fit the chosen forge.
 * @since 1.0.0
 */
export function providerFor(remoteUrl: string, options: ProviderSelection = {}): CommitProvider {
	let url: URL;
	try {
		url = new URL(remoteUrl);
	} catch {
		throw new TypeError('Invalid Git remote URL');
	}
	const path = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
	const kind = options.provider ?? detect(url, options);
	switch (kind) {
		case 'github':
			return createGitHubProvider({ repo: path, ...options.limits });
		case 'gitlab':
			return createGitLabProvider({ repo: path, origin: url.origin, ...options.limits });
		case 'artifacts':
			return createArtifactsProvider({
				repo: path.split('/').at(-1) ?? '',
				...options.artifacts
			});
		case 'generic':
			if (!options.commitChanges)
				throw new TypeError('A generic remote needs a commitChanges function');
			return createGenericProvider({
				remote: remoteUrl,
				commitChanges: options.commitChanges
			});
	}
}

function detect(url: URL, options: ProviderSelection): CommitProvider['kind'] {
	if (url.hostname === 'github.com') return 'github';
	if (
		url.hostname === 'gitlab.com' ||
		(options.gitlabOrigins ?? []).some((origin) => new URL(origin).origin === url.origin)
	)
		return 'gitlab';
	if ((options.artifactsHosts ?? []).includes(url.hostname)) return 'artifacts';
	return 'generic';
}
