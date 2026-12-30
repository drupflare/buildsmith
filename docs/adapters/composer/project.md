# Composer Projects

`prepareProject` builds the tree of a Composer project: it installs the locked packages, applies
patches and writes `vendor/`. `packagistAdvisories` checks a lock against the security feeds. Both
work for any CMS that installs with Composer.

## Preparing a Project

`prepareProject(options)` takes a root `composer.json` and an optional `composer.lock`, installs the
locked packages and generates the `vendor/` files. It returns the committed tree and the parsed lock.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import type { TokenSource } from '@drupflare/buildsmith/composer';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { prepareProject } from '@drupflare/buildsmith/composer';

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

## Advisories

`packagistAdvisories(composerLock, host)` reads the runtime and dev packages of a `composer.lock`
and asks Packagist's security advisory endpoint about each one. An advisory is listed unless its
affected constraint is known not to match the locked version. A constraint that does not parse is
listed.

The endpoint is a GET with one `packages[]` parameter per package. The result is `null` when any
request fails. `null` means the feed was not read, which is not the same as no advisories.

Each `drupal/*` package is also checked against drupal.org's advisory API, the one its Composer
repository declares. An advisory both feeds carry is listed once.
