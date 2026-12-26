# Adapters

Each adapter is one part of the package with its own import path. [Getting Started](../getting-started.md)
uses the memory host, the git reader and the Composer installer together.

| Adapter                                  | Import                                   | Needs                                                     |
| ---------------------------------------- | ---------------------------------------- | --------------------------------------------------------- |
| [Memory Host](memory-host.md)            | `@drupflare/buildsmith/hosts/memory`     | Nothing. Blobs and trees stay in memory                   |
| [Git over HTTP](git-http.md)             | `@drupflare/buildsmith/git`              | A `fetch` that reaches the remote                         |
| [Composer](composer.md)                  | `@drupflare/buildsmith/composer`         | A parsed `composer.lock` and the root `composer.json`     |
| [Archives](archives.md)                  | `@drupflare/buildsmith/archive`          | Archive bytes and a budget for the limits                 |
| [Database Dumps](database.md)            | `@drupflare/buildsmith/db`               | A dump as text or bytes, and the dialect it is written in |
| [Git Edits](git-edits.md)                | `@drupflare/buildsmith/git`              | A branch to write and an author for the commit            |
| [Git Providers](git-providers.md)        | `@drupflare/buildsmith/git`              | Forge credentials with write access                       |
| [Repositories](repositories.md)          | `@drupflare/buildsmith/composer`         | A `fetch` that reaches the registry                       |
| [Solver](solver.md)                      | `@drupflare/buildsmith/composer`         | Repositories and the target's platform versions           |
| [Make and Patches](make-and-patches.md)  | `@drupflare/buildsmith/make`, `/patches` | Make text or patch declarations read by the caller        |
| [Composer Projects](composer-project.md) | `@drupflare/buildsmith/composer`         | A root `composer.json` and a lock, or a resolver          |
| [PHP Runner](php.md)                     | `@drupflare/buildsmith/php`              | A PHP interpreter                                         |
| [Drupal](drupal.md)                      | `@drupflare/buildsmith/cms/drupal`       | A prepared tree and a PHP runner                          |
| [npm](npm.md)                            | `@drupflare/buildsmith/npm`              | A `package-lock.json` or `bun.lock`, and a registry       |
| [Persistent Hosts](hosts.md)             | `/hosts/node`, `/hosts/cloudflare`       | A directory, an R2 bucket or Durable Object storage       |
| [Reuse](reuse.md)                        | `@drupflare/buildsmith/composer`         | A store for the records of earlier installs               |
| [Libraries](libraries.md)                | `@drupflare/buildsmith/libraries`        | A tree that refers to frontend files it does not hold     |
| [Compression](compression.md)            | `@drupflare/buildsmith/storage`          | A blob store and a compression policy                     |
| [Drupal Projects](projects.md)           | `@drupflare/buildsmith/cms/drupal`       | A stock profile name, or a repository to build from       |
| [Working Copies](worktree.md)            | `@drupflare/buildsmith/hosts/node`       | Node or Bun and a directory                               |
| [WordPress](wordpress.md)                | `@drupflare/buildsmith/cms/wordpress`    | A PHP runner for the install step                         |
| [Joomla](joomla.md)                      | `@drupflare/buildsmith/cms/joomla`       | A PHP runner with mysqli, and a MySQL database            |
| [Detection](detect.md)                   | `@drupflare/buildsmith/project`          | A stored tree, or a zip or tar archive of a site          |

The storage functions every adapter uses live in `@drupflare/buildsmith/storage`. The
[Memory Host](memory-host.md) page covers them.
