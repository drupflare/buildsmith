# Libraries

Drupal and WordPress sites load frontend files, such as jQuery plugins, popper and tippy, that no
module or theme ships. The libraries module finds the files a tree needs, fetches them from a
declared source, pins each one, and returns tree entries for the caller to publish. It is exported
from `@drupflare/buildsmith/libraries`.

`prepareLibraries(options)` does the whole job. `discoverLibraries(entries, read)` returns the
references and declarations alone, for a caller that wants to decide first.

```ts
import { prepareLibraries } from '@drupflare/buildsmith/libraries';
import { createMemoryBlobStore } from '@drupflare/buildsmith/storage';

const files = new Map<string, string>([
	[
		'modules/webform/webform.libraries.yml',
		['chosen:', '  js:', '    /libraries/chosen/chosen.jquery.js: {}', ''].join('\n')
	]
]);

const result = await prepareLibraries({
	host: { fetch, blobs: createMemoryBlobStore() },
	entries: [...files.keys()].map((path) => ({ path, mode: '100644', size: 0 })),
	read: async (path) => new TextEncoder().encode(files.get(path) ?? ''),
	declared: [
		{
			name: 'chosen',
			source: { kind: 'github', repo: 'harvesthq/chosen', ref: 'v1.8.7', format: 'zip' }
		}
	]
});

for (const warning of result.warnings) {
	console.log(warning.library, warning.file ?? '', warning.reason);
}
```

## Discovery

A library is needed when a `*.libraries.yml` file references a file under `/libraries/<name>/` and
the tree does not hold that file. Only the `js` and `css` sections are read. A reference to any
other path, such as `/core/misc/drupal.js`, is ignored.

A `composer.libraries.json` file declares libraries as Composer `package` repositories of type
`drupal-library`. Each one is named by its `installer-name` and sourced from its `dist.url`. This is
the format the webform module uses for its frontend dependencies.

Declarations do not fetch anything by themselves. A declared library is fetched when a reference
needs one of its files, or when the caller lists it in `declared`. A declaration in `declared`
overrides a composer declaration with the same name.

## Sources

Each library names one source. The source resolves a mutable version or ref to a pinned identity
before it fetches anything.

| `kind`     | Fetches                                                                                                         | Pin                     |
| ---------- | --------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `npm`      | The tarball of a registry version. A tag such as `latest` resolves to a version                                 | The resolved version    |
| `jsdelivr` | Named files from jsDelivr, from an npm package (`ecosystem: 'npm'`) or a GitHub repository (`'gh'`)             | The version or commit   |
| `github`   | A tag, branch or commit archive from `codeload.github.com`, as `tar.gz` (default) or `zip`                      | The resolved commit     |
| `gist`     | Every file of a gist, at the revision named or the latest one                                                   | The gist revision       |
| `url`      | Any https URL. A zip, gzip or tar archive is unpacked; any other body is written to the `path` the source names | The SHA-256 of the body |

Every fetch uses the same guards as the other adapters. The URL must be https, and the host must
pass `allowRemote`, which defaults to `publicHttpsRemote`. Redirects are followed one hop at a
time, and each hop is checked again. A tar archive loses its top folder, and a zip loses its top
folder when every entry sits under one.

```ts
const source = {
	kind: 'jsdelivr',
	ecosystem: 'npm',
	package: 'jquery',
	version: '3.7.1',
	files: ['dist/jquery.min.js']
} as const;
```

## Digests and provenance

A source can carry a digest. An npm version carries the `integrity` value its registry publishes,
and a `jsdelivr` file or a `url` can carry one in the declaration. A fetched body that does not
match its digest throws `IntegrityMismatch`. That error stops the whole run, unlike a missing
library, which becomes a warning.

Each library records its provenance:

| `provenance`         | Meaning                                                                      |
| -------------------- | ---------------------------------------------------------------------------- |
| `publisher-digest`   | The registry published a digest, and the tarball matched it                  |
| `lock-digest`        | The declaration named a digest, and every body matched it                    |
| `pinned-commit`      | The content is identified by a commit or revision, and no digest was checked |
| `trust-on-first-use` | Nothing pins the content, so the first fetch is recorded as it stands        |

A source without a publisher digest is never reported as `publisher-digest`.

## Results

`prepareLibraries` returns three lists:

- `entries` holds the new tree entries. Each one names a file under the libraries path, such as
  `libraries/chosen/chosen.jquery.js`, and carries the digest of its content in the blob store.
- `added` lists each library that wrote a file. It gives the name, source kind, pin, provenance, the
  SRI of each fetched body, and the tree paths written.
- `warnings` names the library and the missing file. A library becomes a warning when no source
  declares it, when the source does not publish it (a 404 or a failed request), or when `offline`
  is set.

A file already in the tree is never replaced, and a library directory is filled only where a file
is missing.

## Required and optional

`prepareLibraries` places only required libraries, plus any named in `declared` or `include`. A
library is required when a module the tree enables wants it. When the tree shows no enablement,
every wanting module counts as enabled, and the listing reports `enabled: 'unknown'`. Enablement comes
from a non-core `core.extension.yml` and from profile `install:` lists. Core files and test fixtures
are ignored. A library wanted only through a CDN URL, a `composer suggest` key or a PHP path check
without `hook_requirements` is optional.

## Listing

`listLibraries({ entries, read, host? })` returns plain JSON: one item per library the tree wants or
could want, each with a stable `id` (its name), `level`, `wantedBy`, `source`, `status` and `reason`.
`status` is `present` when the tree holds the files, `missing` when a source can supply them, and
`unavailable` when none can. A source is taken from, in order: the caller's `declared`, a composer
`dist.url`, a jsDelivr npm URL in a libraries file, an exact version in a module `package.json`, and a
GitHub `remote` with a `version`. Without `host` or with `offline`, nothing is fetched and sources
are not checked against a digest.

The listing works on a partial tree. With only `*.libraries.yml` and `composer.libraries.json`, it
reports every wanting module as enabled-unknown.

## Installing chosen libraries

`installLibraries({ host, items })` takes chosen items and needs no tree. Each item carries a `source`
from the listing, an `npm` string such as `name@1.2.3`, or an `upload` with its SRI. It returns
`packages` shaped as `ListedPackage` and one `results` entry per item. One failing item does not stop
the rest.

Only npm sources and uploads are fetched. A URL, a GitHub archive, a gist or a jsDelivr gh file is
refused, since it has no digest to verify. An npm source must have a digest, either stored in the
listing or published by the registry. A file over 8 MiB, or a file list over 2 MiB of JSON, makes
the item `unavailable`. `limits` overrides both limits for tests.

## Options

| Option        | Default             | Use                                                       |
| ------------- | ------------------- | --------------------------------------------------------- |
| `libraries`   | `libraries`         | Tree directory the `/libraries/` references map to        |
| `declared`    | none                | Libraries to place whether or not a file names them       |
| `offline`     | `false`             | Makes no request; libraries that need one become warnings |
| `budget`      | `economy`           | Limits on requests, transfer, expanded bytes and files    |
| `allowRemote` | `publicHttpsRemote` | Which hosts a request may reach                           |

A library whose name or file path climbs out of the libraries directory throws `PolicyDenied`.
So does an http URL, a path with an empty segment, and a symlink or hard link inside a tar archive.

## Budget

Each library counts its requests and transferred bytes against the budget, and each placed file
counts toward the file and expanded-byte limits. Memory is reserved for a library while its files
are written. A limit that is passed throws `BudgetExhausted` before the request, file or write that
would pass it.
