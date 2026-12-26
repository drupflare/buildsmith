# Repositories

A Composer repository is a source of package versions. The solver asks each repository for one
package name at a time, and only for names it reaches. The functions on this page build the
repositories a project uses: Composer HTTP repositories, Packagist, inline and local path packages,
and Git repositories. `compositeRepository` joins them into one source in Composer's search order.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { compositeRepository, repositoriesWithWarnings } from '@drupflare/buildsmith/composer';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));

const composerJson = {
	repositories: [
		{ type: 'composer', url: 'https://packages.example.com' },
		{ type: 'artifact', url: 'vendor/archives' }
	]
};

const { repositories, skipped } = repositoriesWithWarnings(composerJson, { host, meter });
const repository = compositeRepository(repositories);

const versions = await repository.versions('drupal/core');
console.log(versions?.[0]?.version);
for (const entry of skipped) console.log(entry.type, entry.reason);
```

## Constructors

| Function                                   | Reads                                                                                         |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `composerRepository({ url, ... })`         | A Composer v1 or v2 repository at `url`                                                       |
| `packagist(options)`                       | Packagist at `https://repo.packagist.org`                                                     |
| `drupalPackagist(options)`                 | The Drupal repository at `https://packages.drupal.org/8`                                      |
| `packageRepository(definitions)`           | `package` definitions written in `composer.json`                                              |
| `pathRepository(entries)`                  | Local packages, with each `composer.json` already read by the caller                          |
| `vcsRepository({ url, ... })`              | One package served from a Git repository                                                      |
| `compositeRepository(entries, options?)`   | A search over `RepositoryEntry` values, in order                                              |
| `repositoriesWithWarnings(json, deps)`     | The `RepositoryEntry` list a `composer.json` declares, what was skipped, and the VCS warnings |
| `repositoriesFromComposerJson(json, deps)` | The `RepositoryEntry` list only, with the skipped repositories left out                       |

Every HTTP repository takes the same options. `host` supplies `fetch` and `blobs`, and `meter` is
the job's budget meter. `allowRemote` decides which URLs a request may reach, and it defaults to
`publicHttpsRemote`. `cache` holds the documents a repository has stored. Share one cache between
repositories to reuse them. See [Document Cache](#document-cache).

`dev: true` also reads the `~dev` documents, which hold dev branches. `repositoriesFromComposerJson`
turns it on when the project's `minimum-stability` is `dev`.

## Composer HTTP Repositories

`composerRepository` reads `packages.json` once. It then reads each package name's document once.
A v2 repository uses `metadata-url`. A v1 repository uses `provider-includes` and `providers-url`.
A name the repository does not serve gets no request.

A repository whose root document has a `providers-api` template also answers `providers(name)`, which
lists the packages that provide or replace a name. Packagist does. The solver uses that list for
names no repository holds under their own name. See [Solver](solver.md#providers).

Provider indexes whose URL names a SHA-256 in its `%hash%` template are read by that digest. The
bytes are checked as they are stored, and a later read of the same digest comes from the blob store
with no request.

A provider index that sends an `ETag` or `Last-Modified` header is stored once in the blob store.
The next read sends a conditional request, and a 304 answer reads the stored copy. An index with
neither header nor a `max-age` streams from the network and is not stored.

### Size Limits

| Option             | Default | Applies to                                |
| ------------------ | ------- | ----------------------------------------- |
| `maxDocumentBytes` | 4 MiB   | `packages.json` and each package document |
| `maxIndexBytes`    | 32 MiB  | Provider indexes                          |

A body larger than its limit raises `BudgetExhausted`.

## Document Cache

A stored document stays fresh for the `max-age` the server sends. When the server sends none, it
stays fresh for `freshMs`, which defaults to ten minutes. A fresh document needs no request. A stale
document that has an `ETag` or `Last-Modified` gets a conditional request, and a 304 answer refreshes
the stored copy. Each stored body is checked against its digest before it is used. A body that does
not match is fetched again.

`offline: true` sends no request. Stored documents answer, including a stored 404 or 410. A document
that was never stored throws `NetworkFailure`.

When the host leases a credential for a repository, the lease is sent as an `Authorization` header
to that repository's host only. Requests to any other host, including a `metadata-url` or
`providers-url` on another host and a redirect to one, carry no credential. Documents fetched from
the leased host are keyed by a digest of the header and stay in memory, so they never answer another
credential and never reach a persisted index.

`openDocumentCache(blobs, { index, maxBytes })` keeps the index in the blob store. `flush()` writes
the index and returns its digest. Hold that digest and pass it back as `index` to reopen the cache.
An index that is missing, or does not hash to its digest, starts the cache empty. Past `maxBytes`,
the oldest entries are evicted, and their bodies are deleted on `flush()`. A store without `delete`
keeps every entry.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { composerRepository, openDocumentCache } from '@drupflare/buildsmith/composer';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost();
const cache = await openDocumentCache(host.blobs, { maxBytes: 256 * 1024 * 1024 });
const meter = new BudgetMeter(defaultBudget('latency'));
const repository = composerRepository({
	host,
	meter,
	url: 'https://packages.example.com',
	cache,
	offline: false
});

await repository.versions('vendor/package');
const index = await cache.flush();
console.log(index);
```

## Inline and Path Packages

`packageRepository` takes `package` definitions as Composer reads them from a `composer.json`. Each
one needs a valid `vendor/name` and either a `dist` or a `source`.

`pathRepository` takes `PathPackage` values. Each one holds a parsed `composerJson`, its `url`, and
an optional `fallbackVersion`. The package needs a valid `vendor/name`. Without a `version` in its
`composer.json`, it needs the fallback.

Path entries are matched by URL. `repositoriesWithWarnings` reads them from `deps.paths`, which the
caller fills with each path package's `composer.json`.

## VCS Repositories

`vcsRepository({ url, host, meter, allowRemote?, maxRefs?, concurrency? })` serves one package from a
Git repository. The `vcs`, `git` and `github` types in `composer.json` build one with the URL as
declared. `maxRefs` defaults to 200 and `concurrency` to 4.

The repository serves one package name, which it reads from the `composer.json` at the remote's
default branch. `versions` returns null for any other name, and for every name when the default
branch has no `composer.json` name.

Versions come from two kinds of ref:

- A tag whose name parses as a version, such as `v1.2.3` or `1.2.3`. Its version is the `version`
  field of its `composer.json` when that field is set, and the tag name otherwise.
- Every branch. A branch becomes a dev version, named as Composer names branch versions.

A ref whose `composer.json` is missing, or names another package, is skipped. Each commit is read
once, and a commit that several refs point to is read once for all of them.

The remote URL must be https with no credentials. A `git@host:path` form is rewritten to https.
Construction throws `PolicyDenied` for any other URL, and when `allowRemote` refuses the host.

Refs are listed with Git protocol v2. A remote that does not answer v2 is asked for protocol v0. A
remote that answers neither, or has no default branch, raises `NetworkFailure`. When the refs to read
are more than `maxRefs`, `versions` raises `BudgetExhausted` and reads none of them. A commit is
fetched by its ID, and by its ref name when the remote refuses the ID.

A composer.json that does not parse is read with `readJsonLoose`, which repairs the usual typos (see
[Composer](composer.md#loose-json)). Each repair, and each ref skipped, is a `VcsWarning` with `url`,
`ref`, `reason` and an `action` of `repaired` or `skipped`. The URL in a warning never carries
credentials. The `warnings` property of the repository grows as its `versions` calls read refs.
`repositoriesWithWarnings` returns the warnings of every vcs repository it built, as its `warnings`
property. That property also grows as the repositories are read.

A dist archive is served only for GitHub repositories and for gitlab.com. Every other host gets a
git source with no dist. The installer does not install such a package and reports it with the
reason `no dist archive; source checkouts are not supported`.

## Composite Search

`compositeRepository(entries, { canonical? })` searches the entries in order. Each `RepositoryEntry`
has the repository and optional `canonical`, `only` and `exclude` fields.

- An entry whose `only` does not match the package name, or whose `exclude` does, is skipped.
- The first canonical entry that has the name ends the search, so a later entry cannot add its
  versions. Set `canonical: false` on an entry to let later entries add versions of the same name.
- Versions from every entry searched are merged and sorted with Composer's version comparison,
  newest first. For a version that appears twice, the first entry's record is kept.

`compositeRepository` returns `null` for a name no entry holds.

## From composer.json

`repositoriesWithWarnings(composerJson, deps)` returns `{ repositories, skipped, warnings }` in Composer's
order. The declared `repositories` come first. Packagist comes last, unless the `repositories` value
disables it with `"packagist.org": false`. The array and object forms of `repositories` are both
read.

| Declared type                                      | Result                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------- |
| `composer`                                         | A `composerRepository` for its `url`                                   |
| `package`                                          | A `packageRepository` for its `package` object                         |
| `path`                                             | A `pathRepository` for the matching `deps.paths` entry                 |
| `vcs`, `github`, `git`                             | A `vcsRepository` for its `url`                                        |
| `artifact`, `svn`, `hg`, `pear`, or any other type | Left out and listed in `skipped` with its type, its `url` and a reason |

`skipped` holds one `SkippedRepository` for each left-out declaration, with `url`, `type` and
`reason`. A repository that is skipped does not stop the others from being read.

`repositoriesFromComposerJson` returns the same list as `repositories`, with no `skipped` field.
Use `repositoriesWithWarnings` when the caller reports what was left out.

## Errors

| Raised            | When                                                                                                                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NetworkFailure`  | `packages.json` is missing, or a document is malformed or not JSON. A minified version list that does not parse raises it too. A VCS remote answers neither protocol v2 nor v0, or has no default branch |
| `PolicyDenied`    | A repository URL is not a URL, is not https, names a non-public host, or `allowRemote` refuses it. A VCS URL has credentials in it                                                                       |
| `BudgetExhausted` | A document or index is larger than its size limit, a meter limit is passed, or a VCS remote has more refs than `maxRefs`                                                                                 |
| `Unsatisfiable`   | A package definition has no valid name, or no `dist` or `source`. A path entry has no match, a path package has no name or no version. A repository has no `type`                                        |
