# Build Script

The build script adapter runs a package's `build` script without a shell. It reads the script from the
package's `scripts` object, along with its `pre` and `post` hooks, and turns each command into a
Buildsmith task. `vite build` runs through the Vite reader and bundler. File commands (`rm`, `mkdir`, `cp`,
`cpy`, `mv`) run over the tree. Nothing reaches a shell, and no script of the package runs as code. The
adapter is exported from `@drupflare/buildsmith/npm`.

```ts no-check
import { runBuildScript } from '@drupflare/buildsmith/npm';

const result = await runBuildScript({
	scripts: packageJson.scripts,
	project: { entries, read, dir: 'web/app/themes/site' },
	host,
	bundler: { rolldown },
	tailwind: { compile },
	css: { transform },
	parse: (source, lang) => parseAst(source, { lang })
});

result.status; // 'ok', 'failed' or 'unknown'
result.tasks; // what ran, what did not, and why
result.changed; // tree paths added, replaced and removed
result.entries; // the tree after the script
```

`project.dir` is the directory the script runs in, relative to the tree root. Every path in the script is
relative to it. `entries` and `read` describe the whole tree, as the [Vite Themes](vite.md) adapter expects.

## Commands

| Command                             | What runs                                                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `vite build`                        | `--config`, `--mode`, `--base` and `--outDir`, read with `readViteConfig` and built with `buildVite` |
| `rm`                                | `-r`, `-R`, `-f` and their long forms. A directory needs `-r`. `-f` ignores a missing path           |
| `rimraf`                            | Removes paths and directories. Takes no flags. Missing paths are not an error                        |
| `mkdir`                             | `-p` creates parents. A tree stores files only, so `mkdir` records no entry                          |
| `cp`                                | `-r`, `-R`, `-a` and `-f`. Copies files and directories into a directory or to a new path            |
| `cpy`                               | Copies files that match a pattern. `--flat` drops the directories between the pattern and the file   |
| `mv`                                | Moves files and directories. Takes `-f`                                                              |
| `npm`, `yarn`, `pnpm`, `bun run x`  | Expands script `x` in place. The `pre` and `post` hooks of `x` run only under npm                    |
| `cross-env` and `NAME=value` prefix | Set environment variables for the commands that follow                                               |

A command outside this list is refused. Its result is `unsupported`, with the text of the command and the
reason. Flags that a listed command does not model are refused the same way.

### Shell syntax

The runner reads `&&`, `;` and newlines as separators, and it respects quotes. Pipes, redirects, `||`,
background `&`, subshells, command substitution, `$` expansion, backslashes and `#` comments make their
command unsupported. Quoted text is literal, so `"a && b"` stays one argument.

### Paths

Paths are relative to `project.dir`. A path that is absolute, contains `..`, names `.` or the project
directory itself, or enters `.git` is refused. A trailing slash is allowed.

Globs follow the shell for `rm`, `cp` and `mv`: `*` and `?` match within one segment, and a quoted pattern
is a literal path. `rimraf` and `cpy` expand their own patterns, so a quoted pattern still matches. Both
accept `**` as a whole segment, except as the last segment. Names that begin with a dot are matched only
by a literal dot.

## Results

`status` is the outcome of the command chain: `ok` when the last command that ran succeeded, `failed`
when it failed, and `unknown` when it was unsupported.

Each entry in `tasks` has a `status`:

- `ok` and `failed` for commands that ran.
- `unsupported` for a refused command.
- `skipped` for a command that did not run because an earlier command in its `&&` chain failed or was
  unsupported.

A command after `;` runs whether or not the commands before it succeeded. This matches the shell.

`changed` lists tree paths. A path is `added` when the run created it, `replaced` when the run wrote over a
path that already existed, and `removed` when the run deleted it. `entries` holds the final tree, sorted by
path.

Each task emits a `BuildEvent` through `onEvent`. Vite output events pass through unchanged.

## Vite

`vite build` reads the config with `readViteConfig`, which accepts a `file` option for `--config`. The
`--mode` flag defaults to `production`. `--base` and `--outDir` replace the values the config sets.

Before the new files are written, the output directory is emptied, as Vite does when the directory is inside
the root. Files in the output directory that the build does not write are removed. The reader does not read
`build.emptyOutDir`, so a config that sets it to `false` still gets an emptied output directory.

Environment values from `cross-env` or a `NAME=value` prefix reach the config as `process.env`. Nothing
else from the environment is read.

## File commands

File commands work on the tree's entries and their blobs. They never touch the host's file system. Each
command checks all of its operands before it changes the tree. A failed command changes nothing, where a
shell might have finished part of the work before it failed. A failed command in an `&&` chain ends the
chain, and the tree keeps the changes of the commands that succeeded before it.

A tree holds files only. A directory exists for the rest of the run once `mkdir` or a copy creates it, so a
later `mv` or `cp` into it works. Empty directories are not stored in the result.
