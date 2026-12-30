<div style="display: flex; align-items: center; flex-direction: column;" align="center">
    <img align="center" style="align-self: center; max-width: 256px" src="./docs/buildsmith.webp" width="30%" alt="" />
    <h1 style="text-align: center;">Buildsmith</h1>
    <p style="text-align: center;">Dependency resolution and Artifact management for Cloudflare Workers</p>
    <div align="center">
        <img src="https://img.shields.io/github/v/release/drupflare/buildsmith">
        <img src="https://img.shields.io/github/downloads/drupflare/buildsmith/total">
        <img src="https://img.shields.io/github/license/drupflare/buildsmith">
        <img src="https://img.shields.io/github/stars/drupflare/buildsmith?style=flat">
        <img src="https://img.shields.io/github/commit-activity/t/drupflare/buildsmith?color=violet">
    </div>
</div>

---

Buildsmith turns a git remote or a `composer.lock` into a tree of files with a digest. It runs
wherever `fetch` runs: a Worker, Node, Bun, or a test. It spawns no process and needs no `git`,
`composer` or `drush` binary.

- **Fetches only what you ask for.** One commit over smart HTTP, filtered to the paths you name.
  Blobs stream straight into storage.
- **Installs from the lock.** Each package archive is fetched once, verified against its digest, and
  extracted to the path Composer would choose. Patches apply as part of the install.
- **Generates the Composer files.** `autoload.php`, `installed.json`, `installed.php` and the
  platform check match Composer's output.
- **Runs under a budget.** Memory, transfer, requests and expanded size are numbers you set. A job
  that passes one stops with a typed error.
- **Stays inside the tree.** Links, paths and archives that would write outside it are refused.

## Install

```sh
bun add @drupflare/buildsmith
```

Each part has its own import path: `@drupflare/buildsmith/core`, `/git`, `/composer`, `/archive`,
`/storage` and `/hosts/memory`.

## Quick Start

Fetch the files under `src/core` from a repository:

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { fetchTree } from '@drupflare/buildsmith/git';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget());

const tree = await fetchTree({
	remote: 'https://github.com/drupflare/buildsmith.git',
	ref: 'master',
	host,
	meter,
	paths: ['src/core']
});

console.log(
	tree.commit,
	tree.manifest.entries.map((entry) => entry.path)
);
```

[Getting Started](docs/getting-started.md) continues with a Composer install.

## Parts

| Part                                                           | Import                                   | Does                                                                   |
| -------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------- |
| [Git over HTTP](docs/adapters/git/http.md)                     | `@drupflare/buildsmith/git`              | Reads one commit and its tree from a remote                            |
| [Composer](docs/adapters/composer/composer.md)                 | `@drupflare/buildsmith/composer`         | Installs a lock and generates the `vendor/` files                      |
| [Archives](docs/adapters/site/archives.md)                     | `@drupflare/buildsmith/archive`          | Reads zip and gzip, applies unified diffs                              |
| [Memory Host](docs/adapters/hosts/memory.md)                   | `@drupflare/buildsmith/hosts/memory`     | Holds blobs and trees in memory                                        |
| [Git Edits](docs/adapters/git/edits.md)                        | `@drupflare/buildsmith/git`              | Commits file changes to a branch and pushes them                       |
| [Git Providers](docs/adapters/git/providers.md)                | `@drupflare/buildsmith/git`              | Writes commits through GitHub, GitLab, Artifacts or any https remote   |
| [Repositories](docs/adapters/composer/repositories.md)         | `@drupflare/buildsmith/composer`         | Reads Composer, Packagist, path and VCS package sources                |
| [Solver](docs/adapters/composer/solver.md)                     | `@drupflare/buildsmith/composer`         | Picks package versions, relaxes blocking requirements, writes the lock |
| [Make and Patches](docs/adapters/composer/make-and-patches.md) | `@drupflare/buildsmith/make`, `/patches` | Repairs and reads Drush Make files and patch declarations              |
| [PHP Runner](docs/adapters/build/php.md)                       | `@drupflare/buildsmith/php`              | Runs the install scripts of every CMS in resumable slices              |
| [Drupal](docs/adapters/cms/drupal.md)                          | `@drupflare/buildsmith/cms/drupal`       | Installs, updates and bundles a Drupal site                            |
| [WordPress](docs/adapters/cms/wordpress.md)                    | `@drupflare/buildsmith/cms/wordpress`    | Installs WordPress with its plugins and theme                          |
| [Joomla](docs/adapters/cms/joomla.md)                          | `@drupflare/buildsmith/cms/joomla`       | Installs Joomla and its extensions                                     |
| [npm](docs/adapters/build/npm.md)                              | `@drupflare/buildsmith/npm`              | Installs a package-lock or bun.lock, and resolves a package.json       |
| [Configuration](docs/configuration.md)                         | `@drupflare/buildsmith/core`             | Budgets, policy and host                                               |
| [Plan and Receipt](docs/plan-and-receipt.md)                   | `@drupflare/buildsmith/core`             | Sealed plans and job receipts                                          |

## Documentation

Guides and the API reference live at [buildsmith.drupflare.com/docs](https://buildsmith.drupflare.com/docs/).
[Security](docs/security.md) lists every check and the error each one raises.

## Development

```sh
bun install
bun run typecheck
bun run test
bun run docs:site && bun run docs:build && bun run docs:check
```

## License

AGPL-3.0-only. See [LICENSE](https://github.com/drupflare/buildsmith/blob/master/LICENSE).
