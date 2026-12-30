# Repair

Repair says what a tree needs before it can be built, installed or delivered, and applies the fixes
that need no judgment. It has two functions:

- `diagnose` runs the checks for one stage and returns findings.
- `repair` applies one repair, named by the id a finding carries, and returns a new tree.

Neither function runs PHP or touches the file system. Both read blobs through a host. That makes them
usable inside a Cloudflare Workflow, where a dashboard button calls them, and from a command line.

```ts
import { BudgetMeter, defaultBudget, type TreeManifest } from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { diagnose, repair } from '@drupflare/buildsmith/repair';

declare const tree: TreeManifest;

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));

const { findings, unchecked } = await diagnose({ stage: 'upload', tree, host, meter });
const secrets = findings.find((finding) => finding.repair?.id === 'upload.drop-secrets');

if (secrets?.repair) {
	const result = await repair(secrets.repair.id, { stage: 'upload', tree, host, meter });
	console.log(result.changes, result.done, unchecked.length);
}
```

## Stages

`diagnose` runs only the checks that name the stage it is given. A check that cannot run, because it
needs something the caller did not pass, does not pass silently. It appears in `unchecked` with the
inputs it needs.

| Stage        | Runs when                                      |
| ------------ | ---------------------------------------------- |
| `upload`     | A site archive or a folder has just been read  |
| `build`      | The tree is about to be built                  |
| `preinstall` | The tree is about to be installed or delivered |

## Findings

`diagnose(input)` takes `stage`, `tree`, `host`, `meter` and an optional `runtime`, a parsed
`composer.lock` of the runtime the site will run on. It returns `{ findings, unchecked }`.

A finding has these fields:

| Field      | Meaning                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------ |
| `id`       | `code`, `file` and `package` joined with a pipe character. The same tree gives the same id |
| `code`     | The kind of finding, listed below                                                          |
| `stage`    | The stage that raised it                                                                   |
| `severity` | `block` stops the build or install, `warn` needs a look, `info` is for the record          |
| `package`  | The Composer package the finding is about, when there is one                               |
| `file`     | The tree path the finding is about, when there is one                                      |
| `detail`   | One sentence for a person                                                                  |
| `evidence` | What was compared to reach the finding                                                     |
| `repair`   | The repair that fixes it, or `null` when the fix is up to the person                       |

### Checks

The checks that apply to every CMS:

| Code                                                    | Stage        | Severity                               | What it means                                                              |
| ------------------------------------------------------- | ------------ | -------------------------------------- | -------------------------------------------------------------------------- |
| `no-cms`, `several-roots`, and other detection problems | `upload`     | `block` for the first two, else `warn` | Project detection could not name one site root                             |
| `secret-file`                                           | `upload`     | `warn`                                 | A file is named as a credential. The derived tree leaves it out            |
| `lock-without-installed`                                | `build`      | `warn`                                 | `composer.lock` is in the tree and `vendor/composer/installed.json` is not |
| `oversize-file`                                         | `preinstall` | `block`                                | A delivered file is too large for one 2 MiB request once base64 encoded    |

The Drupal checks run in addition, for a tree detected as Drupal:

| Code                           | Stage        | Severity | What it means                                                                                      |
| ------------------------------ | ------------ | -------- | -------------------------------------------------------------------------------------------------- |
| `core-requirement-missing`     | `preinstall` | `block`  | `composer.json` requires neither `drupal/core` nor `drupal/core-recommended`                       |
| `core-requirement-unsupported` | `preinstall` | `block`  | The core constraint does not admit Drupal 11                                                       |
| `package-version-differs`      | `preinstall` | `warn`   | A locked package differs from the version the runtime carries. A delivery keeps the runtime's copy |
| `extension-dependency-missing` | `preinstall` | `block`  | An `.info.yml` depends on a module that is in neither the tree nor the runtime lock                |
| `code-refused`                 | `build`      | `warn`   | The legacy rewrite left a file as written, with the reason                                         |
| `dropped-dependency`           | `build`      | `info`   | Drupal 11 core no longer ships a module the legacy code uses. The package to add is named          |

`package-version` and `extension-dependency` return to `unchecked` when the runtime lock is missing.
`extension-dependency` also lists the core module list when it is needed to tell a core module from a
missing one.

A tree detected as WordPress or Joomla gets no CMS checks yet. `diagnose` says so in `unchecked`
under `cms-checks`.

## Repairs

A repair is named by `id`. Each finding that has one carries the description in `repair`:

| Repair id                | Class      | Automatic | What it does                                        |
| ------------------------ | ---------- | --------- | --------------------------------------------------- |
| `upload.drop-secrets`    | `safe`     | Yes       | Leaves each credential file out of the derived tree |
| `delivery.drop-oversize` | `stateful` | No        | Leaves each oversize file out, so the site lacks it |

The class says what a repair changes. `safe` changes nothing a visitor sees. `rebuild` discards derived
state that comes back. `stateful` changes what is served. A `stateful` repair needs a snapshot first,
which the caller takes. `repair` does not take one.

`repair(id, ctx, options?)` returns `{ tree, changes, done }`:

- `tree` is a new tree. The input tree is never changed, so an uploaded original stays as uploaded.
- `changes` lists each `removed` or `written` path, sorted by path.
- `dryRun: true` reports the same changes and returns the input tree.

Running the same repair again on its result changes nothing. Removing entries cannot create a case
collision the input did not already hold, so the new tree is built with case collisions allowed.

An id with no repair raises `UnsupportedFeature`. Pass an id a finding names.

## Legacy Code

Repair never rewrites uploaded source. Legacy extensions are handled by the Drupal coalesce step
before delivery, and the `code-refused` and `dropped-dependency` findings report what that step left
as written. Anachron is not a finding the person needs to act on.

## Limits

- `diagnose` checks the meter's deadline before it starts, and reads each file through the blob store.
  Reads are memoised for one call, so a marker file that two checks read is read once.
- The `code-refused` check reserves twice the size of the Drupal files it rewrites on the meter.
  A run that exceeds the budget raises `BudgetExhausted`, and that error is not turned into an
  `unchecked` entry.
- The `code-refused` check lists a rewrite that fails for any other reason in `unchecked`, with the
  reason, so the rest of the findings still come back.
