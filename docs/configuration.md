# Configuration

Every job takes a policy and a host. The **policy** sets the limits and rules for the job. The
**host** supplies `fetch`, storage and credentials. The **target** names the platform a plan is
built for.

## Budget

A `Budget` sets the hard limits for one job. A `BudgetMeter` counts spending against it and throws
`BudgetExhausted` at the first stage that would pass a limit.

`defaultBudget(objective)` returns the defaults for one objective: `latency` (the default),
`capacity` or `economy`.

| Field                  | What it limits                            | latency  | capacity | economy  |
| ---------------------- | ----------------------------------------- | -------- | -------- | -------- |
| `maxMemoryBytes`       | Memory a stage may hold at once           | 512 MiB  | 256 MiB  | 384 MiB  |
| `maxTransferBytes`     | Bytes read from remotes                   | 2048 MiB | 2048 MiB | 1024 MiB |
| `maxExpandedBytes`     | Bytes written out of archives and packs   | 4096 MiB | 4096 MiB | 4096 MiB |
| `maxRequests`          | HTTP requests to remotes                  | 5000     | 5000     | 2500     |
| `maxFiles`             | Files extracted or read from packs        | 100000   | 100000   | 100000   |
| `maxDecisions`         | Candidate versions the solver tries       | 20000    | 20000    | 20000    |
| `maxConcurrentFetches` | Tasks the scheduler runs at once          | 6        | 2        | 4        |
| `deadlineMs`           | Wall-clock time from the start of the job | none     | none     | none     |

Memory is reserved before it is used. A stage reserves the buffer it is about to hold, and a
reservation past `maxMemoryBytes` fails before the allocation happens.

`deadlineMs` is checked each time the scheduler starts a task. A job past its deadline starts no
new task and fails with `BudgetExhausted`. A task already running finishes.

`maxDecisions` counts the candidate versions the solver tries, and the solver enforces it. A solve
that passes it fails with `BudgetExhausted`.

For a git fetch, `maxTransferBytes` counts every response byte as it is read from the remote.
`fetchTree` takes two more limits that are not budget fields: `maxObjectBytes` and `baseCacheBytes`.
[Git over HTTP](adapters/git-http.md) describes both.

Copy the defaults and override the field you want to change:

```ts
import { defaultBudget, type Budget } from '@drupflare/buildsmith/core';

const budget: Budget = { ...defaultBudget('capacity'), maxMemoryBytes: 8 * 1024 * 1024 };
```

## Policy

A `Policy` holds the rules a job runs under. It is sealed into the plan's digest, so changing a
field changes the digest.

| Field                   | Values                                     | Effect                                                                              |
| ----------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------- |
| `budget`                | A `Budget`                                 | The limits for the job                                                              |
| `objective`             | `latency`, `capacity` or `economy`         | Selects the default budget through `defaultBudget`                                  |
| `lock`                  | `frozen`, `prefer` or `refresh`            | `frozen` installs exactly what the lock says and requires a `sha256` on every patch |
| `patches.mode`          | `apply` (default) or `skip`                | `skip` leaves every patch unapplied                                                 |
| `patches.onFailure`     | `exit` (default) or `tolerate`             | `exit` stops with `Conflict`. `tolerate` records the failure and continues          |
| `patches.skipPackages`  | Package names                              | Leaves these packages unpatched                                                     |
| `patches.maxPerPackage` | Default 32                                 | Patches allowed for one package                                                     |
| `patches.maxTotal`      | Default 500                                | Patches allowed in one build                                                        |
| `compression`           | `{ mode: 'auto' \| 'none' \| 'required' }` | Recorded with the plan                                                              |
| `trustScope`            | A label                                    | Recorded with the plan                                                              |

Leave `patches` out to apply every patch and stop at the first one that fails.

## Target

A `Target` names the platform a plan is built for: `os`, `arch`, an optional `abi`, a `runtime`
with a name and version, an optional `cms` (`drupal`, `wordpress` or `joomla`, with a version), and
optional `features`. A plan carries its target so the same request on a different platform gives a
different digest.

## Host

A `Host` is the set of functions and stores a job uses. `createMemoryHost` builds one that keeps
everything in memory.

| Field         | Default from `createMemoryHost`       | Used for                         |
| ------------- | ------------------------------------- | -------------------------------- |
| `fetch`       | The global `fetch`, bound for Workers | Git and archive downloads        |
| `blobs`       | An in-memory blob store               | Every file the job stores        |
| `trees`       | An in-memory tree store               | Tree manifests                   |
| `credentials` | Returns no credential                 | Remotes that need authentication |

Credentials are requested per host and purpose when a request needs one. A remote that answers
401 or 403 raises `AuthRequired`.

## Related Pages

[Security](security.md) lists the checks that run against each limit and remote.
[Plan and Receipt](plan-and-receipt.md) shows how a policy becomes part of a plan's digest.
