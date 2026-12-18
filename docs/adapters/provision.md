# Provision

The provision adapter prepares a Drupal project, runs its install inside a PHP runtime the caller
supplies, and packs the result into one DFTB1 bundle. It has five parts:

- `prepareProject` builds the Composer tree for a project.
- `planBuild` lists the steps of a build from a request.
- `encodeBundle`, `decodeBundle` and `bundleStream` read and write the DFTB1 bundle format.
- `createWasmRunner` runs PHP through an interpreter the caller supplies, in resumable slices.
- `provisionDrupal` and `exportBundle` install a site and export it.

The core package imports none of the Node modules. The Node runner and database exporter live at
[`@drupflare/buildsmith/hosts/node`](#node-host), and they are the only part that does.

## Preparing a Project

`prepareProject(options)` takes a root `composer.json` and an optional `composer.lock`, installs the
locked packages and generates the `vendor/` files. It returns the committed tree and the parsed lock.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import type { TokenSource } from '@drupflare/buildsmith/composer';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { prepareProject } from '@drupflare/buildsmith/provision';

declare const tokenize: TokenSource;
declare const composerJson: string;
declare const lockText: string;

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('capacity'));

const project = await prepareProject({
	composerJson,
	lock: lockText,
	host,
	meter,
	policy: {
		lock: 'frozen',
		objective: 'capacity',
		compression: { mode: 'auto' },
		trustScope: 'provision',
		budget: meter.budget
	},
	tokenize
});

console.log(project.manifest.entries.length);
```

`tokenize` turns PHP source into tokens for the classmap scan. The caller supplies it. When no lock is
given, the optional `resolve` function, a `ResolveLock`, produces one from `composer.json`. A `frozen`
policy needs the lock in the options and does not resolve one.

| Option                      | Meaning                                                                                                     |
| --------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `vendorDir`                 | Must be `vendor`. Autoload output writes that name. Any other value raises `UnsupportedFeature`             |
| `dev`                       | Installs `packages-dev` too. Default false                                                                  |
| `bootstrapFiles`            | Files written into the tree. They are listed first in the root `autoload.files`. Paths are project-relative |
| `relaxations`               | The relaxations the solver applied. A widened core gate adds the legacy bootstrap file, see below           |
| `patchSources`              | Reads the file behind each `local:` patch URL. See [Patch Sources](#patch-sources)                          |
| `pathSources`               | Reads each `path` package's files. See [Path Packages](#path-packages)                                      |
| `patchFiles`, `patchesLock` | Parsed patch files, or a parsed `patches.lock.json`, which is the whole patch answer                        |
| `base`                      | An existing tree to build on                                                                                |

A `composer.json` that is not an object, or a lock that does not match it, raises `LockMismatch`.
Errors from the packages themselves come from [Composer](composer.md).

A root `composer.json` that does not parse is read with `readJsonLoose`, and each repair becomes a
line in `warnings` as `composer.json: <repair>`. When a repair was made, the tree holds the
re-serialized JSON rather than the text as written. Otherwise the text is written unchanged.

### Merge Plugin

When the root has an `extra.merge-plugin` section, `prepareProject` merges the files it includes.
It reads them from the installed tree and merges them into a copy of the root with
[`mergeIncludes`](composer.md#merge-plugin). It resolves that merged composer.json with `resolve`,
installs the packages that are new, and reads the tree again. The pass repeats for up to three
resolves, and it stops early once every merged requirement is locked. Without a `resolve` function,
the merge still runs, and the missing requirements are reported in `warnings`. The written
composer.json stays the root.

`PreparedProject.merged` lists the included files in merge order. Merge notes, such as a requirement
the resolver could not lock or a package whose version changed, are in `warnings`.

### Relaxed Builds

The solver can widen a Drupal core gate or a PHP gate when a dependency excludes the core it
installs on. See [Solver](solver.md) for the rules. A widened core gate means the project runs a
dependency on a core that the dependency does not declare. Anachron's legacy layer makes that code
run, and it reads one switch that must be set before it loads.

`anachronBootstrap(relaxations)` returns the bootstrap file for that switch. It returns null unless
a `relax:core-gate` or `relax:core-conflict` relaxation is in the list. The file is
`buildsmith-bootstrap.php`, and it sets `$GLOBALS['conf']['anachron_ignore_core_requirement']` to
true. `prepareProject` writes it into the tree and passes its path to the autoload generator as
`firstFiles`, so the generated `autoload.files` requires it before any package file. A PHP gate
relaxation alone produces no file.

### Path Packages

`pathSources(url)` returns the files of one `path` package, keyed by path inside the package. Each
value is either the file's bytes or a `PathFile`, which adds a Unix mode. A file without a mode gets
`0o644`. A mode with any execute bit (`0o111`) makes the file executable in the tree.

```ts
import type { PathFile } from '@drupflare/buildsmith/composer';

const files = new Map<string, Uint8Array | PathFile>([
	['src/Hello.php', new TextEncoder().encode('<?php\n')],
	['bin/tool', { bytes: new TextEncoder().encode('#!/usr/bin/env php\n'), mode: 0o755 }]
]);
```

A path package's files are recorded with the provenance `trust-on-first-use`, since no digest
covers them.

### Patch Sources

A patch URL with the form `local:<path>` names a patch kept in the project. `prepareProject` passes
the `patchSources` option to the installer, which reads the file through it. The option takes a
project-relative path and returns the bytes. Only a patch from the `root`, `file`, `make`,
`patch-package` or `package-manager` source may use this form. A dependency's patch that names a
project file raises `PolicyDenied`. Without `patchSources`, a `local:` patch raises `Unsatisfiable`.
The path must end in `.patch` or `.diff`, and it must pass the same path check as every project path.

Relative patch paths in a make file are rewritten to `local:` the same way, so a project's make
patches use this path too. See [Make and Patches](make-and-patches.md).

## Planning a Build

`planBuild(request)` returns the ordered steps of one build as `BuildStep` values. Each step has an
`id`, a `kind` and a typed `input`. The request names the source and the profile.

```ts
import { planBuild } from '@drupflare/buildsmith/provision';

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
import { decodeBundle, encodeBundle, type BundleHeader } from '@drupflare/buildsmith/provision';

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

## The Runner Contract

A runner runs one unit of application code, and it returns an `ExecutionResult`. Core defines the
contract in `Runner`, which holds `capabilities` and `run(job, tree, signal)`. The job names the
operation, the input, the outputs it must write, the memory and time limits, and any secrets.

`createWasmRunner({ interpreter, host, clock, sliceMs, carryRoots?, skip?, runDir?, onEvent? })`
builds a runner over a PHP interpreter. The caller supplies the interpreter, which is typically a
WebAssembly build of PHP.

```ts
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import {
	createWasmRunner,
	drupalCarryRoots,
	type PhpInterpreter
} from '@drupflare/buildsmith/provision';

declare const interpreter: PhpInterpreter;

const host = createMemoryHost();
const runner = createWasmRunner({
	interpreter,
	host,
	clock: () => Date.now(),
	sliceMs: 250,
	carryRoots: drupalCarryRoots('web')
});
```

### Interpreter

`PhpInterpreter.boot(plan, prelude)` starts one session. The plan holds the tree to mount, the
`read` function for its files, the files a previous call carried, the paths it removed, the entry
script and the job input, the memory and CPU budget, and the network allow list. `prelude` is PHP
source that runs first. `buildPrelude(inputPath)` returns it. It defines `STDIN`, `STDOUT`,
`STDERR` and `BUILDSMITH_INPUT` where the interpreter lacks them.

A `PhpSession` runs the script in slices with `run(entry, inputPath, { cursor?, sliceMs?, signal })`.
Each slice returns an exit code, the captured output, `done`, an interpreter `cursor` and the files
the slice changed under a carry root. It also reads files with `readFile` and `listFiles`, and
`close` ends it.

### Carry Roots

Files written under a carry root survive between calls. `DEFAULT_CARRY_ROOTS` holds
`sites/default/files` and `/tmp`. `drupalCarryRoots(webroot, siteDir?)` returns the files directory,
the settings file and `/tmp` for a Drupal site.

### Slices, Deadlines and Resume

One `run` call boots the interpreter once and loops over slices. It stops when the script finishes,
when the job's `deadlineMs` passes on the injected clock, or when the signal aborts. The deadline
is also a timer, so a slice that never returns is abandoned, and the call returns the last committed
state.

An early stop returns `done: false` with a `cursor`. The cursor holds the interpreter's position
and the digest of each carried file that differs from the tree. The next call boots, restores those
files and continues. A cursor this runner did not write raises `IntegrityMismatch`.

### Input, Secrets and Outputs

Input JSON is written to a file under `runDir`, which defaults to `/.buildsmith`. PHP reads its
path from `BUILDSMITH_INPUT`, and nothing passes through a shell. The input file is the only place
secret values are written.

A job names its secrets in `job.secrets`. Each name needs a non-empty string at `input.secrets`,
or the run raises `PolicyDenied`. Every secret value is replaced by `[redacted:NAME]` in stdout,
stderr, events and errors.

Captured stdout and stderr each keep their last 1 MiB. A declared output that ends in `/` names a
directory, and every file under it is stored. `collectOutputs` returns the digest of each output and
the declared paths that are missing. A clean exit that leaves a declared output unwritten raises
`IntegrityMismatch`.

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
import { provisionDrupal } from '@drupflare/buildsmith/provision';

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

## Exporting a Bundle

`exportBundle(options)` packs an installed site into a DFTB1 bundle. It reads `composer.lock` and
`composer.json` from the tree and the database from the run's outputs. The database goes through the
`DbExporter`, which dumps it to SQL.

```ts
import type { TreeHandle } from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import {
	exportBundle,
	type DbExporter,
	type ProvisionOutcome
} from '@drupflare/buildsmith/provision';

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
a `bytes()` reader, and returns the SQL as bytes or a stream. The Node host supplies one that runs
the `sqlite3` CLI.

## Node Host

`@drupflare/buildsmith/hosts/node` imports Node modules. It is separate from the core, and the
core never imports it.

`createNativeRunner({ php, tmpRoot, host, keep?, onTree? })` writes the tree to a temporary
directory and runs the system `php` CLI on it. It uses the same prelude and input file as the wasm
runner, sets `memory_limit` from the job, and kills the process when `deadlineMs` passes. A killed
job returns exit code 124 with `done: true`, because a native process cannot resume. The child
process sees only `PATH`, `LANG` and `LC_ALL`. `keep` leaves the job directory in place for a caller
that inspects the site, and `onTree` receives the directory before PHP starts.

`nativeDbExporter({ sqlite3?, tmpRoot? })` dumps a database with the `sqlite3` CLI's `.dump`. The
default binary is `sqlite3`. It throws `ExecutionRequired` when the CLI exits non-zero, and
`BudgetExhausted` when the dump passes the bundle size cap.

```ts
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { createNativeRunner, nativeDbExporter } from '@drupflare/buildsmith/hosts/node';

const host = createMemoryHost();
const runner = createNativeRunner({ php: 'php', tmpRoot: '/tmp/buildsmith', host });
const exporter = nativeDbExporter({ sqlite3: 'sqlite3', tmpRoot: '/tmp/buildsmith' });
```
