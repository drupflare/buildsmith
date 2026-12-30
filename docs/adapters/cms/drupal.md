# Drupal

Buildsmith installs Drupal into a prepared tree, updates its database and packs the result into
one DFTB1 bundle:

- `planBuild` lists the steps of a build from a request.
- `provisionDrupal` installs a site, and `updateDrupal` runs its updates, config import and deploy hooks.
- `exportBundle` packs an installed site; `encodeBundle` and `decodeBundle` read the format.

The tree comes from [Composer Projects](../composer/project.md) and the scripts run on a
[PHP Runner](../build/php.md).

## Planning a Build

`planBuild(request)` returns the ordered steps of one build as `BuildStep` values. Each step has an
`id`, a `kind` and a typed `input`. The request names the source and the profile.

```ts
import { planBuild } from '@drupflare/buildsmith/cms/drupal';

const steps = planBuild({
	id: 'site-one',
	source: { kind: 'commit', repo: 'acme/site', sha: '0123456789abcdef0123456789abcdef01234567' },
	profile: 'standard',
	mode: 'template',
	template: 'drupal/recommended-project',
	package: 'drupal/core-recommended',
	allowPlugins: { 'composer/installers': true }
});

console.log(steps.map((step) => step.kind));
```

`BuildRequest` fields:

| Field            | Meaning                                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `id`             | Lowercase letters, digits and hyphens, up to 41 characters                                                     |
| `source`         | `{ kind: 'commit', repo, sha }` or `{ kind: 'tarball', url }`                                                  |
| `profile`        | The machine name of the Drupal profile                                                                         |
| `mode`           | `template` runs the profile repository as a path repository. `custom` runs the profile's own composer settings |
| `template`       | The `create-project` package, with an optional `:version` suffix                                               |
| `package`        | The root package the site requires, at `@dev`                                                                  |
| `extra`          | Extra packages required beside the root package                                                                |
| `allowPlugins`   | Each plugin the build may run, by package name. Nothing is allowed unless the caller lists it                  |
| `patchTolerant`  | Records a patch that does not apply instead of stopping the build                                              |
| `auditOff`       | Sets `audit.block-insecure` to false                                                                           |
| `enablePatching` | Sets `extra.enable-patching`. Ignored in `template` mode                                                       |

The steps run in this order: fetch the source, create the project, link or write the profile, set
configuration, require packages, solve, install, scaffold, autoload, locate the web root, run PHP
and drush, audit, and export. `planBuild` throws `PolicyDenied`, naming the field, when a request field is not valid.

## Provisioning Drupal

`provisionDrupal(options)` runs the install of a prepared tree through a runner. It installs the
profile, installs any `modules`, rebuilds the caches and writes a report. A `postInstall` string
runs after the install with Drupal booted. It sees `$root`, `$sitePath`, `$kernel` and `$input`,
among other variables.

```ts
import {
	BudgetMeter,
	defaultBudget,
	type Runner,
	type TreeHandle
} from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { provisionDrupal } from '@drupflare/buildsmith/cms/drupal';

declare const runner: Runner;
declare const tree: TreeHandle;

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));

const outcome = await provisionDrupal({
	tree,
	profile: 'standard',
	site: { name: 'Example Site', mail: 'site@example.com', adminName: 'admin' },
	modules: ['pathauto'],
	runner,
	host,
	meter,
	limits: { deadlineMs: 120_000 }
});

console.log(outcome.calls, outcome.report.tables, outcome.databasePath);
```

The outcome holds the last runner result, the number of runner calls, a `report` and the paths the
site uses: `webroot`, `siteDir`, `filesRoot` and `databasePath`. Secret values are not part of it.
`maxCalls` caps the number of runner calls and defaults to 100,000. The report holds the PHP
version, the number of tables in the database, the install task count, the extra modules and the
database path relative to the web root.

| Raised              | When                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `PolicyDenied`      | A profile, module, site directory or site name fails its check                                                        |
| `Unsatisfiable`     | The tree has no Drupal web root, or the web root has no `autoload.php`                                                |
| `ExecutionRequired` | The runner stopped early without a cursor, or the install exits non-zero. The last lines of stderr are in the message |
| `BudgetExhausted`   | The run needed more calls than `maxCalls`                                                                             |
| `IntegrityMismatch` | The install wrote no report, or the report names a database the run did not output                                    |

### Install Options

`site.adminPassword` replaces the generated admin password. It is still a secret: it reaches the
job through `input.secrets` and is absent from the outcome. An empty string is refused.

`recipes` lists tree-relative directories of Drupal recipes. Each needs a `recipe.yml`. They run
after the modules, through core's `RecipeRunner`, and a recipe's own `recipes:` list is applied
first.

`existingConfig` installs from a tree-relative configuration directory instead of the profile's own.
Its `core.extension.yml` must name the same profile as `profile`, which the job checks. The job copies
the directory under its `tmp/` path, adds the sqlite driver to the module list, and sets
`config_sync_directory` for the install. It removes the copy and the setting once the install
returns, so the copy never sits in the served `files` directory.

```ts
import {
	BudgetMeter,
	defaultBudget,
	type Runner,
	type TreeHandle
} from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { provisionDrupal } from '@drupflare/buildsmith/cms/drupal';

declare const runner: Runner;
declare const tree: TreeHandle;

const host = createMemoryHost();
const outcome = await provisionDrupal({
	tree,
	profile: 'standard',
	site: { name: 'Example Site', adminPassword: process.env.SITE_ADMIN_PASSWORD! },
	recipes: ['recipes/site-base'],
	existingConfig: 'config/sync',
	runner,
	host,
	meter: new BudgetMeter(defaultBudget('latency'))
});
```

### Other Database Drivers

`database` installs through a driver other than core's sqlite, such as one that reaches storage the
host provides. `driver` is the driver's class name as the install form lists it, `form` holds the
values of its form fields, and `settingsPhp` is appended to `settings.php` before the install. The
driver's module must already be in the tree.

```ts
import {
	BudgetMeter,
	defaultBudget,
	type Runner,
	type TreeHandle
} from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { provisionDrupal } from '@drupflare/buildsmith/cms/drupal';

declare const runner: Runner;
declare const tree: TreeHandle;

const outcome = await provisionDrupal({
	tree,
	profile: 'standard',
	site: { name: 'Example Site' },
	database: {
		driver: 'Drupal\\mydriver\\Driver\\Database\\mydriver',
		form: { database: 'main' }
	},
	runner,
	host: createMemoryHost(),
	meter: new BudgetMeter(defaultBudget('latency'))
});

console.log(outcome.report.tables);
```

There is no database file in this case. `outcome.databasePath` and `report.database` are empty
strings, and the data stays wherever the driver wrote it.

## Delivering Code to a Site

`deliveryPackages(prepared, blobs)` splits a prepared project into the packages a running site can
take: each with its name, version, mount directory, autoload rules and files, and each file with its
path, sha256, size, whether it is text, and `oversize` when it does not fit one request. Core is left
out. Custom code, `libraries` and extensions unpacked by hand under `modules`, `themes` or
`profiles` are included too. `eachDeliveryPackage` yields the same packages one at a time.

For a tree in the store, `preparedFromTree(tree, host, { root })` reads the input back from
`composer.lock` and `vendor/composer/installed.json`. `root` is the folder the project sits under,
and `webroot: ''` in the delivery options means the project is served from its root. A tree with no
`composer.lock` has no locked packages; one with a lock and no `installed.json` is refused.

Modules and themes uploaded on their own, at the top of the tree or one folder down with no core
beside them, are delivered too: each mounts under `modules/custom`, `themes/custom` or
`profiles/custom` according to the `type` in its info file. A Drupal 7 extension mounts the same way, judged by
the files beside its `.info`, and its code is delivered as uploaded. The `composer.json`
requirements of a lone extension are not resolved.

## Updating a Database

`updateDrupal(options)` does what `drush deploy` does to a copy of a site's sqlite database, without
Drush. It runs the pending hook updates and post updates, imports configuration when you name a
directory, rebuilds the caches and runs the pending `hook_deploy_NAME` functions. It needs Drupal
10.3 or newer. Pass `webroot` and `database` from a provisioning outcome.

```ts
import {
	BudgetMeter,
	defaultBudget,
	type Runner,
	type TreeHandle
} from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { type ProvisionOutcome, updateDrupal } from '@drupflare/buildsmith/cms/drupal';

declare const runner: Runner;
declare const tree: TreeHandle;
declare const outcome: ProvisionOutcome;
declare function store(digest: import('@drupflare/buildsmith/core').Digest): void;

const host = createMemoryHost();
const update = await updateDrupal({
	tree,
	webroot: outcome.webroot,
	database: outcome.databasePath,
	// the directory that holds core.extension.yml; leave it out to import nothing
	config: 'config/sync',
	runner,
	host,
	meter: new BudgetMeter(defaultBudget('latency'))
});

if (update.report.ok && update.database !== null) store(update.database);
```

The database is returned only when everything succeeded. If an update fails or stays pending, the
config import is rejected or a deploy hook throws, `database` is `null` and the input database is
the one to keep. `report.ran` lists the update and deploy functions that finished,
`report.configChanges` counts the configuration objects that changed and `report.failed` names what
went wrong. A failed update hook reports only its name; Drupal logs the exception text when the
logger is enabled.

A provisioned tree has no `settings.php`, because that file holds the hash salt. The update writes
one for the job, pointed at the site database, and does not return it. A `settings.php` that already
defines `$databases` is used as it is.

The config directory must come from the same site: Drupal rejects an import whose `system.site` UUID
differs from the database.

| Raised              | When                                                                       |
| ------------------- | -------------------------------------------------------------------------- |
| `PolicyDenied`      | The database path is not `sites/<dir>/files/.ht.sqlite` under the web root |
| `IntegrityMismatch` | The tree has no database at that path, or the run wrote no report          |
| `Unsatisfiable`     | No `autoload.php`, or `config` holds no `core.extension.yml`               |
| `ExecutionRequired` | The update script exits non-zero                                           |

## Importing a Site

`importSite(options)` imports an uploaded Drupal site into a stock target from `provisionDrupal`.
The target gets anachron's runtime, the source's modules, themes and files, and a database that
anachron's site converter fills from the source. The source can be SQLite bytes or a MySQL or
PostgreSQL dump. A dump is converted to SQL first, and the job runs that SQL into a new SQLite
file.

```ts
import {
	BudgetMeter,
	defaultBudget,
	type Digest,
	type Runner,
	type TreeHandle
} from '@drupflare/buildsmith/core';
import { importSite, type ProvisionOutcome } from '@drupflare/buildsmith/cms/drupal';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

declare const runner: Runner;
declare const tree: TreeHandle;
declare const sourceTree: TreeHandle;
declare const filesTree: TreeHandle;
declare const anachron: TreeHandle;
declare const sourceBytes: Uint8Array;
declare const outcome: ProvisionOutcome;
declare function store(digest: Digest): void;

const host = createMemoryHost();
const imported = await importSite({
	tree,
	webroot: outcome.webroot,
	database: outcome.databasePath,
	source: { sqlite: sourceBytes },
	sourceTree,
	filesTree,
	anachron,
	runner,
	host,
	meter: new BudgetMeter(defaultBudget('latency'))
});

if (imported.report.ok && imported.tree !== null) store(imported.tree);
```

The runner must list `IMPORT_OPERATION` in its capabilities. The caller supplies `anachron` as a
tree holding the `src/`, `bin/` and `composer.json` of `drupflare/anachron` 0.2 or newer, which
the npm and Composer packages both ship. `sourceTree` is the uploaded
site root. The source can be a Drupal 7 through 12 site. Its contributed and custom modules,
themes and profiles are copied in unchanged, at the paths they have in the upload.
`filesTree` holds the contents of the source's files directory. Its `.ht.sqlite` files are left
out, since the target database replaces them.

The job runs in the target's project root. It writes a `settings.php` for the site database, as
the update does, and runs `bin/convert-site.php` from anachron. The converter refuses a target
that already holds content, so give it a fresh install.

`report.ok` is true when the converter exits 0. `report.converter` is anachron's own report:
the detected version, the modules enabled and missing, rows per table and what was skipped. On
success, `tree` holds the site tree with the copied code, the anachron runtime, the converted
database and the generated settings. `database` is the converted database alone. On failure both
are `null`, and `report.converter.error` says why. The input tree never changes.

| Raised              | When                                                                       |
| ------------------- | -------------------------------------------------------------------------- |
| `PolicyDenied`      | The database path is not `sites/<dir>/files/.ht.sqlite` under the web root |
| `IntegrityMismatch` | The target has no database at that path, or the run wrote no database      |
| `Unsatisfiable`     | The anachron tree has no `bin/convert-site.php` or its site converter      |
| `ExecutionRequired` | PHP stopped before it wrote a report                                       |

## Updating in Steps

`planDrupalUpdate`, `runDrupalUpdateUnit` and `runDrupalConfigStep` run the same update as
`updateDrupal`, one piece per PHP process. Use them when one call cannot run the whole update, such as
a host that cuts each request after a short slice. The only state between calls is the tree and the
sandbox string the previous pass returned. Store both.

The order is: every hook update, then the post updates, then the configuration import, then the deploy
hooks. Each step after the plan is one call. Flush the caches yourself before the deploy hooks, as
`drush deploy` does; these functions do not flush.

```ts
import {
	BudgetMeter,
	defaultBudget,
	type Runner,
	type TreeHandle
} from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import {
	type ProvisionOutcome,
	planDrupalUpdate,
	runDrupalConfigStep,
	runDrupalUpdateUnit,
	type UpdateUnit
} from '@drupflare/buildsmith/cms/drupal';

declare const runner: Runner;
declare const tree: TreeHandle;
declare const outcome: ProvisionOutcome;

const host = createMemoryHost();
const run = {
	webroot: outcome.webroot,
	database: outcome.databasePath,
	runner,
	host,
	meter: new BudgetMeter(defaultBudget('latency'))
};

const plan = await planDrupalUpdate({ ...run, tree });
let current = tree;

async function pass(unit: UpdateUnit): Promise<void> {
	let sandbox: string | null = null;
	for (;;) {
		const step = await runDrupalUpdateUnit({
			...run,
			tree: current,
			digest: plan.digest,
			unit,
			sandbox
		});
		if (step.outcome === 'refused' || step.outcome === 'aborted') {
			throw new Error(step.error ?? 'the unit failed');
		}
		current = step.tree;
		if (step.outcome === 'done') return;
		sandbox = step.sandbox;
	}
}

for (const u of plan.updates) await pass({ kind: 'update', ...u });
for (const fn of plan.postUpdates) await pass({ kind: 'post_update', fn });

for (;;) {
	const step = await runDrupalConfigStep({ ...run, tree: current, config: 'config/sync' });
	if (step.phase === 'failed') throw new Error(step.errors.join('; '));
	current = step.tree;
	if (step.phase === 'done') break;
}

for (const fn of plan.deployHooks) await pass({ kind: 'deploy', fn });
```

Each unit call runs one hook pass in its own process. A pass that is not finished returns `outcome:
'partial'`, a sandbox and the tree with the database written. A refused or aborted pass returns the input
tree, so the database stays as it was. A plan built before a code change is refused with
`error` naming the stale plan; plan again. The config step imports up to `budget` operations per call
(10 by default) and rebuilds the changelist from the directory on each call. An extension change ends a
call early.

`planDrupalUpdate` does not change the tree and can run again at any time. It throws
`ExecutionRequired` when the code cannot be planned. The unit and config calls throw `PolicyDenied`,
`IntegrityMismatch`, `Unsatisfiable` or `ExecutionRequired` under the same conditions as `updateDrupal`.

## The DFTB1 Bundle

A bundle packs a site's database, lock, `composer.json` and files into one stream. It starts with
the six bytes `DFTB1` and a newline. Then comes a four-byte big-endian length, the header as JSON,
and the sections in the order the header lists them.

| Part          | Bytes                  | Content                                                                                                                                           |
| ------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Magic         | 6                      | `DFTB1\n`                                                                                                                                         |
| Header length | 4                      | Big-endian unsigned integer, the length of the header JSON                                                                                        |
| Header        | The length above       | JSON with the keys `version`, `entryId`, `commit`, `phpVersion`, `buildSeconds`, `rows`, `advisories`, `patchesFailed`, `packages` and `sections` |
| Sections      | Each section's `bytes` | The section bodies, in header order                                                                                                               |

The key order of the header is part of the format. Each entry in `sections` holds `name`, `bytes`
and the lowercase hex `sha256` of the body. `advisories` is `null` when the advisory check could not
be read. That is different from an empty list, which means the check ran and found none.

```ts
import { decodeBundle, encodeBundle, type BundleHeader } from '@drupflare/buildsmith/cms/drupal';

const header: BundleHeader = {
	version: 1,
	entryId: 'site-one',
	commit: '0123456789abcdef0123456789abcdef01234567',
	phpVersion: '8.3.0',
	buildSeconds: 42,
	rows: 1,
	advisories: null,
	patchesFailed: [],
	packages: 1
};

const encoder = new TextEncoder();
const bytes = encodeBundle(header, [
	{ name: 'database.sql', bytes: encoder.encode('INSERT INTO t VALUES (1);\n') },
	{ name: 'composer.lock', bytes: encoder.encode('{}\n') }
]);

const decoded = decodeBundle(bytes);
console.log(
	decoded.header.entryId,
	decoded.sections.map((section) => section.name)
);
```

`encodeBundle(header, sections)` returns the bytes. `bundleStream(header, sections)` returns the
same format as a `ReadableStream`. Each `StreamSection` gives its size and SHA-256 up front, because
the header lists them before any body is read. The body is an async iterable that is read once.

### Limits and Refusals

A bundle may be at most `MAX_BUNDLE_BYTES`, which is 48 MiB. A write or read past that raises
`BudgetExhausted`. `decodeBundle` raises `UnsupportedFeature` for a version the build does not read.
It raises `IntegrityMismatch` for a bad magic, a short or long body, a malformed header or a section
whose digest differs. A section that fails its digest is never returned.

## Exporting a Bundle

`exportBundle(options)` packs an installed site into a DFTB1 bundle. It reads `composer.lock` and
`composer.json` from the tree and the database from the run's outputs. The database goes through the
`DbExporter`, which dumps it to SQL.

```ts
import type { TreeHandle } from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { exportBundle, type ProvisionOutcome } from '@drupflare/buildsmith/cms/drupal';
import type { DbExporter } from '@drupflare/buildsmith/storage';

declare const exporter: DbExporter;
declare const tree: TreeHandle;
declare const outcome: ProvisionOutcome;

const host = createMemoryHost();

const bundle = await exportBundle({
	tree,
	outputs: outcome.result.outputs,
	databasePath: outcome.databasePath,
	filesRoot: outcome.filesRoot,
	host,
	exporter,
	header: {
		entryId: 'site-one',
		commit: '0123456789abcdef0123456789abcdef01234567',
		phpVersion: outcome.report.phpVersion,
		buildSeconds: 42,
		advisories: null,
		patchesFailed: []
	}
});

console.log(
	bundle.bytes,
	bundle.sections.map((section) => section.name)
);
const stream = bundle.stream();
```

`header` holds the fields only the caller knows. `rows` comes from the dump, which counts the lines
that start with "INSERT INTO ", and `packages` comes from the lock.

A bundle has four sections: `database.sql`, `composer.lock`, `composer.json` and `files.tar`. The
files section holds the site's files directory. It leaves out runtime files, which are `.ht.sqlite`
files and anything under `php/`. `stream()` can be called more than once, and each call reads the
blobs again.

The export refuses when the tree is not in the store, or the run did not output the database. It
raises `IntegrityMismatch` for both, and for a dump with no rows. `Unsatisfiable` names a missing
`composer.lock` or `composer.json`. A section past the size cap raises `BudgetExhausted`.

### Database Exporter

A `DbExporter` has one method, `dump(db)`. It receives a `DatabaseFile` with the path, the digest and
a `bytes()` reader, and returns the SQL as bytes or a stream.

A site installed into a database that has no file, such as a Durable Object's, is exported by
`openDbExporter(ctx.storage.sql)`. It reads through the open connection, leaves out `_cf_*` and
`buildsmith_*` tables, and the export request names no `databasePath`.

`sqliteDbExporter()` reads the SQLite file format directly, so it needs no `sqlite3` binary, PHP or
temp directory. It runs in a Worker. The stream produces rows as it is read. The output loads to the
same schema and rows as `sqlite3 .dump`: tables with their rows, then indexes, triggers and views.
It handles WITHOUT ROWID tables, overflow pages and generated columns, which are left out of the
`INSERT` statements as `sqlite3` leaves them out. A column added with a literal `DEFAULT` fills the
rows written before it existed. Internal `sqlite_%` tables are skipped, except `sqlite_sequence`,
which keeps its counters.

The exporter reads the database file alone. Changes still in a `-wal` file are not part of it, so
`exportBundle` refuses a run whose `-wal` file is not empty; checkpoint with
`PRAGMA wal_checkpoint(TRUNCATE)` first. It
also refuses UTF-16 text and virtual tables with `UnsupportedFeature`. A schema entry that is not
exactly one `CREATE` statement fails with `PolicyDenied`, and bytes that are not a database fail with
`IntegrityMismatch`. When you load a dump of a database you
did not build, use `sqlite3 -bail -safe`, which also stops the shell from touching files.

The Node host's `nativeDbExporter` runs the `sqlite3` CLI instead. It serves oracle and local runs.
