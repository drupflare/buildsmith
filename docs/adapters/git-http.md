# Git over HTTP

`fetchTree` reads one commit from a git remote over smart HTTP and returns its tree. File bytes go
into the host's blob store and the tree comes back as a manifest. It speaks protocol version 2 and
falls back to version 0, and it reads only what one commit needs.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { fetchTree } from '@drupflare/buildsmith/git';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('economy'));

const tree = await fetchTree({
	remote: 'https://github.com/drupflare/buildsmith.git',
	ref: 'master',
	host,
	meter,
	paths: ['src/core'],
	depth: 1
});

console.log(tree.stats.protocol, tree.stats.blobsStored, tree.stats.blobsSkipped);
```

## Options

| Option        | Default             | Meaning                                                            |
| ------------- | ------------------- | ------------------------------------------------------------------ |
| `remote`      | Required            | An https URL with no user name or password                         |
| `ref`         | Required            | A branch, a tag, `HEAD` or a full 40-character commit ID           |
| `host`        | Required            | Supplies `fetch`, `blobs` and `credentials`                        |
| `meter`       | Required            | The job's budget meter                                             |
| `allowRemote` | `publicHttpsRemote` | The host policy. See [Security](../security.md)                    |
| `paths`       | Whole tree          | Keeps only the files under these paths and stores only their blobs |
| `depth`       | 1                   | Commits to fetch                                                   |
| `version`     | Try 2, then 0       | Forces one protocol version                                        |
| `signal`      | None                | Cancels the request                                                |

A full commit ID skips the ref lookup. A branch, tag or `HEAD` resolves in the order `name`,
`refs/heads/name`, `refs/tags/name`, and an annotated tag resolves to its commit.

The result holds the commit, its root tree, the manifest and counts for the protocol used, objects
read, blobs stored, blobs skipped by `paths` and requests made.

## Entries

The manifest keeps each entry's git mode: regular files, executables, symlinks and gitlinks. A
symlink keeps its target, and the tree is checked for links that leave it. A gitlink records the
commit it points at and fetches no content.

The reader checks each tree entry name as it reads. A name that is empty, `.`, `..`, holds a slash,
backslash or NUL, or is `.git` in any case raises `PolicyDenied`. A mode git does not define
raises `IntegrityMismatch`.

## How It Reads

A fetch makes one request each for capability discovery, ref listing and the fetch itself, and each
counts against `maxRequests`. The pack arrives as a stream. Trees are kept, and blobs go straight
to the blob store. Response bytes count against `maxTransferBytes`, and each object held in memory
is reserved against `maxMemoryBytes` while it is in use.

## Errors

| Raised               | When                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `PolicyDenied`       | The remote is not https, has credentials in its URL, or fails `allowRemote`                                                   |
| `UnsupportedFeature` | A SHA-256 repository, an unknown protocol reply, a pack that is not version 2 or 3, or a zlib stream with a preset dictionary |
| `Unsatisfiable`      | The remote does not advertise the ref, or a pack lacks a commit or tree the reader needs                                      |
| `AuthRequired`       | The remote answers 401 or 403                                                                                                 |
| `NetworkFailure`     | Any other error status                                                                                                        |
| `BudgetExhausted`    | A response is larger than the remaining transfer budget                                                                       |
| `IntegrityMismatch`  | A pack or object checksum fails                                                                                               |
