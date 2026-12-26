# Solver

The solver picks one package version for each requirement in a project. It first fetches every
package the requirements can reach, in parallel. Then it searches that set in memory and learns from
each conflict, so it never tries the same dead end twice. Locked versions that still fit come first,
and the newest versions after them. When no set of versions fits the declared requirements, it
relaxes the requirements that block the target, solves again, and records each relaxation. `solve`
returns the chosen packages with the reason for each. `writeLock` and
`writeBuildsmithLock` turn the result into lock file text.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { packagist, solve, writeLock } from '@drupflare/buildsmith/composer';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));
const composerJson = { require: { 'monolog/monolog': '^3.0' } };

const result = await solve({
	require: composerJson.require,
	dev: false,
	repositories: [packagist({ host, meter })],
	platform: { php: '8.3.0' },
	meter
});

console.log(result.packages.map((pkg) => `${pkg.name} ${pkg.version}`));

const lock = writeLock(result, composerJson, { pluginApiVersion: '2.6.0' });
```

## Request

`SolveRequest` holds the inputs of one solve.

| Field                                        | Meaning                                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `require`                                    | Root requirements, as `name` to constraint                                                              |
| `requireDev`                                 | Dev requirements. Used when `dev` is true                                                               |
| `dev`                                        | Includes `requireDev` in the solve                                                                      |
| `repositories`                               | Priority order. The first repository that holds a name wins unless it sets `canonical: false`           |
| `platform`                                   | Pseudo-packages the target provides, such as `php`, `php-64bit`, `ext-*`, `lib-*` and the Composer APIs |
| `minimumStability`                           | Stability floor. Read from the root when omitted                                                        |
| `preferStable`, `preferLowest`               | Selection preferences                                                                                   |
| `stabilityFlags`                             | Per-package flags, from `dev` 20 through `stable` 0. Read from the requirements when omitted            |
| `rootReplace`, `rootProvide`, `rootConflict` | The root package's own links                                                                            |
| `rootVersion`                                | The root package's `version`. Default `1.0.0+no-version-set`, as Composer uses                          |
| `locked`                                     | A parsed lock. Names it holds are reused without a repository request                                   |
| `update`                                     | Names, or `vendor/*` patterns, allowed to move. Every other locked package keeps its version            |
| `updateWithDependencies`                     | With `update`, also moves the dependencies of the named packages. `'all'` includes root requirements    |
| `meter`, `signal`                            | The budget meter and an optional cancel signal                                                          |

## Platform Names

A platform name is a pseudo-package such as `php` or `ext-json`. `isPlatformName` tells one apart
from a package name. The `platform` map holds the versions the target provides.

A package may provide or replace an `ext-*` or `lib-*` name that the target does not provide. This is
how polyfills work. The solver takes that path only for those two prefixes, and `php` is never
provided by a package. A selected package that does this lists the names in its decision's
`satisfiesPlatform`.

A `php` or `php-64bit` requirement is met when its lower bound is at most the target version. Its
upper bounds are ignored, because the interpreter runs older PHP code: `^7.1`, `<8`, `~5.6.0` and
`5.6.*` all pass on 8.5.12, with no relaxation and no warning. A lower bound above the target, such
as `>=8.6`, fails and is handled by the PHP gate step below. A `conflict` link on `php` and any
`hhvm` requirement are ignored.

A link written as `self.version` resolves to the package's own version. The root package uses
`rootVersion`.

## Locked and Update Solves

A solve with `locked` keeps the locked versions that still fit. A locked name that is not listed in
`update` stays at its version and gets no repository request.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { packagist, parseLock, solve } from '@drupflare/buildsmith/composer';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

declare const lockText: string;

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));

const updated = await solve({
	require: { 'monolog/monolog': '^3.0' },
	dev: false,
	repositories: [packagist({ host, meter })],
	platform: { php: '8.3.0' },
	locked: parseLock(lockText),
	update: ['monolog/*'],
	meter
});

console.log(updated.reused);
```

`lockText` is the text of an existing `composer.lock`. `parseLock` is described on the
[Composer](composer.md) page. The result's `reused` list holds the names taken from the lock.

## Relaxing Requirements

The solver first solves the requirements as declared. When that fails, it retries with each
relaxation step in the order below. A step adds to the steps before it, and the solve stops at the
first step that succeeds.

1. **Extensions** (`relax:extension`). A required `ext-*` or `lib-*` name that the target lacks and
   that no provider can fill is dropped. The step runs only when the plain solve hit such a name.
   Root and dependency requirements both qualify.
2. **Core and PHP gates** (`relax:core-gate`, `relax:php-gate`, `relax:core-conflict`). Releases
   whose core requirement accepts the root's core are still tried first. A dependency's `php` requirement whose lower bound is above the target is widened to the declared
   constraint, followed by `|| ~MAJOR.MINOR.0`, where `MAJOR.MINOR` is the target's PHP version. For a
   target of 8.5.12, a declared `>=8.6` becomes `>=8.6 || ~8.5.0`.

    A `drupal/core*` requirement is checked after the selection. The search accepts any core version,
    and each core requirement that the selected core falls outside of is widened to the declared
    constraint, followed by `|| ~MAJOR.MINOR.0` of the selected core. A `conflict` on `drupal/core*`
    that matches the selected core is removed. For a selected core of 11.0.4, a declared `^10.3`
    becomes `^10.3 || ~11.0.0`.

3. **Stability** (`relax:stability`). For a package that no version fits at its allowed stability,
   the solver allows the less stable versions of that package. It widens up to 32 packages, one
   failing package at a time.
4. **Require-dev links** (`relax:dev-link`). Only when `dev` is true. The solver first drops every
   `requireDev` link. With twelve or fewer dev links, it then keeps each link it can. Each dropped
   link is recorded.
5. **Unreadable links** (`relax:unparsable`). A dependency's require or conflict link whose
   constraint the grammar cannot read is dropped. Stability widening runs again after this step.
6. **Missing packages** (`relax:missing-package`). A required name that no repository or provider
   offers, and that the lock does not hold, is dropped. This includes a root requirement. The step
   runs only when the earlier attempts hit such a name.

When every step fails, the solve throws `Unsatisfiable`. Its `detail.explanation` names the original
conflict, and `detail.relaxSteps` lists the steps tried.

An unreadable root link is never relaxed. It raises `UnsupportedFeature`.

Integrity and security checks are not part of the solver. Digests and advisories are checked by the
installer and the audit step.

### Results

Each relaxation is recorded in `SolveResult.relaxations`, in step order, and has one line in
`SolveResult.warnings`. A line in `warnings` has this form for a gate, stability, link or dev
relaxation:

```text
relax:core-gate: example/module 2.1.0 drupal/core: ^10.3 became ^10.3 || ~11.0.0 (the selected drupal/core 11.0.4 is outside the declared gate)
```

Extension and missing-package lines name the name and the requirer, and leave out the constraint.

`missingExtensions` lists each extension the solve dropped under `relax:extension`, and
`missingPackages` lists each name it dropped under `relax:missing-package`. Both are sorted.

`derived` is true when at least one relaxation was applied. A result with `derived: false` is what
a plain solve produces.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { packagist, solve } from '@drupflare/buildsmith/composer';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));

const result = await solve({
	require: { 'drupal/token': '^1.15' },
	dev: false,
	repositories: [packagist({ host, meter })],
	platform: { php: '8.3.0' },
	meter
});

for (const line of result.warnings) console.error(line);
console.log(
	result.derived,
	result.relaxations.map((relaxation) => relaxation.ruleId)
);
```

### Providers

A name that no repository holds under its own name can still be filled by a package that provides
or replaces it. A repository that sets `providers(name)` returns the names of those packages, and
the solver then reads each one as a package. `compositeRepository` joins the hooks of its entries.
`composerRepository` sets the hook when the repository's root document has a `providers-api`
template, which is how Packagist serves it. `packagist()` therefore answers the hook.

## Failures

A solve that cannot find a set of versions, after every relaxation step, throws `Unsatisfiable`.

| Raised               | When                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `Unsatisfiable`      | No set of versions fits, after the relaxation steps. `detail.explanation` names the conflict                             |
| `UnsupportedFeature` | A root link is unreadable, a platform version is unreadable, or a stability name is unknown                              |
| `BudgetExhausted`    | The solve spends more than `maxDecisions`, which defaults to 20000. Each version chosen and each relaxation retry counts |

Errors from a solve carry `detail.stats`, the counters at the point of failure.

## Result

`solve` resolves to a `SolveResult`.

| Field                                                                | Holds                                                                                                          |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `packages`, `packagesDev`                                            | The chosen versions as `Candidate` records. Dev packages are kept apart                                        |
| `aliases`                                                            | Aliases the chosen packages declare                                                                            |
| `decisions`                                                          | One entry per selected package: `why`, the link `chain` and any platform names it satisfies                    |
| `relaxations`                                                        | Each relaxation: `ruleId`, the package, the requirer, the original and effective constraints, and the evidence |
| `warnings`                                                           | One line per relaxation, in the same order                                                                     |
| `derived`                                                            | True when at least one relaxation was applied                                                                  |
| `missingExtensions`, `missingPackages`                               | The names dropped by `relax:extension` and `relax:missing-package`, sorted                                     |
| `abandoned`                                                          | Selected packages the registry marks abandoned, with the replacement name                                      |
| `reused`                                                             | Names taken from the lock without a repository request                                                         |
| `stats`                                                              | The solve's counters, described below                                                                          |
| `minimumStability`, `stabilityFlags`, `preferStable`, `preferLowest` | The settings the solve used                                                                                    |

`stats` holds `metadataRequests`, `decisions`, `backtracks`, `memoHits`, `attempts`, `maxDepth`,
`candidatesLoaded` and `wallMs`. `decisions` counts the versions the search chose, plus one for
each relaxation retry. A version that the requirements force is not a choice and is not counted. The
same count is spent on the meter. `backtracks` counts conflicts, and `memoHits` counts the times a
learned conflict ruled a version out before it was tried. `attempts` lists the ten packages chosen
most often. `maxDepth` is the deepest chain of choices. `candidatesLoaded` counts the candidate
versions read from repositories. `wallMs` covers the whole solve, across relaxation retries.

`DecisionReason` is one of `root`, `required`, `locked`, `preferred-stable` or `relaxed`.

## Writing a Lock

`writeLock(result, composerJson, { pluginApiVersion })` always returns the text of a `composer.lock`.
It writes four-space JSON the way PHP's `json_encode` prints it for Composer. Packages are sorted by
name, and each one is written from its registry record. The lock records the chosen packages. It
does not record the widened constraints.

`writeBuildsmithLock(result, composerJson, { pluginApiVersion })` returns the text of a
`buildsmith.lock.json` file. The file holds a `kind` of `buildsmith-derived-lock`, the `derived`
flag, the `relaxations` list, and the lock fields under `lock`. Use it when a record of the
relaxations is needed. A plain result works with either writer.
