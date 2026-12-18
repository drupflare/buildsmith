# Adapters

Each adapter is one part of the package with its own import path. [Getting Started](../getting-started.md)
uses the memory host, the git reader and the Composer installer together.

| Adapter                                 | Import                                   | Needs                                                 |
| --------------------------------------- | ---------------------------------------- | ----------------------------------------------------- |
| [Memory Host](memory-host.md)           | `@drupflare/buildsmith/hosts/memory`     | Nothing. Blobs and trees stay in memory               |
| [Git over HTTP](git-http.md)            | `@drupflare/buildsmith/git`              | A `fetch` that reaches the remote                     |
| [Composer](composer.md)                 | `@drupflare/buildsmith/composer`         | A parsed `composer.lock` and the root `composer.json` |
| [Archives](archives.md)                 | `@drupflare/buildsmith/archive`          | Archive bytes and a budget for the limits             |
| [Git Edits](git-edits.md)               | `@drupflare/buildsmith/git`              | A branch to write and an author for the commit        |
| [Git Providers](git-providers.md)       | `@drupflare/buildsmith/git`              | Forge credentials with write access                   |
| [Repositories](repositories.md)         | `@drupflare/buildsmith/composer`         | A `fetch` that reaches the registry                   |
| [Solver](solver.md)                     | `@drupflare/buildsmith/composer`         | Repositories and the target's platform versions       |
| [Make and Patches](make-and-patches.md) | `@drupflare/buildsmith/make`, `/patches` | Make text or patch declarations read by the caller    |
| [Provision](provision.md)               | `@drupflare/buildsmith/provision`        | A prepared tree and a PHP interpreter                 |
| [npm](npm.md)                           | `@drupflare/buildsmith/npm`              | A `package-lock.json` or `bun.lock`, and a registry   |

The storage functions every adapter uses live in `@drupflare/buildsmith/storage`. The
[Memory Host](memory-host.md) page covers them.
