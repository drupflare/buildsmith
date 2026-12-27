# Isolate Runner

`createIsolateRunner` runs a project's own JavaScript as a `javascript` `run-module` job. It bundles the entry with the tree's imports, starts one isolate per job, calls the export the job names, and returns the files the export wrote under `out`.

```ts
import { rolldown } from 'rolldown';
import type { Bundler } from '@drupflare/buildsmith/vite';
import { createIsolateRunner } from '@drupflare/buildsmith/hosts/isolate';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { createLocalLoader } from '@drupflare/buildsmith/hosts/node/local-loader';

const host = createMemoryHost();
const runner = createIsolateRunner({
	loader: createLocalLoader(),
	host,
	bundler: { rolldown } as unknown as Bundler,
	compatibilityDate: '2026-08-01'
});
```

## Job input

- `input.entry`: the tree path of the module to run.
- `input.export`: the name of the export to call. It must be a JavaScript identifier. Leave it out to call `default`.
- `input.env`: string values the export receives in `env`. Secrets from the job go there too.
- `mount: 'all'`: make every tree file readable under `root`. The default mount skips files that a build does not need.

The export is called with `{ root, out, env }`. A function that takes no arguments also runs; it simply ignores them.

## Loaders

| Loader                | Where it runs                                  | Who uses it          |
| --------------------- | ---------------------------------------------- | -------------------- |
| Worker Loader binding | `env.LOADER` in a Worker                       | The Dashboard        |
| `createLocalLoader()` | A child `node` process on the caller's machine | drangler, local runs |

Both loaders take the same code shape and return the same reply.

## Limits

The runner sets `globalOutbound: null` on every isolate, so the isolate has no outbound network. The loaders enforce that differently:

- **Worker Loader:** the platform enforces the network, memory and CPU limits.
- **Local loader:** Node's `--permission` model denies sockets only on Node 25 or newer, so the local loader needs Node 25 or newer and refuses to start an isolate on an older Node. Bun ignores `--permission`, so under Bun the child runs on the `node` found on PATH. It does not limit memory or threads, and `cpuMs` is a wall-clock kill, not a CPU budget. The child gets an empty environment and can read and write only its own temp directory.

## Files

The tree reads back under `/bundle`, and that directory is read-only in a Worker. `/tmp` is writable. Files the export writes under `out` come back as the job's outputs, and with `keepWrites` they are written over the tree.

The export runs on a writable copy of the mounted files, under `/tmp/work`, and gets that copy as `root`. A script can therefore write beside its inputs, such as a manifest next to the file that builds it. With `keepWrites`, `writes` reports the copy's new and changed files, and a tree file the script deleted from the copy as `null`. Symlinks in the copy are never followed or returned, and a path that leaves the copy is ignored. The host checks every returned path again.

## Progress

The runner emits `BuildEvent`s through `onEvent`: an info line for loading modules, one for running the plugin and one for writing outputs, with `sub` bars for the module and output counts. A failed job ends with one error line that gives the reason and no file contents.
