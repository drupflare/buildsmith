# WordPress

The WordPress adapter builds a site tree from a pinned core release, the driver's bridge, and any
number of plugins and themes. It writes `wp-config.php` with fresh salts and installs the site
through the runner, then activates the packages through WordPress's own plugin API. The bridge sends
WordPress's queries to the consumer's MySQL or MariaDB translator, so the database lives there and
not in the tree.

Import the adapter from `@drupflare/buildsmith/cms/wordpress`.

## Prepare the tree

`prepareWordPress` fetches the core archive, resolves each package, lays in the driver map, and returns
the tree entries. It does not run PHP.

```ts
import { prepareWordPress, WORDPRESS_CORE } from '@drupflare/buildsmith/cms/wordpress';

declare const host: Parameters<typeof prepareWordPress>[0]['host'];
declare const driver: Parameters<typeof prepareWordPress>[0]['driver'];

const prepared = await prepareWordPress({
	origin: 'https://site.example.test',
	core: WORDPRESS_CORE,
	driver,
	packages: [
		{ from: 'wporg', type: 'plugin', slug: 'hello-dolly', version: '1.7.2' },
		{
			from: 'url',
			type: 'theme',
			slug: 'example-theme',
			url: 'https://themes.example.test/example.zip'
		}
	],
	php: '8.5',
	host
});
```

`WORDPRESS_CORE` pins WordPress 7.1.4 by commit and archive digest. `driver` is the map that
`bakeDriver(sources, { cms: 'wordpress' })` returns, keyed by tree path. It must include
`wp-content/db.php`, or `prepareWordPress` refuses.

### Package sources

Each package names one source.

| `from`  | Fields                                                | Verification                                                                                                               |
| ------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `wporg` | `slug`, `type`, optional `version`, optional `digest` | Latest version when `version` is omitted. The archive comes from WordPress.org and is checked against `digest` when given. |
| `url`   | `url`, optional `digest`                              | The archive is checked against `digest` when given.                                                                        |
| `local` | `files`                                               | The files come from the caller. No fetch runs.                                                                             |
| `git`   | `remote`, `ref`                                       | Fetched through the repository adapter. Symbolic links and submodules are refused.                                         |

A package's `Requires Plugins` header adds the named plugins to the set, resolved from the catalog
passed in `catalog`. A plugin that no source supplies raises `Unsatisfiable`. A `Requires PHP` or
`Requires at least` header the target does not meet produces an entry in `warnings`. The install
continues.

Activation order follows the dependency order: a plugin's dependencies come before the plugin.

### Layout

| Path                         | Contents                                           |
| ---------------------------- | -------------------------------------------------- |
| `/`                          | WordPress core                                     |
| `wp-content/plugins/<slug>/` | Plugins                                            |
| `wp-content/themes/<slug>/`  | Themes                                             |
| `wp-content/db.php`          | The bridge, from the driver map                    |
| `wp-config.php`              | Database settings, eight salts, and site constants |

Each salt is 32 random bytes in hex, generated for each call to `prepareWordPress`.

### Projects with their own layout

A request with a `source` is a project. Buildsmith installs its `composer.json` and `composer.lock`
without running scripts or plugins, then reads the layout from the file. Core goes where
`extra.wordpress-install-dir` says (`web/wp` in Bedrock), and content goes where the plugin
installer path puts it (`web/app` in Bedrock). A config the project ships is kept as it is. When the
tree has no `wp-config.php` beside core or one level above it, Buildsmith writes one that reads the
database values and salts from the environment. The driver lands in the content directory.

The project's config reads its settings from the environment. The site origin, the bridge database
values and eight fresh salts go to both jobs as secrets, by name, and never into the tree. A
project takes its core and plugins from `composer.json`, so `input.packages`, `input.catalog` and
`input.core` are refused with a project source.

A stock request keeps the layout above.

## Install and activate

`installWordPress` runs two jobs on the prepared tree. The first runs `wp_install` and writes the
administrator's user ID to the report. The second activates the packages in order and, when `theme`
is given, switches to it. When the config declares multisite, the first job runs `install_network` and `populate_network`
and writes the main site's row, so the install is a network with one site. The second job starts
from the tree the first job left. Both jobs reach the
same translator database.

```ts
import { installWordPress, type prepareWordPress } from '@drupflare/buildsmith/cms/wordpress';
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';

declare const prepared: Awaited<ReturnType<typeof prepareWordPress>>;
declare const runner: Parameters<typeof installWordPress>[0]['runner'];
declare const blobs: Parameters<typeof installWordPress>[0]['host']['blobs'];
declare const trees: Parameters<typeof installWordPress>[0]['host']['trees'];
declare const tree: Parameters<typeof installWordPress>[0]['tree'];

const outcome = await installWordPress({
	tree,
	activate: prepared.activate,
	theme: 'example-theme',
	site: { name: 'Example', origin: 'https://site.example.test', adminName: 'owner' },
	runner,
	host: { blobs, trees },
	meter: new BudgetMeter(defaultBudget('economy'))
});

console.log(outcome.report.userId, outcome.report.activated);
```

The administrator password is generated inside the install job and passed as a secret. It is not
written to the report.

The report has `userId`, `activated`, `phpVersion`, and `blogInstalled`. `outcome.tree` is the
digest of the tree after activation, ready for the next step.

A job that exits non-zero raises `ExecutionRequired` with the last lines of its stderr. A job that
finishes without writing its report raises `IntegrityMismatch`.

### Activation

The activation job loads each plugin's main file and calls `activate_plugin` with activation hooks
enabled. Plugins that register an activation hook at the top of their main file run it during
activation.

Some plugins check whether the request is a multiple-plugin activation and skip their setup redirect
when it is. The job sets the `activate-multi` request flag before activation, so a plugin that
redirects to a setup screen does not exit the job.

## What the adapter does not do

The adapter does not pack the tree or serve it. Packing and the runtime adapters are separate
modules. It does not configure a web server, cron, or outbound mail.
