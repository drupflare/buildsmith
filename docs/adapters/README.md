# Adapters

Each adapter is one part of the package with its own import path. [Getting Started](../getting-started.md)
uses the memory host, the git reader and the Composer installer together.

| Adapter                       | Import                               | Needs                                                 |
| ----------------------------- | ------------------------------------ | ----------------------------------------------------- |
| [Memory Host](memory-host.md) | `@drupflare/buildsmith/hosts/memory` | Nothing. Blobs and trees stay in memory               |
| [Git over HTTP](git-http.md)  | `@drupflare/buildsmith/git`          | A `fetch` that reaches the remote                     |
| [Composer](composer.md)       | `@drupflare/buildsmith/composer`     | A parsed `composer.lock` and the root `composer.json` |
| [Archives](archives.md)       | `@drupflare/buildsmith/archive`      | Archive bytes and a budget for the limits             |

The storage functions every adapter uses live in `@drupflare/buildsmith/storage`. The
[Memory Host](memory-host.md) page covers them.
