# Drupal Projects

A project is the Composer tree a site is built from. `@drupflare/buildsmith/cms/drupal` turns one of four inputs
into a root `composer.json`, the lock to replay, and a tree the composer step installs from. Each
input is set on a `provision` request under `input.project`.

| Kind         | Input                                                          | Lock                                               |
| ------------ | -------------------------------------------------------------- | -------------------------------------------------- |
| `stock`      | Stock profile: `standard`, `minimal` or `demo_umami`           | Shipped with Buildsmith. Installed as-is, no solve |
| `profile`    | A profile repository, with an optional create-project template | Solved. The profile repository is a path package   |
| `repository` | A project repository, read from `source`                       | Replayed when it still matches `composer.json`     |
| `package`    | A module, theme, suite or Composer plugin repository           | Solved. The repository is a path package           |

## Stock profiles

A stock profile installs the `composer.json` of `drupal/recommended-project`, with its core packages
pinned to one release. That file and its composer.lock ship with Buildsmith, so a stock build runs no
solve and gets the `web/` document root and installer paths of the recommended project. The three
profiles share one project and one lock. Only the Drupal install profile differs.

The stock entry id for each profile is `stock-standard`, `stock-minimal` and `stock-demo-umami`.
The source commit of a stock build is the `drupal/recommended-project` commit the file came from. It is pinned on the plan as `project.commit`, so a bundle carries the commit with the entry id
and names one build.

A stock request takes no `source`. Set `input.project` to `{ kind: 'stock', profile: 'standard' }`
and leave the request's `profile` out. The install profile follows the stock profile.

A stock build follows the request's `cms.version`. The shipped lock is replayed for the release it
holds, and any other release is solved, so a consumer passes the core version its runtime serves.

## Adding Packages

Every project kind takes `require`, which is merged into the root `require`:

```text
input.project: { kind: 'stock', profile: 'standard', require: { 'drupflare/rom': '^0.5' } }
```

The lock then no longer matches composer.json, so the build solves and prefers the locked versions.
The solver answers a locked package from the lock and asks a repository only for what the lock
lacks. Adding `drupflare/rom` to the stock lock takes three requests and moves no locked version.

List the runtime's extensions in `target.runtime.extensions`. An extension that a locked package
requires and the target lacks sends the solve through every package's metadata, about ninety
requests for the stock project.

## Profile repositories

A profile repository is the `source` of a `provision` request. Its composer.json names the profile
package. The build copies the whole repository under `profile/` and writes a new root composer.json.
The root requires the profile at `@dev` and lists the profile as a `path` repository with
`symlink: false`. The copy under `profile/` is removed from the output tree once the composer step
has installed the profile into `vendor/`.

The root composer.json is built in this order:

1. A `path` repository for the copy under `profile/`.
2. The profile's own repositories, minus any `path` entries.
3. `https://asset-packagist.org`, unless the template already names it.
4. The template's repositories, minus any `path` entries.

Core companion pins in the template become `*`. These are `drupal/core-composer-scaffold`,
`drupal/core-project-message`, `drupal/core-recipe-unpack` and `drupal/core-recommended`. Each change is recorded as a relaxation
with the rule `project:core-companion`, so the receipt shows which release the profile decided. The
root also sets `minimum-stability` to `dev` and `prefer-stable` to `true`, because a dev clone needs
them to resolve.

A profile build runs with patches tolerant. A patch that does not apply is recorded and the build
goes on. A policy that already names patch rules keeps them and changes only the failure mode.

The optional `input.project.template` field takes the parsed composer.json of a create-project
template. Without it, the root starts from the stock `composer.json`.

## Project repositories

A repository project is the `source` tree itself. Its composer.json and composer.lock are read as
they are, and `omit` leaves named packages out.

Each name in `omit` is removed from `require` and `require-dev`. A `package` repository that defines
the name is removed too, and so is any repository whose `only` list names nothing else. Each removal
is a warning on the receipt. Omitting a package drops the lock, so the solve chooses again. A
dependency that still requires an omitted name brings it back, and the solve picks it up.

A name that is not in the project is a warning. The lock is kept in that case.

## Package repositories

A package repository is a Drupal module, theme, suite of modules or Composer plugin. It is not a
site, so the build installs it into a site built from the stock project. The build copies the
repository under `package/`, requires it at `@dev` and lists it as a `path` repository with
`symlink: false`. As with a profile, the copy is removed from the output tree once the composer
step has installed it.

The core pins of the template stay. The package does not choose the core release, so a package
whose own requirements exclude the selected core fails to solve.

The root composer.json is built in this order:

1. A `path` repository for the copy under `package/`.
2. The package's own repositories, minus any `path` entries.
3. `https://asset-packagist.org`, when the package requires an `npm-asset/` or `bower-asset/`
   package and no repository already names it.
4. The template's repositories, minus any `path` entries.

A composer plugin is added to `config.allow-plugins` under its own name.

When the repository has no composer.json, one is synthesised from its `*.info.yml` files. The
package is the shallowest info file, named `drupal/<machine name>`, with type `drupal-module` or
`drupal-theme`. A dependency written as `project:module` becomes a requirement at `*` on
`drupal/<project>`. Bare names are not required, and the build warns about them, because they are
usually core or suite modules. Each synthesised composer.json is a relaxation with the rule
`package:synthesized-composer`. A suite with several info files under one directory is one package.
The receipt warns with the names of the other modules. A repository with neither a composer.json
nor an info file fails at plan time.

Enabling follows the package. Every module info file outside `test`, `tests`, `fixtures`,
`node_modules` and `vendor` directories is enabled after the profile. Each theme is installed, and
the first one becomes the default theme. A name that is not a machine name is not enabled and is
listed under the receipt's remaining work.

A package has no lock, so it is solved. Under a `frozen` lock policy the build fails with
`LockMismatch`.

## Drush

`drush` defaults to on. When the root does not require `drush/drush`, the build adds `drush/drush`
at `*`. The lock then no longer matches, so the build solves and keeps the locked versions. Set
`drush: false` to turn the default off. Under a `frozen` lock policy the default is off, so the lock is replayed as it is.

When no drush release resolves against the rest of the project, the build leaves drush out and
records a `project:drush` relaxation. Drupal 12.0 is one such case: its Symfony 8 requirement
conflicts with every drush release.

The stock lock does not include drush.

## Request shape

```text
input.project: { kind: 'stock', profile, require? }
             | { kind: 'profile', template?, drush?, require? }
             | { kind: 'repository', omit?, drush?, require? }
             | { kind: 'package', drush?, require? }
```

`source` is required for `profile`, `repository` and `package`, and refused for `stock`. A request with no
`source` and no stock project fails at plan time. An unknown `kind` fails at plan time too.

## Output

The receipt lists each relaxation under `relaxations`. Each warning appears as an event with the
severity `warn`. The tree holds the root composer.json and composer.lock beside the installed
packages.
