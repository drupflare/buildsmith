# Split Installs

A large Drupal site enables hundreds of modules. The split install runs batches of them on helper
objects at once and commits each helper's database writes on the object that holds the site.

It has two parts: the order and the driver in `@drupflare/buildsmith/cms/drupal`, and write
forwarding in `@drupflare/buildsmith/db`.

## Order the Modules

`scanModules` reads every `*.info.yml` in a tree without booting PHP. `orderModules` turns that
list and the modules to install into batches.

```ts
import { orderModules, scanModules } from '@drupflare/buildsmith/cms/drupal';
import type { BlobStore, TreeManifest } from '@drupflare/buildsmith/core';

declare const tree: TreeManifest;
declare const blobs: BlobStore;

const infos = await scanModules({ tree, blobs });
const order = orderModules(infos, ['node', 'views', 'pathauto']);
console.log(order.first, order.waves);
```

`first` holds the modules that react to other installs, with their dependencies, in batches the
primary runs one after another. Each wave after it holds batches that do not depend on each other.
A batch holds at most 24 modules; pass a third argument to change that.

The order comes from declared dependencies only. A module that uses another without declaring it
can fail on a helper, and the primary then installs that batch itself.

## Run It

`splitInstall` needs a primary, which holds the site, and one lane for each batch that can run at
once. `DRUPAL_SPLIT_SETTLE` is the PHP for the primary's `settle`.

```ts
import {
	splitInstall,
	type ModuleOrder,
	type SplitLane,
	type SplitPrimary
} from '@drupflare/buildsmith/cms/drupal';

declare const order: ModuleOrder;
declare const primary: SplitPrimary;
declare const lanes: SplitLane[];

const report = await splitInstall({ order, primary, lanes });
console.log(report.forwarded, report.rerun, report.repaired, report.failed);
```

Each lane job starts from a new copy of the primary's database. A batch whose lane fails, or whose
writes conflict, installs on the primary.

The call resolves even when a module did not install. Read `report.failed` before using the site.

## Repair

Give the primary a `checkpoint` that returns a rollback. A batch that fails is then put back and
installed in halves. A module that fails twice on its own is left out and listed in `failed`.

Without a checkpoint, the first failed batch stops the install with `Unsatisfiable`, naming the
modules. A retry without a rollback is unsafe: a failed `module_installer` call leaves modules
enabled whose install hooks never ran.

A Durable Object can roll back with `getCurrentBookmark` and `onNextSessionRestoreBookmark`. A
database in a file can be copied.

## On Durable Objects

A batch is one request, so the Worker's CPU limit bounds it. A batch that runs past the limit
resets the object; with a checkpoint the repair installs it in halves, at the cost of the time
already spent. Raise `limits.cpu_ms` or pass a smaller batch size for a site whose modules are slow
to install.

`drupal_flush_all_caches` on a large site can use more memory than one request has. Run
`DRUPAL_SPLIT_CONFIG`, the settle PHP without the flush, and rebuild the caches in steps.

## Forward the Writes

A lane records what it changes; the primary applies it in one transaction.

```ts
import {
	applyWrites,
	collectWrites,
	DRUPAL_FORWARD_RULES,
	startCapture,
	type ForwardStorage
} from '@drupflare/buildsmith/db';

declare const lane: ForwardStorage;
declare const primary: ForwardStorage;

startCapture(lane.sql, { lane: 1, rules: DRUPAL_FORWARD_RULES });
// install the batch on the lane here
const writes = collectWrites(lane.sql, DRUPAL_FORWARD_RULES);
applyWrites(primary, writes, DRUPAL_FORWARD_RULES);
```

`lane` is a number from 1 up, different for every job on one primary. It gives each job its own id
range, so two jobs never mint the same serial id.

`applyWrites` throws `Conflict` and writes nothing when a row, table or index changed since the
lane copied it. `DRUPAL_FORWARD_RULES` merges the values that two batches are expected to share,
such as `core.extension`, and leaves caches and the router for the primary to rebuild.

## Limits

Forwarding refuses, with `UnsupportedFeature`:

- a table that was dropped, renamed or rewritten;
- a write to a table with no primary key that existed before the capture;
- a new view or trigger, and any virtual table;
- an integer too large to read back exactly.

The primary cannot check what a lane only read, so the batches of one wave must be independent.

## Packed Storage

With durabledb's packed mode, use `@drupflare/durabledb` 1.1.1 or later, and pass `applyWrites` the
storage that durabledb wraps the object in. The platform's own storage cannot roll a packed write
back.
