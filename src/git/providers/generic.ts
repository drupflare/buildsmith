import { BuildsmithError } from '../../core/errors';
import type { CommitRequest, CommitResult } from '../changes';
import { parseRefAdvertisement } from '../refs';
import { authorize, checkPaths, checkRequest, invalidReply, refusal, send } from './common';
import type { CommitProvider, ProviderContext } from './types';

/**
 * A commit function that a host or another module supplies for a plain https Git remote. It
 * receives the remote URL with no credentials, the request and the provider context.
 */
export type CommitChanges = (
	remote: string,
	request: CommitRequest,
	ctx: ProviderContext
) => Promise<CommitResult>;

/** Options for {@link createGenericProvider}. */
export interface GenericProviderOptions {
	/** https Git remote with no credentials in the URL. */
	remote: string;
	/** Creates the commit on the remote. The provider does not push by itself. */
	commitChanges: CommitChanges;
}

/**
 * Creates a provider for any https Git remote. `head` reads the branch from the receive-pack ref
 * advertisement. `commit` checks the paths and the host policy, then hands the request to the
 * injected `commitChanges`, which decides how the write reaches the remote.
 *
 * @param options - Remote URL and the commit function.
 * @returns A commit provider for the remote.
 * @throws {TypeError} If the remote is not an https URL without credentials, a query or a fragment.
 * @since 1.0.0
 */
export function createGenericProvider(options: GenericProviderOptions): CommitProvider {
	const url = parseRemote(options.remote);
	const base = url.href.replace(/\/+$/, '');
	const repoPath = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
	return {
		kind: 'generic',
		async head(branch, ctx) {
			const response = await send(ctx, `${base}/info/refs?service=git-receive-pack`, {
				headers: { authorization: await authorize(ctx, url.host, repoPath, 'read') }
			});
			if (!response.ok) throw await refusal(ctx, response);
			if (!response.body) throw invalidReply();
			const advertisement = await parseRefAdvertisement(response.body);
			const id = advertisement.refs.get(`refs/heads/${branch}`);
			if (!id)
				throw new BuildsmithError('Unsatisfiable', 'The remote has no such branch', {
					stage: 'publish',
					remedy: 'check the branch name'
				});
			return id;
		},
		async commit(request, ctx) {
			checkRequest(request);
			checkPaths(request.changes);
			ctx.meter.spend('files', request.changes.length);
			if (!ctx.allowRemote(new URL(url.href)))
				throw new BuildsmithError('PolicyDenied', 'Git remote denied by host policy', {
					stage: 'publish',
					remedy: 'allow this host in the host policy'
				});
			return options.commitChanges(base, request, ctx);
		}
	};
}

function parseRemote(remote: string): URL {
	let url: URL;
	try {
		url = new URL(remote);
	} catch {
		throw new TypeError('Invalid Git remote URL');
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
		throw new TypeError('Git remote must be https with no credentials, query or fragment');
	return url;
}
