# Git Providers

A commit provider creates a commit on one branch of a forge through that forge's own API. The
provider checks the expected head as part of its write, so a commit made against a stale branch
fails instead of overwriting it. Four providers ship: GitHub, GitLab, Cloudflare Artifacts and a
generic provider for any other https remote. `providerFor` picks one from the remote URL.

Each provider implements `CommitProvider`. [Git Edits](git-edits.md) covers the change sets and
the push path that `commitChanges` uses directly.

## The Interface

```ts no-check
interface CommitProvider {
	readonly kind: 'github' | 'gitlab' | 'artifacts' | 'generic';
	commit(request: CommitRequest, ctx: ProviderContext): Promise<CommitResult>;
	head(branch: string, ctx: ProviderContext): Promise<string>;
	limits?: ProviderLimits;
}
```

`commit` creates the commit or commits for a request and returns a `CommitResult`. `head` returns
the commit a branch points at. `limits` holds the per-request ceilings when the provider knows
them.

`ProviderContext` carries what a provider needs for one call:

| Field         | Meaning                                                             |
| ------------- | ------------------------------------------------------------------- |
| `host`        | The `fetch`, `credentials` and optional `clock` of the host         |
| `meter`       | The job's `BudgetMeter`. Each request spends one request from it    |
| `signal`      | Optional `AbortSignal` that cancels the call                        |
| `allowRemote` | Called with each URL before a request. Returning `false` refuses it |

`publicHttpsRemote` is the default host policy. It accepts an https URL with no credentials. It
refuses `localhost`, `.local`, `.internal`, `.lan` and `home.arpa` names, private IPv4 addresses,
IPv6 literals and any name made only of digits and dots.

## Choosing a Provider

`providerFor(remoteUrl, options?)` returns a provider for the remote.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { providerFor, publicHttpsRemote, type ProviderContext } from '@drupflare/buildsmith/git';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

declare const lockText: string;

const provider = providerFor('https://github.com/acme/site.git');
const ctx: ProviderContext = {
	host: createMemoryHost(),
	meter: new BudgetMeter(defaultBudget('economy')),
	allowRemote: publicHttpsRemote
};

const expectedHead = await provider.head('main', ctx);
const result = await provider.commit(
	{
		branch: 'main',
		expectedHead,
		message: 'chore: update the lock',
		author: { name: 'Build Bot', email: 'build@example.com', date: new Date() },
		changes: [
			{ kind: 'write', path: 'composer.lock', content: new TextEncoder().encode(lockText) }
		]
	},
	ctx
);

console.log(result.commit, result.commits);
```

The rules, in order:

1. An explicit `provider` in the options wins.
2. `github.com` selects GitHub.
3. `gitlab.com`, and any origin listed in `gitlabOrigins`, select GitLab.
4. A host listed in `artifactsHosts` selects Artifacts.
5. Any other https remote is generic. It needs a `commitChanges` function, or `providerFor` throws
   `TypeError`.

`providerFor` throws `TypeError` for a URL it cannot parse, and for a path the chosen forge rejects.
The per-commit ceilings for GitHub and GitLab come in through `limits: { maxChanges, maxBytes }`.

## GitHub

`createGitHubProvider({ repo, maxChanges?, maxBytes? })` takes a repository as `owner/name`. Commits
go through the GraphQL `createCommitOnBranch` mutation, which checks the expected head atomically.

A commit with a rename, a mode change, a file over the byte ceiling or an explicit author goes
through the REST git-data path instead. That path writes the blobs, builds a tree on `base_tree`,
creates the commit and updates the ref without force. A rename keeps the source entry's blob and
mode. A chmod reuses the blob with the new mode. Both read the base tree from a recursive listing,
so file content is never read through the contents API. A truncated listing is refused.

## GitLab

`createGitLabProvider({ repo, origin?, maxChanges?, maxBytes? })` writes through the Commits API of
the project. `origin` defaults to `https://gitlab.com`. Each request sends `start_sha` set to the
expected head with `force: false`, so GitLab refuses a commit that would not sit on that head. A
write becomes `create` or `update` after a HEAD check on the file. A rename becomes `move`, and a chmod
becomes a `chmod` action. The
reply does not include the root tree ID, so `tree` is undefined in the result.

## Cloudflare Artifacts

`createArtifactsProvider({ repo, binding?, accountId?, namespace? })` writes to an Artifacts
repository. Commits need a `binding` or REST settings, and they need an author, because Git objects
carry one. A commit reads the head's trees through the namespace binding, rebuilds each directory a
change touches, and pushes the objects with a receive-pack request that checks the old ref.

The provider's `limits` hold the Artifacts limits from the platform documentation:

| Limit                   | Value  |
| ----------------------- | ------ |
| `maxBytes` per push     | 64 MiB |
| `maxObjects` per push   | 50,000 |
| `maxFileBytes` per file | 32 MiB |

`probeLimits(ctx)` reads the repository's reply and takes `maxObjectsPerPush` from it when the reply
carries one. Without that field the documented figures stay in effect. `limits.source` is
`response` after a probe that found a value, and `documented` otherwise.

## Generic

`createGenericProvider({ remote, commitChanges })` works with any https remote. `head` reads the
branch from the receive-pack ref advertisement. `commit` checks the paths and the host policy, then
passes the request to `commitChanges(remote, request, ctx)`. That function decides how the write
reaches the remote. The provider does not push by itself.

The remote must be https with no user name or password, query or fragment. Otherwise the provider
throws `TypeError`.

## Forge API

`createForge({ kind, repo, host?, clone? })` makes the calls a site needs beside Git itself: the
default branch, the open pull or merge requests, commit statuses and webhook registration. It does
not commit. `kind` is `github`, `gitlab`, `bitbucket` or `gitea`. `host` is the API origin, with
`/api/v3` for GitHub Enterprise. GitHub, GitLab and Bitbucket default to their public hosts, and
Gitea needs one. `forgeFor(remoteUrl, options)` picks the forge from a remote URL and returns
`undefined` for a host with no API. `cloneUrl(forge)` returns the Git origin.

Each call leases a credential for the forge host and repository. Bitbucket takes a Basic lease whose
value is `email:token`. Gitea takes its `token` scheme. The other forges take a bearer token.

`pullRequests` returns the first page only, up to 50 requests. `reportStatus` clips the description
and target URL at 255 characters. `createHook` registers push and pull request events. It refuses an
empty secret and any URL that is not https.

`verifyWebhook(kind, headers, body, secret, options?)` checks one delivery. A missing secret or a
missing authentication header refuses it. HMAC signatures are checked with WebCrypto's verify. The
GitLab shared token is compared without stopping at the first differing byte. Standard Webhooks
deliveries from GitLab are refused when their timestamp is more than 300 seconds from `options.now`
(the clock, which defaults to `Date.now()`). A valid signature does not identify a delivery, so a
replayed body still verifies. A caller that processes each delivery once keeps the delivery ID the
forge sends and refuses a repeat.

`readWebhookEvents(kind, headers, payload)` returns the push and pull request events in a delivery.
A Bitbucket push can name several branches, so it can return several events.

## Splitting Requests

GitHub and GitLab split a request that is larger than `maxChanges` changes or `maxBytes` bytes into
ordered commits, oldest first. `CommitResult.commits` lists the commits created. Artifacts does not
split. It refuses a request over its ceilings before it sends anything.

## Errors

| Raised           | When                                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Conflict`       | The branch no longer points at `expectedHead`. Retry safe after `head()` and a rebase                                                                               |
| `AuthRequired`   | The forge answers 401, or 403 without a rate-limit header                                                                                                           |
| `NetworkFailure` | The forge answers 429, or 403 with `Retry-After` or an exhausted `x-ratelimit-remaining`. `detail.retryAfterMs` is set when the reply gives a wait                  |
| `NetworkFailure` | A write fails in transit or the forge answers 5xx, or a reply has the wrong shape. A failed write sets `detail.outcome` to `unknown`. Call `head()` before retrying |
| `Unsatisfiable`  | The forge answers 404 (repository or branch not found) or 422 (request rejected), or an Artifacts request is over a file, byte or object ceiling                    |
| `PolicyDenied`   | The host policy refuses the URL, or a path leaves the repository                                                                                                    |
| `TypeError`      | A repository path, ceiling or remote URL is invalid                                                                                                                 |
