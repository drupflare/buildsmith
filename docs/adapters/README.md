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
| [Add Packages](add-packages.md)          | `@drupflare/buildsmith/cms/drupal`       | A site's `composer.json` and `composer.lock`, and a host  |
| [PHP Runner](php.md)                     | `@drupflare/buildsmith/php`              | A PHP interpreter                                         |
| [Drupal](drupal.md)                      | `@drupflare/buildsmith/cms/drupal`       | A prepared tree and a PHP runner                          |
| [Split Installs](split-install.md)       | `@drupflare/buildsmith/cms/drupal`       | A module tree, a primary object and helper objects        |
| [npm](npm.md)                            | `@drupflare/buildsmith/npm`              | A `package-lock.json` or `bun.lock`, and a registry       |
| [Build Script](build-script.md)          | `@drupflare/buildsmith/npm`              | A package's `scripts` object and a tree, and a bundler    |
| [Persistent Hosts](hosts.md)             | `/hosts/node`, `/hosts/cloudflare`       | A directory, an R2 bucket or Durable Object storage       |
| [Reuse](reuse.md)                        | `@drupflare/buildsmith/composer`         | A store for the records of earlier installs               |
| [Libraries](libraries.md)                | `@drupflare/buildsmith/libraries`        | A tree that refers to frontend files it does not hold     |
| [Compression](compression.md)            | `@drupflare/buildsmith/storage`          | A blob store and a compression policy                     |
| [Drupal Projects](projects.md)           | `@drupflare/buildsmith/cms/drupal`       | A stock profile name, or a repository to build from       |
| [Working Copies](worktree.md)            | `@drupflare/buildsmith/hosts/node`       | Node or Bun and a directory                               |
| [Vite Themes](vite.md)                   | `@drupflare/buildsmith/vite`             | A theme tree, a parser and a Rolldown bundler             |
| [Isolate Runner](isolate.md)             | `@drupflare/buildsmith/hosts/isolate`    | A Worker Loader binding, or Node 25+ for the local loader |
| [WordPress](wordpress.md)                | `@drupflare/buildsmith/cms/wordpress`    | A PHP runner for the install step                         |
| [Joomla](joomla.md)                      | `@drupflare/buildsmith/cms/joomla`       | A PHP runner with mysqli, and a MySQL database            |
| [Detection](detect.md)                   | `@drupflare/buildsmith/project`          | A stored tree, or a zip or tar archive of a site          |
| [Bake](bake.md)                          | `@drupflare/buildsmith/bake`, `/cms/*`   | A pinned tree, and a PHP runner for the site bake         |
| [Repair](../repair.md)                   | `@drupflare/buildsmith/repair`           | A stored tree and a host that reads its blobs             |
| [Migrate](../migrate.md)                 | `@drupflare/buildsmith/migrate`          | A transport to the source host that refuses writes        |

The storage functions every adapter uses live in `@drupflare/buildsmith/storage`. The
[Memory Host](memory-host.md) page covers them.
