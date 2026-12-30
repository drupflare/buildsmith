# Plan and Receipt

A **plan** describes a job as data: the request, the target, the policy, the pinned inputs and the
tasks. It carries a digest, so two parties can check they are talking about the same job. A
**receipt** records how a job ended.

## Canonical JSON

`canonicalJson` encodes a value so equal values always give equal bytes:

- object keys are sorted by UTF-16 code unit
- there is no whitespace
- properties whose value is `undefined` are left out, and an `undefined` array element becomes `null`
- a non-finite number, function, symbol or bigint throws `TypeError`

`canonicalDigest` hashes those bytes with SHA-256. A digest is written as the algorithm, a colon and
lowercase hex, such as `sha256:` followed by 64 digits. `parseDigest` accepts `sha1:` with 40 digits
and `sha256:` with 64.

## Seal a Plan

`sealPlan` takes a plan without `schema` and `digest`, sets `schema` to the current plan schema (1),
and sets `digest` to the canonical digest of everything else. `verifyPlan` removes `digest`, hashes
the rest, and returns whether it matches.

```ts
import { defaultBudget, sealPlan, verifyPlan, type Plan } from '@drupflare/buildsmith/core';

const target = { os: 'linux', arch: 'x64', runtime: { name: 'workerd', version: '1' } };

const plan: Plan = sealPlan({
	request: {
		kind: 'source',
		source: {
			kind: 'git',
			remote: 'https://github.com/drupflare/buildsmith.git',
			ref: 'master'
		},
		target
	},
	target,
	policy: {
		lock: 'prefer',
		objective: 'latency',
		compression: { mode: 'none' },
		trustScope: 'example',
		budget: defaultBudget('latency')
	},
	pins: {},
	tasks: [],
	requires: [],
	estimate: { bytes: 0, requests: 0, tasks: 0 }
});

console.log(plan.digest, verifyPlan(plan));
```

The policy is part of the digest. Changing a budget or a patch rule gives a different plan.

Every plan field is plain data. The types have no place for a secret, a closure or a local path.

## Requests

A plan has one request, of one of five kinds:

| Kind        | Describes                                                             |
| ----------- | --------------------------------------------------------------------- |
| `source`    | A git remote, an archive or a tree to read                            |
| `package`   | A Composer, npm, Bun, pip, Cargo or Ruby manifest and lock to install |
| `provision` | A CMS source with a profile to set up                                 |
| `edit`      | File writes, deletes, moves and mode changes on a pinned commit       |
| `export`    | A tree digest and an output format                                    |

## Receipts

A `Receipt` records one job. It holds:

- the plan digest and the outcome
- the assurance level reached
- the stage and serialized error, if the job failed
- the version constraints requested and the ones applied, with each relaxation
- the packages selected, with their provenance
- the tree and bundle digests
- execution results, reuse counts and timings
- the state of each output and the steps still owed

`OutcomeKind` is one of `complete`, `blocked`, `failed`, `cancelled`, `checkpointed` or `conflict`.
`Assurance` rises through `prepared`, `initialized`, `verified` and `deployed`, and each level
includes the ones before it.

A `BuildEvent` is one progress message. `createEventSink` numbers each event in a job, counting up
by one, and delivers it to a callback.

| Field      | Meaning                                                                                   |
| ---------- | ----------------------------------------------------------------------------------------- |
| `task`     | The `id` of the task in `plan.tasks`                                                      |
| `stage`    | The step within it, such as `fetch`, `extract` or `execute`                               |
| `severity` | `debug`, `info`, `warn` or `error`                                                        |
| `message`  | One log line, such as `- Downloading vendor/name (1.0.0)`                                 |
| `progress` | The fraction of the whole job, 0 to 1. It never goes down                                 |
| `step`     | `{ done, total }`, on events that count something, such as packages in a Composer install |
| `sub`      | `{ key, label, done, total, unit }`, the progress of one thing inside the task            |

A `sub` event has severity `debug`, so keep debug events if you draw it. Draw one bar for each
`key`: a later event with the same key replaces the earlier one. `download` counts bytes and `unpack`
counts files. Their `total` is unknown until the last event of the key, where `done` equals it, so
show a count until then. A PHP install also sends one event each time the interpreter pauses, so a
long installer step is not silent.

For a progress bar, draw one row for each entry of `plan.tasks` and fill the bar from `progress`.
The engine weights each task by its usual share of a build's wall time, so the fraction is an
estimate. A PHP install moves `progress` only when the interpreter slices it (see
[PHP](adapters/build/php.md)); otherwise it holds still until the call returns.

## Errors

Every failure is a `BuildsmithError` with one of ten codes: `UnsupportedFeature`, `Unsatisfiable`,
`LockMismatch`, `BudgetExhausted`, `ExecutionRequired`, `IntegrityMismatch`, `AuthRequired`,
`Conflict`, `PolicyDenied` and `NetworkFailure`. [Security](security.md) gives what raises each one
and whether a retry can succeed. A receipt stores the error as a `SerializedError`, which has the
same fields without the cause.

## Make a Plan

`plan` turns a request into a sealed plan. It pins each mutable reference to the identity it names
at that moment: a Git branch or tag becomes a commit ID, and an archive without an integrity value
is fetched once and stored under its digest. It then lists the tasks, one per step, with the stage
each step belongs to. Planning the same request against the same remote gives the same digest.

| Request     | Tasks                                                                                |
| ----------- | ------------------------------------------------------------------------------------ |
| `source`    | one fetch for a Git remote; a fetch and an extract for an archive; a load for a tree |
| `package`   | one install for a composer, npm or bun lock                                          |
| `provision` | the steps of the CMS named in `cms.name`, listed below                               |
| `edit`      | one commit on the branch named in the request                                        |
| `export`    | one DFTB1 bundle                                                                     |

Each CMS plans its own `provision` steps:

| `cms.name`  | Tasks                                                        | `input` besides `site.name`                           |
| ----------- | ------------------------------------------------------------ | ----------------------------------------------------- |
| `drupal`    | the source or project, a Composer prepare, the install       | `modules`, `postInstall`, `project`                   |
| `wordpress` | a prepare of core and packages, then install and activation  | `site.origin`, `packages`, `catalog`, `theme`, `core` |
| `joomla`    | a fetch of the release, then the install with its extensions | `site.adminEmail`, `extensions`                       |

WordPress and Joomla take no `source`: a repository is a `git` entry in `packages` or
`extensions`.

A `package` request for pip, Cargo or Ruby plans no tasks. Running it gives a `blocked` receipt.

The estimate counts tasks and the requests the fetch tasks make. The engine does not know transfer
sizes at plan time, so `bytes` is zero.

An `edit` request names the `branch` to commit to and the `author`, an object with `name` and
`email`. A `provision` request takes `input.site.name`, and an `export` request takes the entry
ID, the source commit, the PHP version, the build time and the paths of the database and the files
directory.

## Run a Plan

`run` checks the plan digest and executes the tasks in order. It returns a receipt. A failed job is a
receipt with an outcome and an error, never a thrown exception.

| Outcome        | Meaning                                                                              |
| -------------- | ------------------------------------------------------------------------------------ |
| `complete`     | Every task finished.                                                                 |
| `blocked`      | The host lacks a capability, the request is unsupported, or a credential is missing. |
| `conflict`     | The branch moved or a checkpoint belongs to another plan.                            |
| `failed`       | A task failed, or the plan digest does not match its content.                        |
| `checkpointed` | The run was aborted and the finished tasks were saved.                               |
| `cancelled`    | The run was aborted and no checkpoint store was given.                               |

`run` takes the host and optional `RunOptions`. `onEvent` receives a line of log text for each task
start and finish, each download, extraction and patch a Composer install makes, each installer task
and module of a sliced Drupal install, and each warning or failure. Lines are `info` events and none
is dropped. Only `debug` events coalesce.

`onEvent` may return a promise, such as a database write or a stream write. `run` awaits it before
each task starts, because a task that runs PHP in a Worker blocks the thread until it finishes. A
rejection is ignored, so a failed progress write does not fail the build.

### Checkpoints and resume

With `host.checkpoint`, `run` saves the outputs of each finished task under the plan digest. A later
run of the same plan skips those tasks, and `reuse.tasksSkipped` counts them. A resumed run reports
`selected`, `relaxations` and `execution` only for the tasks it ran.

### Host capabilities

Optional host fields extend what a plan can do:

- `runner` runs the install scripts. Without a runner that lists the CMS's operation for `php`, a
  `provision` plan stops with a `blocked` receipt. The receipt's `error.detail.capability` names the
  missing operation, and its `tree` holds the prepared tree. A later run with a runner continues
  from that tree.
- `tokenize` scans PHP classes for a composer install, in place of the built-in tokenizer.
- `exporter` writes the database dump for an `export` request.
- `adminPassword` is the password a provisioned site's administrator gets. Without it one is
  generated.
- `database` is the MySQL or MariaDB database a Joomla install writes to.
- `drupalDatabase` installs Drupal with a driver other than core sqlite. The install then writes no
  database file, so there is nothing to export.

`adminPassword` and `database` are read from the host, so neither is written into a plan or a
receipt.

```ts
import { plan, run } from '@drupflare/buildsmith/engine';
import { defaultBudget } from '@drupflare/buildsmith/core';
import type { Policy, Target } from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost();
const target: Target = { os: 'linux', arch: 'x64', runtime: { name: 'php', version: '8.3.0' } };
const policy: Policy = {
	lock: 'prefer',
	objective: 'latency',
	compression: { mode: 'none' },
	trustScope: 'example',
	budget: defaultBudget('latency')
};

const sealed = await plan(
	{
		kind: 'source',
		source: { kind: 'archive', url: 'https://files.example.test/app.tgz', strip: 1 },
		target
	},
	{ host, policy }
);
const receipt = await run(sealed, host, { onEvent: (event) => console.log(event.message) });
console.log(receipt.outcome, receipt.tree);
```
