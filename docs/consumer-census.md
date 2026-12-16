# Consumer Census

Every operation that Dashboard, Worker and Drangler perform today and that Buildsmith replaces or feeds. Each row names the code it was read from, what goes in and out, which external tools it runs, and the Buildsmith API that takes its place. The oracle column names what Buildsmith's output is compared against.

Sources are pinned by commit: worker `f13bdf40d3`, dashboard `013aaa06be`, drangler `0b7db5d5ee`, edgeport `5afe100d72`, untarl `b390f9e485`, anachron `3b2758d6c6`.

## Dashboard

| Operation | Where | Inputs | Output | External tools | Replacement | Oracle |
| --- | --- | --- | --- | --- | --- | --- |
| Template build: fetch source | `engine/src/containers/image/template-build.mjs:169-175` | repository URL and a fixed commit from `src/shared/template-entries.ts:21-67` | checkout of that commit | `git init`, `git fetch --depth 1`, `git checkout` | smart-HTTP read of one commit, with path filtering | the container |
| Template build: project create and resolve | `template-build.mjs:178-277` | template package, profile package, extra packages, flags (`auditOff`, `patchTolerant`, `enablePatching`) | `composer.json`, `composer.lock`, `vendor/`, web tree | `composer create-project`, `config`, `require -W`, `install` | `prepareProject`: lock replay, bounded solver, installer layout, autoload | Composer 2.9.8 |
| Template build: Drupal install | `template-build.mjs:296-312` | profile name, generated admin password | initialized SQLite database and files tree | `drush site:install`, `drush cache:rebuild` | `provision` through a supplied PHP runner | the container |
| Template build: dump and archive | `template-build.mjs:314-332` | the database, `sites/default/files` | `database.sql`, `files.tar` | `sqlite3 .dump`, `tar` | in-runner PDO dump or Wasm SQLite; streaming tar writer | the container |
| Template build: audit and PHP version | `template-build.mjs:334-342` | lock | advisory ids, PHP version | `composer audit`, `php -r` | advisory policy (`block`, `warn`, `off`) and the runner's version string; both stay non-fatal | `composer audit` |
| Bundle encode | `template-build.mjs:138-152` | sections, manifest | DFTB1 bytes | none | `exportBundle` with a golden test | `engine/src/template-bundle.ts` |
| Bundle decode and check | `engine/src/template-bundle.ts:54-122`, `engine/src/workflows/template-build.ts:40-72` | bundle bytes, entry id, commit | manifest, sections | none | shared decoder; Dashboard keeps readiness and storage | existing specs |
| Site git pull | `engine/src/adapters/git.ts`, `engine/src/workflows/git-pull.ts` | site remote, owner token | answers from the site's `/git` route | none (the work happens on the site) | none; stays in Dashboard | not applicable |
| Provider authentication | `src/server/integrations/git-providers/github.ts`, `guard.ts` | app credentials | JWT, installation token, signature verdict | none | stateless parts move to `git/providers`; token custody stays in Dashboard | existing specs |

`TEMPLATE_CODE_DELIVERY` is `false` (`src/shared/template-entries.ts:114`), so every template is held and the Dashboard migration runs in shadow only.

## Worker

| Operation | Where | Inputs | Output | External tools | Replacement | Oracle |
| --- | --- | --- | --- | --- | --- | --- |
| Smart-HTTP read | `src/ops/git/smart.ts` | remote, commit | working files | none | `git/{pktline,refs,sideband,pack,fetch}` and the HTTP transport | `tests/node/git/smart.spec.ts` (real `git upload-pack`) |
| Provider requests and hooks | `src/ops/git/provider.ts` | remote, secret | request objects, verdicts | none | `git/providers/*`, after `mount`, `tokenless` and `previewOf` move out of `Remote` | `tests/unit/ops/git/provider.spec.ts` |
| Sync decisions | `src/ops/git/sync.ts` | fetched tree | plan | none | split; poll cadence stays in Worker | `tests/unit/ops/git/sync.spec.ts` |
| Git delivery | `src/do/git/{handler,delivery,remotes}.ts` | owner action | applied files, boot verification, rollback | none | stays in Worker | existing specs |
| Lock install | `src/ops/composer/lock-install.ts`, `src/do/install-lock.ts` | `composer.lock`, optional `patches` | files in windows of 40, ledger | none | lock parsing, fetch pipeline and layout from Buildsmith; the ledger stays | `tests/integration/install-lock.spec.ts` |
| Patch apply | `src/ops/composer/patch.ts` | patch text, package files | patched files | none | `archive/patch` | its spec |
| Package install | `src/ops/composer/package-install.ts` | dist, constraint | files | none | version pick, digest check and unpack move; the Fiber port and mount policy stay | `tests/unit/ops/composer/package-install.spec.ts` |
| Repositories | `src/ops/composer/repositories.ts` | repository list | metadata documents | none | streaming provider-index scan and guarded fetch move | `tests/unit/ops/composer/repositories.spec.ts` |
| Fixture fetch and pack | `scripts/fetch/drupal-tree.ts`, `scripts/pack/drupal.ts`, `scripts/contrib/fixture.ts` | Drupal version, contrib pins | trees and packs | `composer`, `tar`, `chmod` | project and install calls in TypeScript; the pack format stays | corpus runs |
| Drupal installer | `scripts/drupal/install-site-db.php` | profile | `site.sqlite` | PHP | reference for the runner script | `scripts/check/diff-site-db.ts` |

## Drangler

| Operation | Where | Inputs | Output | External tools | Replacement | Oracle |
| --- | --- | --- | --- | --- | --- | --- |
| Pin a release | `src/workspace/source.ts:133` | remote | newest `vX.Y.Z` tag | `git ls-remote` | one `info/refs` request | `git ls-remote` |
| Clone and refresh | `src/workspace/build.ts:66-76,231-254`, `source.ts:98-107` | remote, ref, path | checkout, clean check, fast-forward | `git clone`, `fetch`, `status`, `merge --ff-only` | `git/workspace` over smart HTTP | native git |
| Install | `build.ts:90` | `bun.lock` v1 | `node_modules` | `bun install` (its postinstall also fetches from a CDN) | Bun lock replay with an explicit postinstall step | `bun install` |
| Hydrate | `worker/scripts/hydrate/run.ts` | release, branch | extracted payload | `git rev-parse`, `git ls-files`, `tar -xzf`; falls back to a full build | streaming download with parallel probes and in-process extraction | the script |
| Composer for projects | `src/commands/project.ts:236-300` | project | `vendor/` | `composer install` in Docker or on the host | `prepareProject` | Composer |
| Step budgets | `src/host/exec.ts:54-68` | per-step timeouts | none | none | enforced budgets in `run` | not applicable |
| Plan and run | `build.ts:56,170` | state, source | steps, results | not applicable | the pure `plan` stays; `run` reports events | existing specs |

## Corpus lane and certification

| Operation | Where | Inputs | Output | External tools | Replacement | Oracle |
| --- | --- | --- | --- | --- | --- | --- |
| Profile install for a corpus fixture | `worker/scripts/e2e/corpus/lane.ts` (`install: profile`) | fixture repository, profile | database and code landed through Drangler's migration path | Docker native install | `prepareProject` and `provision`; the first differential for the Runner | native install in `corpus-native` |
| Weekly certification installs | `worker/.github/workflows/certify.yml` | each fixture from source | native install per fixture job | PHP, Composer, Drush on the CI runner | `prepareProject` and `provision` | native install |
| Distribution templates and install paths | `worker/scripts/e2e/corpus/project.ts` (`TEMPLATES`, `NativePlan`, `needsProfileSwitch`, `installPath`) | fixture id | the documented `composer create-project` per distribution | none | `resolveSteps` port | the same functions |

Fixtures declared `install: profile` in `worker/config/corpus.yml` are farmos, open_social, yusaopeny, thunder, varbase, govcms, droopler, atelier and openintranet. `corpus-native` holds finished native installs of farmos, thunder, varbase, panopoly and commerce_kickstart to compare against.

## Corpus harness

The native corpus build (`worker/scripts/e2e/corpus/native/install.sh`) runs every Composer, Drush and PHP step in one Docker image: `php:8.5-cli` with Composer 2, git, unzip, patch, rsync and the `gd`, `zip`, `intl`, `bcmath`, `opcache`, `exif`, `pcntl`, `sockets` and `geos` extensions, with 4 GB of memory and 4 CPUs. Docker supplies only the PHP, Composer and Drush toolchain.

| Path | Steps | What Buildsmith has to cover |
| --- | --- | --- |
| project | copy the clone, optionally strip packages and their repositories and re-lock, `composer install` | lock replay; an unreachable optional repository is skipped, not fatal |
| profile with a template | `create-project --no-install`, `composer-exit-on-patch-failure=false`, path repository for the pinned profile, relax core companion pins to `*`, `require --no-update PROFILE@dev`, full `update --with-all-dependencies` | unlocked solver, path repositories, relaxed pins, patch tolerance |
| profile without a template | `create-project drupal/recommended-project`, `minimum-stability` dev, Asset Packagist, path repository first, `require PROFILE@dev drush/drush -W` | repository precedence, asset repositories |
| all profiles | `composer audit`, `drush site:install`, optional `--existing-config` edits, `drush recipe`, `cache:rebuild`, copy the SQLite file | advisory policy, runner |
| Drupal 7 | `drush make` for core and contrib, MariaDB, `drush site-install`, `mysqldump` | Make reader; the MySQL install is a runner and database question |

## Package-manager behavior the engine owns

- **Companion constraint conflicts.** A profile that needs `drupal/core-composer-scaffold ^11` conflicts with a root that already holds a different scaffold constraint.
- **Exact template pins.** A template's lock and exact core companion pins stop a pinned profile from moving core; the harness relaxes them to `*` and runs a full update.
- **Repository precedence.** Composer treats the first repository that has a package as canonical, and a path dependency does not bring the root's repositories along, so the harness reorders repositories.
- **Failed patches.** A patch that no longer applies is fatal unless `composer-exit-on-patch-failure` is false.
- **Asset Packagist shapes.** Bower git references with no archive, and npm tarballs a delivery path does not read.
- **Advisory blocking.** Composer 2.9 blocks an install on an advisory against a locked release.
- **Platform requirements.** `ext-*` and `php` constraints that do not match the build image.
- **Unreachable private repositories.** One unreachable repository fails the whole resolve.
- **`drush make`.** Git revision checkout failures, patches that do not apply, and downloads skipped under `--force-complete`.
