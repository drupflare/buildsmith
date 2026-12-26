# Joomla

The `./cms/joomla` module prepares Joomla 3 to 6 trees, reads extension packages, and runs Joomla's own installer code through a runner. It does not emulate installer scripts in TypeScript.

## Pinned releases

`JOOMLA_RELEASES` pins one full package per major:

| Major | Version | Archive | Digest source                      |
| ----- | ------- | ------- | ---------------------------------- |
| 3     | 3.10.12 | ZIP     | computed from the downloaded asset |
| 4     | 4.4.14  | ZIP     | GitHub release asset digest        |
| 5     | 5.4.12  | ZIP     | GitHub release asset digest        |
| 6     | 6.2.0   | tar.gz  | the digest the Worker lock pins    |

`fetchJoomlaTree(major, options)` downloads the pinned package through the guarded fetch, checks its SHA-256 before it reads the bytes, and stores the unpacked distribution as a tree. A single top folder is stripped; the Joomla 6 tarball has none.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { fetchJoomlaTree } from '@drupflare/buildsmith/cms/joomla';

const host = createMemoryHost();
const { tree, files } = await fetchJoomlaTree(6, {
	host,
	meter: new BudgetMeter(defaultBudget())
});
```

## Extension sources

`resolveExtension(source, options)` turns one of four sources into an `ExtensionPackage`:

- `archive`: a ZIP or gzipped tar at a URL, with an optional `sha256` pin.
- `update`: an update server feed. The newest release that targets the Joomla major is downloaded.
- `directory`: files the host has already read from disk, with paths relative to the package root.
- `git`: a remote and ref, fetched through the git module.

Every download goes through `guardedFetch`: https only, and each redirect hop must pass `publicHttpsRemote`. Private names and addresses are refused.

The package manifest is the root-level XML file whose root element is `extension`, `install`, or `mosinstall`. The XML reader never resolves entities; a DOCTYPE is noted and skipped. Legacy 1.x manifests are read and reported in `notes`.

`manifest.roots` lists where Joomla writes the extension: `components/<element>` and `administrator/components/<element>` for components that declare site or administration files, `plugins/<group>/<element>` for plugins, and the client-specific roots for modules, templates, and languages. A package has no roots of its own.

## Installing a site

`installJoomla(options)` runs one job on a runner. The job's trusted PHP script:

1. Boots the installation application, the same way the CLI entry does.
2. Runs the installer models in the order the installer command runs them.
3. Starts a second PHP process for the packages. That process boots the administrator application, loads the extension namespace map, and calls `Installer::install()` for each package. It writes the map again after each package.

The map load is required. The administrator application's `execute()` is what loads it, and this process never calls `execute()`. Without the load, `Installer::install()` fails in the extension plugins with `Class ... not found`, even when their files are in the tree.

With MySQL 8.0 and Joomla 6.2.0, a site installs, its front page returns HTTP 200, and a component's install script runs.

The database password reaches the job through `input.secrets` and nowhere else. The administrator password is generated for each install and returned to the caller.

```ts
import { installJoomla, type InstallJoomlaOptions } from '@drupflare/buildsmith/cms/joomla';

declare const tree: InstallJoomlaOptions['tree'];
declare const host: InstallJoomlaOptions['host'];
declare const runner: InstallJoomlaOptions['runner'];
declare const meter: InstallJoomlaOptions['meter'];
declare const password: string;
declare const pkg: NonNullable<InstallJoomlaOptions['extensions']>[number];

const outcome = await installJoomla({
	tree,
	host,
	runner,
	meter,
	site: {
		name: 'Example',
		adminName: 'Administrator',
		adminUser: 'admin',
		adminEmail: 'admin@example.invalid'
	},
	database: {
		host: '127.0.0.1',
		port: 3306,
		name: 'joomla',
		user: 'joomla',
		password,
		prefix: 'jos_'
	},
	extensions: [pkg]
});
```

The install refuses a tree that already has a `configuration.php`. A Joomla 3 tree is refused for now, because its installer models are a separate script.

## Database

The installer needs MySQL or MariaDB. Joomla has no SQLite driver. The PHP process needs the `mysqli` extension.
