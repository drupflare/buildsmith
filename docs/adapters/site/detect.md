# Detect

Detection reads a project tree and reports what it holds: the CMS and its version, the kind of
project, where the project starts, the webroot, the database dump and the files directory. It runs
no PHP and reads only the marker files it needs. A consumer calls it before it creates a site, so
the result can show a person what was found and what to check.

Two functions cover the path from an upload to a result. `readSiteArchive` stores a zip, tar or
gzipped tar as a tree. `detect` reads that tree.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { detect, readSiteArchive } from '@drupflare/buildsmith/project';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';

declare const upload: Uint8Array;

const host = createMemoryHost();
const manifest = await readSiteArchive(upload, host, new BudgetMeter(defaultBudget('latency')));
const found = await detect(manifest, host);
```

`readSiteArchive` takes a `Uint8Array` or a `ReadableStream<Uint8Array>`, the host, and a
`BudgetMeter`. `detect` takes the manifest and a host with a blob store.

## Archives

`readSiteArchive` accepts a zip, a tar or a gzipped tar. The whole upload is held in memory so the
zip central directory can be read, and its size counts against the transfer and working memory
budgets. Each file is written to the blob store as it is read. A symlink is kept when its target
stays inside the tree and refused when it leaves.

An archive at the top level can hold other archives. A nested zip, tar or gzipped tar expands into
a folder named after it: `code.tar.gz` becomes `code/`, and `site/files.tar` becomes `site/files/`.
Only one level expands, under the same budget as the top-level archive. A `.sql.gz` is not treated
as an archive and stays a file.

Paths keep the archive's own layout. A hosting backup with a `public_html` folder beside a `mysql`
folder keeps both, and `detect` finds the webroot inside it.

A refused archive names the rule it broke in its message: `path-traversal`, `absolute-path`,
`expanded-too-large`, `ratio`, and the others listed in `src/archive/limits.ts`. A symlink whose
target leaves the tree, and a path with an empty, `.` or `..` segment, fail with `PolicyDenied`.
An upload that is none of the three formats fails with `UnsupportedFeature`.

## What detection reads

Detection looks for a CMS core first. A Drupal 8 or later tree has `core/lib/Drupal.php`, and its
version comes from `const VERSION`. A Drupal 7 tree has `includes/bootstrap.inc`, and its version
comes from `define('VERSION', ...)`. A WordPress tree has `wp-includes/version.php`. A Joomla 4 or
later tree has `libraries/src/Version.php`, and its version joins the major, minor and patch
constants.

Without a core, detection reads extension markers. A Drupal module, theme or profile has an
`*.info.yml` file with a `type:` line, or a Drupal 7 `*.info` file with `core = 7.x`. A WordPress
theme has a `style.css` with a `Theme Name:` header. A WordPress plugin has a main PHP file, named
after its folder, with a `Plugin Name:` header. A Joomla extension has an XML manifest whose name
starts with `mod_`, `plg_`, `com_` or `tpl_`, or whose name is `templateDetails.xml`.

Without a core or an extension marker, detection reads `composer.json`. A version in
`composer.lock` beats a constraint in `composer.json`. The Drupal and WordPress core packages are
recognized by name.

When a tree holds more than one core or extension root, detection picks the shallowest and adds a
problem that names the others. The root of a project is the nearest folder with a `composer.json`
above the anchor. A folder that holds every file in the tree also counts as the root, so a release
archive with one top folder reads as the project itself.

## The result

```ts
import type { DetectionProblem } from '@drupflare/buildsmith/project';

interface Detection {
	cms: 'drupal' | 'wordpress' | 'joomla' | 'unknown';
	version?: string;
	kind: 'site' | 'project' | 'profile' | 'module' | 'theme' | 'plugin' | 'unknown';
	root: string;
	webroot: string;
	profile?: string;
	hasLock: boolean;
	dbDumpPath?: string;
	filesPath?: string;
	problems: DetectionProblem[];
}
```

`root` and `webroot` are relative to the tree. `root` is `''` for the tree root. `webroot` is
relative to `root`, and `''` means the root is served. A module, theme, plugin or profile
repository has an empty `webroot`.

`version` is set only when the tree states an exact version. A constraint such as `^10.3` from
`composer.json` leaves it unset. `profile` is set for a profile repository, from the name of its
info file. Detection does not read the install profile of an installed site.

`dbDumpPath` is the largest `.sql` or `.sql.gz` file that holds a `CREATE TABLE` statement.
Detection skips paths under `vendor`, `core`, `contrib`, `test` and `tests`. It reads at most 16 MiB
of each candidate, and treats a dump with no `CREATE TABLE` in that range as having none.

`filesPath` is the Drupal `sites/default/files` folder, the WordPress `wp-content/uploads` folder,
or the Joomla `images` folder under the anchor. Drupal and WordPress folders are found anywhere in
the tree, so a files archive nested beside the code is found too.

Each entry of `problems` has a `message` for a person and a `code` for a program. A wrapper folder
is not a problem.

| `code`                | Added when                                |
| --------------------- | ----------------------------------------- |
| `several-roots`       | More than one candidate was found         |
| `invalid-json`        | A composer JSON file does not parse       |
| `unreadable-dump`     | A `.sql` file could not be read           |
| `dump-without-tables` | No `.sql` file holds a `CREATE TABLE`     |
| `no-cms`              | No CMS core, extension or project is here |
| `dump-without-site`   | Several sites, and a dump names none      |

## Multisite Trees

A Drupal tree with a `sites/<dir>/settings.php` file reports `sites`, one entry for each site. An
entry has the folder name as `siteDir`. `hosts` lists the names the site answers to, primary first.
The names come from `sites/sites.php`, or from the folder name when it has a dot in it. `aliases` is
`hosts` without the primary. The entry also has `filesPath`, `privatePath` and `configDir` when those
folders are in the tree, and `databaseName`, the `database` value from settings.php.

settings.php is read as text and never run. Only the database name is kept. No account, host or salt
appears in the result or in a problem.

A site's `database` is the largest dump with a `CREATE TABLE` whose database name matches its
`databaseName`. The name comes from the `USE`, `-- Database:` or `-- Host: ... Database:` header of
the dump. A dump with no such header is matched by its file name. A dump that matches no site is not
assigned to one. When the tree has more than one site, that dump is reported as `dump-without-site`.

`file_private_path` and `config_sync_directory` resolve from the Drupal root, the folder above
`sites`. An absolute path is not mapped to the tree.

The top-level `filesPath` and `dbDumpPath` keep their meaning: one files folder and one dump. A
one-site tree reports one entry in `sites` and its top-level fields do not change.

## Inspecting an Upload

`inspectArchive(source, host, options?)` answers the same questions for a `zip`, `tar`, `tar.gz`,
`sql` or `sql.gz` file without unpacking it. The source is read by range, so it can stay in R2:

```ts
import type { Host } from '@drupflare/buildsmith/core';
import { inspectArchive } from '@drupflare/buildsmith/project';

declare const bucket: R2Bucket;
declare const object: R2Object;
declare const key: string;
declare const host: Host;

const source = {
	size: object.size,
	read: async (offset: number, length?: number) =>
		(await bucket.get(key, { range: { offset, length } }))!.body
};
let step = await inspectArchive(source, host);
while (!step.done) step = await inspectArchive(source, host, { from: step.state });
```

A zip answers in one call, from its directory. A `tar` or `tar.gz` needs one pass, which each call
takes `stepBytes` of (256 MiB by default) before it returns `state`. The state is plain data and
survives `structuredClone`. Only the files detection reads are written to `host.blobs`.

The report has `format`, the detection fields, `entries` and expanded `bytes`, `composer`, `uploads`,
`code`, `dumps` with the chosen one first, `database`, `largestBytes`, and `nested`, the archives
inside this one, which are listed and not opened. `database` is the path and size of the dump that
detection chose, and is absent when no SQL file holds a table. A `sql.gz` is not inflated past its
head, so its `bytes` is the compressed size. An archive of uploaded files alone reports
`cms: 'unknown'`.

## Limits

Detection reads each marker file whole. Dump scanning stops at the first `CREATE TABLE` and reads
at most 16 MiB of each candidate. The site's install profile is not read, because its location in
an export is not checked here.

A Joomla component maps to `unknown`, because `kind` has no component value. A WordPress theme or
plugin is found only when its folder name and main file match the conventions above.

## Importing an Upload

`importArchive(source, host, options?)` unpacks the same sources into a tree, with the same steps and
`state` as inspection. `divert` claims the files that must not enter the tree, such as uploads and
database dumps, and streams each to a sink of yours:

```ts
import type { Host } from '@drupflare/buildsmith/core';
import { importArchive, type ArchiveSource } from '@drupflare/buildsmith/project';

declare const bucket: R2Bucket;
declare const source: ArchiveSource;
declare const host: Host;

const step = await importArchive(source, host, {
	divert: ({ path, size }) =>
		path.includes('/sites/default/files/')
			? async (body) => {
					// r2 takes a stream only when it knows the length
					const fixed = new FixedLengthStream(size);
					await Promise.all([
						body.pipeTo(fixed.writable),
						bucket.put(path, fixed.readable)
					]);
				}
			: undefined
});
```

The entry passed to `divert` has `siteDir` when its file sits under `sites/<dir>/`, the folder name
only. `sites/all` does not count.

Files up to 1 MiB are read first and handed to their sinks four at a time. A larger file streams to
its sink while the read waits. A call returns after `stepBytes` or after `stepFiles` files, 5000 by
default, whichever comes first: each diverted file is a request of yours, and a Worker allows a
limited number of them per call.

A step that fails is run again from the same `state`, so a sink receives the same entry with the same
bytes and has to leave the same result when it writes twice. Every other file is streamed into
`host.blobs`. The Durable Object store writes it in 1 MiB rows. The R2 store holds it whole, so in a
Worker divert anything over 64 MiB when the tree goes to R2. The last call returns
`{ done: true, tree, files, diverted }`. A bare `sql` or `sql.gz` upload is one entry named
`database.sql` or `database.sql.gz`.

A call ends only between files, so one file has to fit in one call's CPU time. Set
`limits.cpu_ms` to 300000 for a Worker that imports. On a deployed Durable Object, 1 GiB of
half-compressible data took 16.5 s of CPU, and the default limit is 30 s.
