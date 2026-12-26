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

| Option           | Default             | Meaning                                                                        |
| ---------------- | ------------------- | ------------------------------------------------------------------------------ |
| `remote`         | Required            | An https URL with no user name or password                                     |
| `ref`            | Required            | A branch, a tag, `HEAD`, a full commit ID, or a hex prefix of 4 or more digits |
| `host`           | Required            | Supplies `fetch`, `blobs` and `credentials`                                    |
| `meter`          | Required            | The job's budget meter                                                         |
| `allowRemote`    | `publicHttpsRemote` | The host policy. See [Security](../security.md)                                |
| `paths`          | Whole tree          | Keeps only the files under these paths. See [How It Reads](#how-it-reads)      |
| `depth`          | 1                   | Commits to fetch                                                               |
| `version`        | Try 2, then 0       | Forces one protocol version                                                    |
| `maxObjectBytes` | 64 MiB              | Largest object the pack may declare. See [How It Reads](#how-it-reads)         |
| `baseCacheBytes` | 8 MiB               | Bytes of delta bases kept in memory before the rest spill to the blob store    |
| `signal`         | None                | Cancels the request                                                            |

A full commit ID skips the ref lookup. A branch, tag or `HEAD` resolves in the order `name`,
`refs/heads/name`, `refs/tags/name`, and an annotated tag resolves to its commit. A hex prefix that
no ref names resolves to the one commit in the history of the advertised tips that starts with it.

The result holds the commit, its root tree, the manifest and `stats`. The stats count the protocol
used, objects read, blobs stored, blobs skipped by `paths` and requests made. They also say whether
the filtered path produced the result (`filtered`), how many blobs were requested by ID
(`blobsRequested`), how many times the server refused an ID request and the full fetch ran
instead (`fallbacks`), and whether no ref named the commit, so it came from the full history of the
advertised tips (`history`).

## Entries

The manifest keeps each entry's git mode: regular files, executables, symlinks and gitlinks. A
symlink keeps its target, and the tree is checked for links that leave it. A gitlink records the
commit it points at and fetches no content.

The reader checks each tree entry name as it reads. A name that is empty, `.`, `..`, holds a slash,
backslash or NUL, or is `.git` in any case raises `PolicyDenied`. A mode git does not define
raises `IntegrityMismatch`.

## How It Reads

With `paths` on a protocol v2 server that advertises `filter`, the fetch runs in two steps. It first
fetches the commit and every tree with `filter blob:none`. It then walks the trees for the blobs under
`paths` and requests those by ID, in batches. A server that refuses an ID request gets the full
fetch instead, and `fallbacks` counts it. Without `filter`, or without `paths`, the commit is fetched in a single pull.

A commit that no ref names is fetched through the history of the advertised tips. The reader pulls
every tip with its full history, trees first when the server filters, and then finds the commit by
its full ID or unique prefix. The blobs of that commit follow by ID when the server filters. An
ambiguous or unknown prefix throws `Unsatisfiable` and names the prefix.

Discovery follows up to three redirects. Each target must be https and pass `allowRemote`, and a
later call goes to the base a redirect moved the remote to. The credential from `credentials.lease`
goes only to the host it was leased for.

A fetch makes one request each for capability discovery, ref listing and the fetch itself, and each
counts against `maxRequests`. The pack arrives as a stream. Trees are kept, and blobs go straight
to the blob store. Every response byte counts against `maxTransferBytes` as it is read, and each
object held in memory is reserved against `maxMemoryBytes` while it is in use.

A blob the `paths` filter does not keep, and that is larger than `maxObjectBytes`, is streamed
through a hash and discarded. A kept blob over that size fails with `BudgetExhausted`. A delta
base that leaves the `baseCacheBytes` cache is written to the blob store, and a later delta that
needs it reads it back. The spilled copies that no kept blob holds are deleted after the read.
A store without a `delete` method keeps them.

## Errors

| Raised               | When                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `PolicyDenied`       | The remote or a redirect target is not https, has credentials in its URL, or fails `allowRemote`                                |
| `UnsupportedFeature` | A SHA-256 repository, an unknown protocol reply, a pack that is not version 2 or 3, or a zlib stream with a preset dictionary   |
| `Unsatisfiable`      | The remote does not advertise the ref, a prefix matches no commit or several, or a pack lacks a commit or tree the reader needs |
| `AuthRequired`       | The remote answers 401 or 403                                                                                                   |
| `NetworkFailure`     | Any other error status, a redirect chain past three hops, or a failed request. The message names the host and status            |
| `BudgetExhausted`    | A response is larger than the remaining transfer budget, or a wanted object is over `maxObjectBytes`                            |
| `IntegrityMismatch`  | A pack or object checksum fails                                                                                                 |
