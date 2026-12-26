import type { ArtifactsBinding } from '../providers';
import { createArtifactsProvider } from './artifacts';
import type { Forge, ForgeKind } from './forge';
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

/** How {@link forgeFor} chooses a forge API. Origins name self-hosted GitLab and Gitea instances. */
export interface ForgeSelection {
	/** An explicit forge. It overrides detection by host. */
	provider?: ForgeKind;
	/** Origins of self-hosted GitLab instances. */
	gitlabOrigins?: readonly string[];
	/** Origins of Gitea or Forgejo instances. */
	giteaOrigins?: readonly string[];
}

/**
 * Chooses the forge API for a remote URL. An explicit `provider` wins. Otherwise `github.com`,
 * `bitbucket.org`, `gitlab.com` and the configured origins select their forge. A remote on any other
 * host has no forge API and returns `undefined`.
 *
 * @param remoteUrl - The repository's Git remote URL.
 * @param options - Explicit choice and the self-hosted origins.
 * @returns The repository and API host, or undefined when the host has no forge API.
 * @throws {TypeError} If the URL does not parse.
 * @since 1.0.0
 */
export function forgeFor(remoteUrl: string, options: ForgeSelection = {}): Forge | undefined {
	let url: URL;
	try {
		url = new URL(remoteUrl);
	} catch {
		throw new TypeError('Invalid Git remote URL');
	}
	const repo = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
	const kind = options.provider ?? detectForge(url, options);
	if (kind === undefined) return undefined;
	let host: string | undefined;
	if (kind === 'gitea' || (kind === 'gitlab' && url.hostname !== 'gitlab.com')) host = url.origin;
	else if (kind === 'github' && url.hostname !== 'github.com') host = `${url.origin}/api/v3`;
	return host === undefined ? { kind, repo } : { kind, repo, host };
}

function detectForge(url: URL, options: ForgeSelection): ForgeKind | undefined {
	if (url.hostname === 'github.com') return 'github';
	if (url.hostname === 'bitbucket.org') return 'bitbucket';
	if (
		url.hostname === 'gitlab.com' ||
		(options.gitlabOrigins ?? []).some((origin) => new URL(origin).origin === url.origin)
	)
		return 'gitlab';
	if ((options.giteaOrigins ?? []).some((origin) => new URL(origin).origin === url.origin))
		return 'gitea';
	return undefined;
}
