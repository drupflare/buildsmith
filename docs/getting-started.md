# Getting Started

This guide fetches a project from a git remote, then installs the Composer packages its
`composer.lock` names. Both steps run in memory with the global `fetch`, so they work in a Worker,
Node, Bun or a test.

## Install

```sh
bun add @drupflare/buildsmith
```

Each part imports from its own path:

| Import                               | Gives you                                               |
| ------------------------------------ | ------------------------------------------------------- |
| `@drupflare/buildsmith/core`         | Budgets, policy and error types                         |
| `@drupflare/buildsmith/git`          | `fetchTree`                                             |
| `@drupflare/buildsmith/composer`     | `parseLock`, `installLock` and the `vendor/` generators |
| `@drupflare/buildsmith/storage`      | `readBytes` and the blob and tree stores                |
| `@drupflare/buildsmith/hosts/memory` | `createMemoryHost`                                      |

## Fetch a Tree

`fetchTree` asks the remote for one commit, stores each file's bytes in the host's blob store, and
returns the commit with a manifest of its files. Every request counts against the budget.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { fetchTree } from '@drupflare/buildsmith/git';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));

const tree = await fetchTree({
	remote: 'https://github.com/drupflare/buildsmith.git',
	ref: 'master',
	host,
	meter
});

console.log(tree.commit, tree.manifest.entries.length);
```

`ref` takes a branch, a tag, `HEAD` or a full 40-character commit ID. Pass `paths` to keep only the
files under the directories you list. Blobs outside them are never stored.

## Install a Lock

`installLock` takes a parsed `composer.lock`, the root `composer.json`, a host, a meter and a
policy. It downloads each package archive over https, checks the digest, extracts the files to
their install paths and applies any patches. The result holds the finished tree.

This example reads both files from a fetched project. Point `remote` and `ref` at a repository that
has a `composer.lock` and `composer.json` at its root.

```ts
import { BudgetMeter, defaultBudget, type Policy } from '@drupflare/buildsmith/core';
import { installLock, parseLock } from '@drupflare/buildsmith/composer';
import { fetchTree } from '@drupflare/buildsmith/git';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { readBytes } from '@drupflare/buildsmith/storage';

const remote = 'https://git.example.com/your/project.git';
const ref = 'main';

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));
const tree = await fetchTree({ remote, ref, host, meter });

async function fileText(path: string): Promise<string> {
	const entry = tree.manifest.entries.find((candidate) => candidate.path === path);
	const bytes = entry?.digest ? await readBytes(host.blobs, entry.digest) : null;
	if (!bytes) throw new Error(`${path} is not in the tree`);
	return new TextDecoder().decode(bytes);
}

const policy: Policy = {
	lock: 'frozen',
	objective: 'latency',
	compression: { mode: 'auto' },
	trustScope: 'getting-started',
	budget: meter.budget
};

const result = await installLock({
	lock: parseLock(await fileText('composer.lock')),
	composerJson: JSON.parse(await fileText('composer.json')) as Record<string, unknown>,
	host,
	meter,
	policy
});

console.log(result.selected.map((pkg) => `${pkg.name} ${pkg.version}`));
```

`lock: 'frozen'` installs exactly what the lock says and requires a `sha256` on every patch. Pass
`dev: true` to include `packages-dev`. The result also lists packages that install no files
(`skipped`), plugins that need PHP at install time (`requiresExecution`), and the outcome of each
patch (`patches`).

## Write the Vendor Files

An install produces the package files. The `vendor/composer/` files that make them loadable come
from the generators on the [Composer](adapters/composer/composer.md) page: `generateAutoload`,
`generateInstalled` and `generatePlatformCheck`. Each returns file text for you to add to the tree.

To prepare a whole project in one call, `prepareProject` installs the lock and writes these files.
It is described on the [Composer Projects](adapters/composer/project.md) page.

## Next Steps

- [Configuration](configuration.md) covers budgets, policy and hosts.
- [Solver](adapters/composer/solver.md) picks package versions when a project has no lock yet.
- [Git Edits](adapters/git/edits.md) commits file changes to a branch.
- [Security](security.md) lists what each check refuses and the error it raises.
- [Adapters](adapters/README.md) has one page per part of the package.
