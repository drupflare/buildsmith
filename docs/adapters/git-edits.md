# Git Edits

The Git edit adapter changes files on a branch without a checkout. `applyChanges` turns a list of
file changes into a new git tree. `commitChanges` reads a branch, applies the changes, creates a
commit and pushes it. `pushCommit`, `queryRemoteHead` and `packStream` are the pieces
`commitChanges` is built from, for a caller that assembles its own commit. Everything runs through
`fetch`, so it works in a Worker, Node, Bun or a test.

## File Changes

A `FileChange` is one of four kinds. Changes apply in order, and each one sees the effect of the
changes before it.

| Kind     | Fields                    | Effect                                                                              |
| -------- | ------------------------- | ----------------------------------------------------------------------------------- |
| `write`  | `path`, `content`, `mode` | Creates or replaces a file. An existing file keeps its mode unless `mode` is given. |
| `delete` | `path`                    | Removes a file                                                                      |
| `rename` | `from`, `to`              | Moves a file and keeps its blob and mode                                            |
| `chmod`  | `path`, `mode`            | Sets `100644` or `100755` on a file and keeps its blob                              |

`mode` takes `100644` or `100755`. A write over a symlink or submodule entry replaces it with a
regular file. Rename and chmod refuse those entries.

`applyChanges(base, changes, options?)` takes a `GitBaseTree` with the root tree ID and the tree
entries it has read. It returns `{ noop, root, objects }`, where `objects` holds the new blobs and
trees ready to write. The last object is the root tree.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { applyChanges, fetchTree } from '@drupflare/buildsmith/git';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('economy'));

const fetched = await fetchTree({
	remote: 'https://github.com/drupflare/buildsmith.git',
	ref: 'master',
	host,
	meter,
	paths: []
});

const applied = await applyChanges({ root: fetched.tree, trees: fetched.trees }, [
	{ kind: 'write', path: 'NOTES.md', content: new TextEncoder().encode('# Notes\n') }
]);

console.log(applied.noop, applied.root, applied.objects.length);
```

Pass `expectedBlobs` in the options to guard against a concurrent write. It maps a path to the blob
ID the caller read. A path whose current blob differs fails with `Conflict`.

### Refusals

| Error                | When                                                                                                                                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PolicyDenied`       | A path is absolute, holds a backslash or NUL, has an empty, `.` or `..` segment, or names a `.git` entry. Also a file where a directory must go, a directory at a file path, a rename onto an existing path, and two paths that differ only by case |
| `Unsatisfiable`      | A delete, chmod or rename names a path that is missing or is a directory                                                                                                                                                                            |
| `UnsupportedFeature` | A rename or chmod targets a symlink or submodule                                                                                                                                                                                                    |
| `Conflict`           | An `expectedBlobs` entry no longer matches the file. The error is retry safe after a fresh read                                                                                                                                                     |
| `TypeError`          | A rename whose `from` and `to` are the same path                                                                                                                                                                                                    |

A change set that leaves the tree ID unchanged returns `noop: true`, an empty `objects` list and
the base root. Writing the same bytes to a file counts as no change.

## Committing a Change Set

`commitChanges` runs the whole sequence on one branch: it reads the branch, applies the changes,
creates the commit and pushes it.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { commitChanges, queryRemoteHead } from '@drupflare/buildsmith/git';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const remote = 'https://github.com/drupflare/buildsmith.git';
const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('economy'));

const head = await queryRemoteHead(remote, 'master', { host, meter });
if (!head) throw new Error('the branch does not exist');

const result = await commitChanges({
	remote,
	request: {
		branch: 'master',
		expectedHead: head,
		message: 'docs: add the build notes',
		author: { name: 'Build Bot', email: 'build@example.com', date: new Date() },
		changes: [
			{ kind: 'write', path: 'NOTES.md', content: new TextEncoder().encode('# Notes\n') }
		]
	},
	host,
	meter
});

console.log(result.commit, result.commits);
```

The request needs an author. Without `author.date`, the host needs a `clock`, which returns
milliseconds. The commit's author and committer are the same person, and its time zone is `+0000`.

`commitChanges` fetches the branch's tree objects without any blob bytes, and untouched entries
are reused by ID. The fetched head must equal `expectedHead`, and the push checks it again. The
result is `{ commit, tree, commits }`. `commits` holds the new commit ID, or an empty list for a
no-op.

## Pushing Commits

`pushCommit` sends one commit and the objects it needs to a branch over smart HTTP receive-pack.
The server compares the old value atomically, so a push is a direct update from `expectedHead` to
the new commit. It never forces a branch and never deletes one.

`packStream(objects, { meter })` builds the pack that `pushCommit` sends. It returns a `stream` and
a `bytes()` count. The pack holds undeltified objects with a SHA-1 trailer. Each object is deflated
as the stream pulls it, and each emitted byte counts against the transfer budget.

`queryRemoteHead(remote, branch, options)` returns the commit a branch points at, or `undefined`
when the branch is absent.

| Outcome                                                                                      | Error               | Next step                                                                          |
| -------------------------------------------------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------- |
| The branch is not at `expectedHead`, or the server refused the update as a ref race          | `Conflict`          | Fetch the branch, rebase the change and commit again                               |
| A hook or permission refusal. The server text is in `detail.server`                          | `PolicyDenied`      | Ask the host to allow the push                                                     |
| The remote could not unpack the pack                                                         | `IntegrityMismatch` | Rebuild the commit and push again                                                  |
| The connection drops after the body is sent, or the server answers with an unexpected status | `NetworkFailure`    | Call `queryRemoteHead` to see what the branch holds. `detail.outcome` is `unknown` |
| The server answers 401                                                                       | `AuthRequired`      | Lease a credential with write access                                               |
| The server answers 403                                                                       | `PolicyDenied`      | Check the credential's access to the repository                                    |

A `Conflict` is retry safe. An unknown outcome is not, so read the branch before writing again.

## Rolling Back a Commit

`rollbackCommit` pushes a new commit whose tree equals the tree of an earlier commit. The new
commit sits on top of the commit it undoes. The branch is never forced, and no history is
rewritten.

Pass the commit to undo as `pushed` and the commit to restore as `parent`. The parent is usually
the head the edit started from. The function reads the branch head before it writes anything:

- When the head is `parent`, the edit never landed. The result is `{ commit: parent, commits: [] }`
  and nothing is written.
- When the head is neither `pushed` nor `parent`, the function throws `Conflict` and writes
  nothing. Read the branch, decide again and retry.
- When the head is `pushed`, the file differences between the two trees go to `provider.commit`
  with `pushed` as the expected head.

The head check also settles an unknown outcome. If an earlier commit failed with
`detail.outcome` set to `'unknown'`, call `rollbackCommit` with the same ids. It reads the head
before it writes.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { createGitHubProvider, rollbackCommit } from '@drupflare/buildsmith/git';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost();
const ctx = {
	host,
	meter: new BudgetMeter(defaultBudget('economy')),
	allowRemote: () => true
};
const provider = createGitHubProvider({ repo: 'drupflare/buildsmith' });

const pushed = await provider.head('master', ctx);
const parent = '0123456789abcdef0123456789abcdef01234567';

const rolled = await rollbackCommit({
	remote: 'https://github.com/drupflare/buildsmith.git',
	provider,
	ctx,
	blobs: host.blobs,
	branch: 'master',
	pushed,
	parent,
	author: { name: 'Build Bot', email: 'build@example.com' }
});

console.log(rolled.commit, rolled.commits);
```

The rollback reads both trees and the bytes of every file it restores, so `remote` must be an
https clone URL with no credentials in it. The host supplies the credentials. `author` is needed
for a plain https remote, because `commitChanges` requires one. Providers that create the commit
through their API use their own identity.

A commit request holds regular files only. A rollback that must restore a symlink or submodule
fails with `UnsupportedFeature` before any write. Restore that path with native git.
