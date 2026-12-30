# Worktree

The Node host writes trees to a directory and keeps git working copies. Both run on a local
disk and never shell out to native git. Each function takes a `WorktreeFiles` seam for the files,
so a caller can run the same code against memory.

## Trees on disk

`writeTree(manifest, dir, host)` writes a manifest to a directory. Content comes from `host.blobs`
and is checked against each file's digest. Modes are kept: `100755` files are executable, and
`120000` entries become symbolic links.

```ts
import type { Host, TreeManifest } from '@drupflare/buildsmith/core';
import { writeTree, readTree } from '@drupflare/buildsmith/hosts/node';

declare const host: Pick<Host, 'blobs'>;
declare const manifest: TreeManifest;

const { written, stale } = await writeTree(manifest, '/srv/site', host);
const copy = await readTree('/srv/site', host);
```

A directory that holds files is refused unless `overwrite` is set. With `overwrite`, files at
manifest paths are replaced, and files the manifest does not name are listed in `stale` and left
in place. Nothing is deleted.

Every name is checked before anything is written. A name is refused when it is empty, `.`, `..`,
or holds a slash, backslash, colon or NUL. A name that a checkout would fold into `.git` is refused
too: `.git` in any letter case, `git~N`, and `.git` with trailing dots or spaces or ignorable code
points. A link whose target leaves the tree is refused with `PolicyDenied`.

`readTree(dir, host)` builds a manifest from a directory. Links are kept as links with their
targets. A top-level `.git` is skipped, so a working copy reads as its tree. A missing directory
raises `Unsatisfiable`.

## Working copies

A working copy is a checkout with a `.git` directory that native git reads. Clone, fetch and
update work over smart HTTP (`https://` URLs) or from a repository on this machine (an absolute
path). Both read the full history. Loose and packed objects are both read, so a repository that
`git gc` has packed works like any other. Each pack is checked against its index, and each object
against its ID, before its bytes are used.

```ts
import {
	cloneWorktree,
	updateWorktree,
	worktreeStatus,
	formatPorcelain
} from '@drupflare/buildsmith/hosts/node';
import { createNodeWorktreeFiles } from '@drupflare/buildsmith/hosts/node';

const files = createNodeWorktreeFiles('/srv/checkout');

await cloneWorktree({ remote: 'https://git.example.test/owner/site.git', files });

const { from, to } = await updateWorktree({ files });
process.stdout.write(formatPorcelain(await worktreeStatus(files)));
```

`cloneWorktree` needs an empty directory. It writes each object as a loose object, the branch and
its remote-tracking ref, the tags, `HEAD`, `.git/config` and the index. The branch defaults to the
one the remote's `HEAD` names. Pass `branch` to choose another.

`fetchWorktree` moves objects and `refs/remotes/origin/*` forward and writes the remote's tags. It
leaves the checkout alone, so a dirty tree does not block a fetch.

`updateWorktree` fetches, then moves the checked-out branch forward. It refuses a tracked file with
local changes before it fetches, and it refuses any remote commit that does not descend from the
checkout. Before the checkout changes, it also refuses an untracked file that sits where the new
tree writes a path, or under one. An ignored file at such a path is overwritten, as native git
does. The checkout changes only after both trees have been read and checked.

`worktreeStatus` returns the porcelain v1 status as entries with an index column (`x`) and a
worktree column (`y`). `formatPorcelain` prints them the way `git status --porcelain` does. Changes
come first, then untracked paths. Ignored paths are left out. The ignore rules are the `.gitignore`
file at each level and `.git/info/exclude`, with negation, anchoring, directory-only patterns and
the `*`, `?`, `[...]` and `**` wildcards. A directory with no tracked file under it is one `dir/`
entry. A clean tree returns no entries.

`worktreeHead` returns the checked-out branch and its commit. `lastCommitSubject` returns the first
paragraph of that commit's message with line breaks folded to spaces. `remoteTags(remote)` lists the
tags a remote holds, without fetching any objects.

## The files seam

`WorktreeFiles` has five methods: `read`, `write`, `mkdir`, `remove` and `list`. A seam may also
offer `readAt`, which reads a byte range, and `size`, which reports a file's size. Without them,
`read` serves both. It takes paths
relative to the working copy root, and `.git` lives inside that root. `createNodeWorktreeFiles(dir)`
is the disk version. Its methods never follow a link: a symbolic link in the middle of a path is
refused with `PolicyDenied`, and a link at the end is read and written as a link.

Any other implementation can stand in for the disk. The calls that reach a remote take `fetch`,
`clock`, `allowRemote`, `credentials` and `budget`, so a test can run a checkout with no disk and
no network.

## Limits

- A delta's base is looked up in the packs only. Native git writes each base into the pack that
  holds its delta, so a repository it packed reads in full.
  Refs in `packed-refs` are read.
- A `.git` file that points at another directory is not followed.
- Rename detection is not done. A rename shows as a deletion and an addition.
- Submodules are recorded in the index and an empty directory is made for each one. Their own
  checkouts are not read or updated.
- Only the full history is fetched. There is no shallow option.
- A detached `HEAD` is refused, and so is an index written in a version other than 2.
