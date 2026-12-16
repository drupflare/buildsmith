# Memory Host

The memory host keeps blobs and trees in memory and uses the global `fetch`. Use it in tests and
for a job that finishes inside one request. `createMemoryHost` builds one, and each option replaces
one part of it.

```ts
import { createMemoryBlobStore } from '@drupflare/buildsmith/storage';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost({
	blobs: createMemoryBlobStore({ maxBytes: 64 * 1024 * 1024 })
});
```

## Blob Store

`createMemoryBlobStore({ maxBytes })` stores content by digest. Storing the same bytes twice keeps
one copy.

- `putBytes` stores a byte array and returns its digest.
- `putVerified` checks the bytes against an expected digest first. A mismatch stores nothing and
  raises `IntegrityMismatch`.
- `readBytes` returns the bytes for a digest, or `null` when the store lacks them.

A new blob that would take the store past `maxBytes` raises `BudgetExhausted`. Leave `maxBytes` out
for no cap.

## Virtual File System

`Vfs` starts from a base manifest and records changes on top of it. Nothing reaches the tree until
you call `commit`.

| Method                      | Does                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------- |
| `read(path)`                | Returns the bytes at a path, or `null`                                                                |
| `write(path, bytes)`        | Records the bytes in memory. Use it for small files                                                   |
| `put(path, bytes)`          | Stores the bytes in the blob store at once and records only the entry. Use it for many or large files |
| `symlink(path, target)`     | Records a link. The target is checked when the tree is built                                          |
| `delete`, `rename`, `chmod` | Record the change. `rename` raises `Unsatisfiable` when the source is absent                          |
| `exists`, `entry`, `list`   | Read the tree with the recorded changes applied                                                       |
| `commit()`                  | Builds the manifest, running every `buildManifest` check                                              |

`write`, `put`, `symlink` and `rename` refuse an unsafe path with `PolicyDenied`: absolute, a
backslash or NUL, or an empty, `.` or `..` segment.

## Manifests

A manifest is a sorted list of entries with a digest of its canonical JSON. `buildManifest` sorts
entries by the UTF-8 bytes of their paths and refuses unsafe paths, duplicate paths, case
collisions (unless `caseCollisions: 'allow'`), a path that is both file and directory, and any
symlink that leaves the tree, including through a chain of links.

`createMemoryTreeStore` keeps manifests by digest and builds each one through `buildManifest`.
`diffManifests(a, b)` lists the paths added, removed, modified and changed in mode between two
manifests, each list sorted by path.

## Generations

A generation is a named tree with an epoch that rises by one on each publish. `publishGeneration`
moves a name to a new tree only when the epoch the caller read is still current. If another
publisher moved it first, the call raises `Conflict`, and it is safe to retry after reading the
generation again.

`createMemoryGenerationStore` keeps generations in memory. A store for production use supplies the
same compare-and-swap on the epoch.
