# Bake

Bake builds the files a worker loads for one CMS version. It reads a pinned tree and writes
`BakedFile` values: a path and its bytes. A caller writes those files to a checkout, uploads them,
or packs them into a payload. Nothing in bake reads the host's file system or runs a shell.

Every bake takes a `BakeInput`, a tree and the blob store that holds its bytes. Some steps also run
PHP. Those take a [PHP Runner](php.md) and a host, and return the same `BakedFile` values.

The bake functions are split in two layers:

- `@drupflare/buildsmith/bake` holds the CMS-neutral steps: the asset, driver, SQL, pack, scrub,
  overlay and payload functions.
- `@drupflare/buildsmith/cms/drupal`, `/cms/wordpress` and `/cms/joomla` hold the rules for one
  CMS. Each exports a site bake, which installs the site and returns its database, and a runtime
  bake, which builds the files the worker loads from that database.

| Module       | Holds                                                                            |
| ------------ | -------------------------------------------------------------------------------- |
| `assets.ts`  | `bakeAssets`, which copies the regular files a browser fetches                   |
| `capture.ts` | `captureBoot`, which records the streams and handles of a booted interpreter     |
| `catalog.ts` | The certified build catalog: parse, fetch a build and check it                   |
| `driver.ts`  | `bakeDriver`, `driverIdentity` and `driverPins`, for the driver map and its pins |
| `image.ts`   | `buildBootImage` and the boot image index format                                 |
| `overlay.ts` | `overlayFiles` and `under`, which write files over a tree and move files         |
| `pack.ts`    | `perFilePack` and `packMember`, the per-file deflate pack                        |
| `payload.ts` | Payload plan, fetch, open, build and manifest checks                             |
| `scrub.ts`   | `scrubSecrets`, which blanks a shipped secret and refuses one it cannot blank    |
| `sql.ts`     | `bakeSql`, which turns a SQLite database into replay chunks                      |

## Assets and Driver Map

`bakeAssets(input, rules)` returns the regular files a browser fetches. A file ships when its
path starts with one of `under`, matches `serve`, and matches none of `skip`. Links and gitlinks
never ship. Files come back in tree order.

`bakeDriver(sources, { cms })` packs the driver map for one CMS. Each `DriverSources` entry is a
pinned tree for one source package: `drupflare/drupflare`, `drupflare/rom` and
`drupflare/stream-http`. The caller chooses the versions. A release passes the versions from its
`composer.lock`. A development build passes the latest code. The map is written as `driver.json`
for Drupal and as `wordpress/driver.json` or `joomla/driver.json` for the other two.

`driverPins(lock)` reads the version and dist of each driver package from a `composer.lock`. It
refuses a lock that lacks one of the three packages.

`driverIdentity(json)` returns a digest of the map, the names of its routes and the permission of
each route. The digest is the first 16 hex digits of the SHA-256 of the map's bytes. A site compares
it to decide whether a compiled container is stale.

```ts
import { bakeAssets, bakeDriver, driverIdentity, driverPins } from '@drupflare/buildsmith/bake';
import type { BakeInput, DriverSources } from '@drupflare/buildsmith/bake';

declare const drupal: BakeInput;
declare const sources: DriverSources;
declare const lock: string;

const shipped = await bakeAssets(drupal, {
	under: ['core/'],
	serve: /\.(css|js|svg)$/,
	skip: [/\/tests\//]
});
const [driver] = await bakeDriver(sources, { cms: 'drupal' });
const pins = driverPins(lock);

console.log(shipped.length, driverIdentity(driver!.bytes).digest, Object.keys(pins));
```

`entryBytes` reads one file and refuses a missing blob or a blob whose length differs from the
tree entry. Both raise `IntegrityMismatch`.

## Packing Files

`perFilePack(input, name, { include, mtime?, limit? })` writes two files: `<name>.pf.bin` and
`<name>.pf.json`. Each included file is deflated on its own, so the reader inflates one file when
PHP opens it. The index holds the offset, the compressed and original lengths, and the storage mode
of each file. `packMember(index, blob, path)` inflates one file from the pack, or returns `null`
when the index has no such path.

The pack refuses a blob over `ASSET_BYTES_LIMIT`, 25 MiB, with `BudgetExhausted`. Split the tree
or narrow `include` to fit.

PHP comments are dropped from packed files, the way the worker's own pack does it. Line numbers stay
the same, and annotation docblocks and `.install` docblocks are kept. Pass `stripComments: false` to
pack files as written.

A pack is served to anyone who asks for it. A file that holds a cloud service account key is refused
with `PolicyDenied`, whatever its name. The Drupal file set also leaves out settings files the bake
did not write, exported configuration and uploads.

## Overlays

`overlayFiles(input, files)` returns a new `BakeInput` with `files` written over the tree. The input
tree is not changed. `under(directory, files)` moves a set of files beneath a directory, which is how
the runtime bakes place their output under `assets/`.

## Secret Scrub

`scrubSecrets(files, rules?)` rewrites each file that a rule names and matches. The default rules
blank the hash salt in `sites/default/settings.php` and `sites/build/settings.php`, and replace it
with an empty value. An empty value makes the site fail loudly instead of sharing one salt with every
deployed site.

After the rewrite, `scrubSecrets` scans every file in the set, including paths no rule names. A salt that
is still present throws `PolicyDenied`. The message names the file and the kind of secret, never the
value. The rewrite matches a line, so a salt the caller rebuilt is still caught.

`scrubbed` in the result lists the files that were rewritten. A clean set returns an empty list.

## Database Chunks

`bakeSql(reader, { rules })` turns an open SQLite database into chunks the runtime replays. It returns
a `manifest.json` and numbered `NNNN.json` chunks. The reader is a small interface:

```text
interface SqlReader {
	query(sql: string): Record<string, SqlValue>[];
}
```

Any SQLite engine can back it. The Node host opens files with `openSqliteReader`. Values are bound as
parameters, not written into the SQL text, so a blob with a NUL byte survives.

Each chunk closes when the first of these budgets is reached:

| Option             | Default | What it bounds                                                                    |
| ------------------ | ------- | --------------------------------------------------------------------------------- |
| `maxStatements`    | 200     | Statements in one chunk                                                           |
| `maxBytes`         | 64 KiB  | Bytes of parameters in one chunk                                                  |
| `maxValueBytes`    | 48 KiB  | Largest single value shipped in one statement; a bigger one is built by appending |
| `maxDdlStatements` | 12      | Schema statements in one chunk, since index builds are not bounded by bytes       |

`SqlRules` lets a CMS change the output. Every hook is optional:

- `schema(object)` returns the SQL to replay for one schema object, or `null` to leave it out.
- `row(table, columns, values)` rewrites one row, or returns `null` to drop it. A changed text value
  stays text.
- `missing(tables)` adds objects the database lacks, which the replay creates.
- `files(read)` returns files written beside the chunks.
- `statistics` controls whether `sqlite_stat1` is replayed. The default is `true`.

## Runtime Bakes

Each CMS has two bakes. The site bake runs the installer and returns the database. The runtime bake
packs the files the worker loads from that database. The runtime bake does not run PHP. It reads the
database through the `openDatabase` option.

### Drupal

`bakeDrupalSite(options)` installs the `standard` profile with the shipping modules and recipes. It
then compiles the Twig templates for the paths in `renderPaths`, which default to `/`, `/user/login`
and `/filter/tips`. It returns:

- `site.sqlite`
- `sites/default/settings.php`
- the compiled Twig files under `sites/default/files/php/twig/`
- `twig-bake.json`, which lists the templates compiled

`targetPhpMinor` is a job input. It sets the class names the Twig bake computes. The container cache
row is not part of the output. It needs a boot under workerd.

The site bake refuses an output that holds a generated secret: the admin password, the hash salt,
the cron key or a database password. The error names the kind, never the value.

`bakeDrupalRuntime(options)` builds the rest:

- the driver map, the browser files of the driver module, and the compiled Twig
- the code pack, `drupal-pf/core`, with every file the runtime can open
- the static files and the CSS and JS aggregates
- the database chunks under `drupal-sql/`
- `anachron.json` when an `anachron` tree is given

A bake into a checkout writes `SHIPPED_ANACHRON` to `src/ops/generated/shipped-anachron.ts`, true
when the site ships anachron. It also writes the database it installed to `assets/drupal/site.sqlite`. It is a
build output: keep it out of git, and out of the files a payload publishes.

With `trace`, the pack holds only the paths a traced run opened. Without it, the pack holds every
file PHP can open. `containerDigest` sets the driver digest the packed containers were baked with.
It defaults to the digest of the driver map.

```ts
import type { BakedFile, BakeInput, DriverSources } from '@drupflare/buildsmith/bake';
import { bakeDrupalRuntime, bakeDrupalSite } from '@drupflare/buildsmith/cms/drupal';
import { openSqliteReader } from '@drupflare/buildsmith/hosts/node';
import type { BudgetMeter, Host, Runner, TreeHandle } from '@drupflare/buildsmith/core';

declare const runner: Runner;
declare const host: Pick<Host, 'blobs' | 'trees'>;
declare const meter: BudgetMeter;
declare const tree: TreeHandle;
declare const source: BakeInput;
declare const driver: DriverSources;

const site: BakedFile[] = await bakeDrupalSite({
	tree,
	runner,
	host,
	meter,
	targetPhpMinor: 5
});

const runtime = await bakeDrupalRuntime({
	tree: source,
	driver,
	site,
	openDatabase: openSqliteReader
});

console.log(runtime.map((file) => file.path));
```

### WordPress

`bakeWordPressSite(options)` installs WordPress into a prepared tree with the SQLite drop-in. It runs
the installer, sets the permalink structure and rewrite rules, and scrubs the database. The scrub
resets the dates, removes transients and the password of the admin user. It returns `site.sqlite`.
The bake throws `PolicyDenied` when the database holds the admin password or one of the salts the
tree was prepared with.

`bakeWordPressRuntime(options)` returns the driver map, the code pack and the database chunks under
`assets/wordpress/`. The pack leaves out `wp-config.php`, which the worker writes at boot with the
site's own salts, and the driver files, which come from the driver map. The bake refuses a pack
that still carries a live salt. A sample placeholder value and an empty value are allowed, and so is
a comment line.

```ts
import type { BakedFile, BakeInput, DriverSources } from '@drupflare/buildsmith/bake';
import { bakeWordPressRuntime, bakeWordPressSite } from '@drupflare/buildsmith/cms/wordpress';
import { openSqliteReader } from '@drupflare/buildsmith/hosts/node';
import type { BudgetMeter, Host, Runner, TreeHandle } from '@drupflare/buildsmith/core';

declare const runner: Runner;
declare const host: Pick<Host, 'blobs' | 'trees'>;
declare const meter: BudgetMeter;
declare const tree: TreeHandle;
declare const source: BakeInput;
declare const driver: DriverSources;

const site: BakedFile[] = await bakeWordPressSite({ tree, runner, host, meter });
const runtime = await bakeWordPressRuntime({
	tree: source,
	driver,
	site,
	openDatabase: openSqliteReader
});

console.log(runtime.map((file) => file.path));
```

### Joomla

`bakeJoomlaRuntime(options)` returns the driver map, the code pack under `assets/joomla/pf/` and the
database chunks under `assets/joomla/sql/`. It takes the database the installer wrote as SQLite
bytes. `configuration.php` is left out of the pack, since the worker writes its own at boot.

WordPress and Joomla also get a site directory, `assets/wordpress-site/` or `assets/joomla-site/`,
with the core CSS, JavaScript and media at the paths the CMS asks for, a `_headers` file and a copy
of the pack. A deploy of that CMS serves that directory as its assets.

```ts
import type { BakedFile, BakeInput, DriverSources } from '@drupflare/buildsmith/bake';
import { bakeJoomlaRuntime } from '@drupflare/buildsmith/cms/joomla';
import { openSqliteReader } from '@drupflare/buildsmith/hosts/node';

declare const source: BakeInput;
declare const driver: DriverSources;
declare const database: Uint8Array;

const runtime: BakedFile[] = await bakeJoomlaRuntime({
	tree: source,
	driver,
	database,
	openDatabase: openSqliteReader
});

console.log(runtime.length);
```

### Patching Drupal Core

`patchDrupalCore(input)` returns the edits Drupal core needs before it runs under the wasm
interpreter. It changes five things:

- Fiber calls in five core files become the synchronous stand-in the interpreter provides.
- A progressive batch yields to the worker through `cfw_batch_yield`.
- Guzzle takes the handler the worker supplies.
- A static cache in the views input-required plugin is reset.
- Bare `call_user_func` calls in a namespace are qualified, since an unqualified call leaves a C
  frame that the interrupt park refuses.

The result holds only the files a patch changed, and the list of paths in `applied`. The patch is
idempotent. Run it on the tree the site is baked from and packed from. Never run it on an uploaded
customer tree.

An anchor the patch looks for is missing when the Drupal release has moved the code around it. That
throws `IntegrityMismatch`, and the patch for that release needs an update.

## Loading a Payload

A payload is the tarball of runtime files a worker or a local checkout loads for one release. It holds
a `manifest.json` and the files the manifest lists, all under `assets/` or `.interp/`.

`fetchPayload(target, options?)` finds the first origin that answers, downloads the payload, checks
it against `SHA256SUMS`, and opens it. A target is a release or a branch:

```ts
import { fetchPayload, PAYLOAD_PLAN, payloadOwnership } from '@drupflare/buildsmith/bake';

const payload = await fetchPayload({ tag: '0.1.0' }, { log: (line) => console.log(line) });

console.log(payload.source.via, payload.manifest.files.length, PAYLOAD_PLAN.length);
console.log(payloadOwnership(payload.manifest.interpreter).length);
```

A target with `tag` reads the CDN origins first, then the GitHub release of the worker repository,
then the branch tips named in `branches`. A target with `dev` reads only the branch tip of that
branch. `origins` and `repo` replace the defaults.

Each download has three attempts, a 120 second timeout, and a fresh request on the retry after a
digest mismatch. The probe of each origin has a 30 second timeout.

`openPayload(tarball)` opens a tarball the caller already holds. It refuses links, a path listed twice,
a path outside `assets/` or `.interp/`, a manifest of another version, and any file whose bytes differ
from the manifest. The expanded size is capped at 512 MiB and the entry count at 100,000.

`buildPayload(input)` is the reverse. It packs a built tree into a tarball, its manifest and the
`SHA256SUMS` line that names it. The build must hold every required path in `PAYLOAD_PLAN`. An optional
path may be absent.

`writeRuntime(root, files, { owned })` from `@drupflare/buildsmith/hosts/node` writes the files into a
checkout. It replaces each owned directory as a whole, so a file the payload dropped does not survive.
It never removes a tracked file, and it leaves a tracked file the payload carries as it is when the
bytes differ. A failed move puts back the moves already made.

`loadRuntime(root, target, options)` from `@drupflare/buildsmith/hosts/node` fetches a payload and
writes it. `writePayload(root, opened, options)` writes a payload the caller already opened with
`openPayload`, so a tarball on disk needs no network. Both read the pack the checkout's source pins in
`src/ops/generated/core-pack.ts` (`pinnedPack(root)`). A payload that carries another pack is refused
with `IntegrityMismatch` before anything is written. Pass `pin` to check against a different pin.

Pass `keep` to leave paths as they are. A payload file under a kept path is not written, and nothing
under it is removed. `writeRuntime` lists those files in `held`.

```ts
import { payloadOwnership } from '@drupflare/buildsmith/bake';
import { writeRuntime } from '@drupflare/buildsmith/hosts/node';

declare const files: { path: string; bytes: Uint8Array }[];
declare const interpreter: string[];

const report = writeRuntime('/path/to/checkout', files, {
	owned: payloadOwnership(interpreter)
});
console.log(report.written.length, report.drifted);
```

### Payload Refusals

| Raised              | When                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `Unsatisfiable`     | No origin answers `SHA256SUMS` for the target                                                 |
| `NetworkFailure`    | A download fails all three attempts                                                           |
| `IntegrityMismatch` | The bytes differ from `SHA256SUMS`, the manifest or a file's recorded size or digest          |
| `Conflict`          | A build lacks a required path, a path lists twice, or a release is not a version              |
| `PolicyDenied`      | A payload would carry a seeded credential: a bcrypt hash, `system.private_key` or a hash salt |

`buildPayload` refuses seeded credentials by default, because Workers assets are public. Pass
`allowSeededCredentials: true` only when the credential is meant to be published.

## Bake a Checkout

`bakeRuntime(workerRoot, options)` in `@drupflare/buildsmith/hosts/node/bake-runtime` bakes one CMS
runtime into a worker checkout and writes the files there. It runs under Bun, from a checkout with
its dependencies installed. A worker script calls it:

```ts
import { bakeBooted, restoreInterpreter } from '@drupflare/buildsmith/hosts/node';
import { bakeRuntime } from '@drupflare/buildsmith/hosts/node/bake-runtime';

declare const root: string;

await restoreInterpreter(root);
await bakeRuntime(root, { cms: 'drupal', log: (line) => console.log(line) });
await bakeBooted(root, { cms: 'drupal' });
```

`restoreInterpreter` downloads the two files of the phasm release this package pins, checks each
size and digest, and builds the variants the runtime imports. A checkout has nothing to configure;
see [The PHP Interpreter](#the-php-interpreter) for how the pin moves.
`bakeBooted` starts the worker under `wrangler dev` and adds the prefill pages and boot images.

The options are:

- `cms`, the CMS to bake.
- `profile`, the Drupal install profile. It defaults to `standard`.
- `modules`, extra Drupal modules to enable. Each must be in the tree.
- `src`, the CMS tree. Without it, Drupal uses the worker's `drupal-src`, and otherwise the tree the
  worker's `composer.lock` names is downloaded.
- `drivers`, the `drupflare`, `rom` and `stream-http` checkouts the driver map is packed from.
- `cache`, the blob store, the fetched sources and the install cache. It defaults to a `bake-cache`
  directory beside the worker.
- `log`, a function that receives one line per fetch or reuse.

Each driver repository comes from the directory you pass, else the checkout beside the worker, else
the latest `master` of `drupflare/<name>`. The bake then writes `driver.json` and the digest module
the worker compiles in, as the worker's own generator does.

The install runs on the PHP WebAssembly interpreter. Its output is stored under a hash of the code,
the drivers, the interpreter and the install settings, so a repeat bake with the same inputs runs no
PHP.

The result holds the stage rows (wall time and process memory), the PHP operations the runner
served, the directories the driver was read from, the pack pins, and the paths written. The bake also
writes the pack pins into the worker's `src/ops/generated/core-pack.ts` and the container digest into
`src/ops/container-digest.ts`.

### Sources From Git

`checkoutSource(spec, options)` from `@drupflare/buildsmith/hosts/node` returns a directory for a
local path or for a git artifact such as `drupflare/worker#master`. The ref can be a branch, a tag or
a full or short commit ID. `hydrateWorker(dir, options)` installs what a fresh worker checkout lacks:
`node_modules` from `bun.lock` and the interpreter.

A bake runs code from the worker checkout. Bake only refs you trust.

### Repack and Check a Checkout

Two functions from `@drupflare/buildsmith/hosts/node` work on a hydrated worker checkout.

```ts
import { checkPackSecrets, repackDrupalSql } from '@drupflare/buildsmith/hosts/node';

const report = await repackDrupalSql(process.cwd());
console.log(report.written.length, report.removed.length);

const { found } = await checkPackSecrets(process.cwd());
if (found.length > 0) process.exit(1);
```

`repackDrupalSql(root)` rebuilds `assets/drupal-sql`, the statements a new site replays, from
`assets/drupal/site.sqlite`. Run it after changing that database. It reads the database in place, so
writes still in the `-wal` file are included.

`checkPackSecrets(root)` searches every file in the checkout's built packs for a Drupal hash salt.
It throws when the checkout holds no pack, so a missing build is never reported as clean.

## Certified Builds

A certified build is a payload tarball for one lane, built ahead of time, so a deploy runs no PHP.
`builds.json` lists them with the title, description, profile, worker commit, size and database rows
of each. `scripts/publish-builds.ts` in this repository writes the tarballs, the manifest and a
release directory per build to a local folder. It uploads nothing.

```ts
import { fetchBuild, fetchCatalog } from '@drupflare/buildsmith/bake';

const catalog = await fetchCatalog();
const payload = await fetchBuild(catalog.builds[0]!.id);

console.log(payload.build.title, payload.manifest.files.length);
```

`fetchBuild` downloads only from the worker CDN origins and checks the size and sha256 before it
opens the tarball.

## Limits

- The asset pack refuses a file set over 25 MiB.
- A payload expands to at most 512 MiB and 100,000 entries.
- Driver map sources must hold regular UTF-8 files. A symlink or a non-UTF-8 file raises
  `UnsupportedFeature`.

## The PHP Interpreter

Every consumer runs one PHP build, and `src/interp/interpreter.lock.json` in this package names it: a
phasm release tag, the size and digest of its wasm and glue, and the digests of the unified module
built from them. Upgrading Buildsmith is how a consumer gets a new interpreter.

Publishing from phasm starts the `Update the PHP Interpreter` workflow here, which re-pins the lock
and opens a pull request on `interp/phasm`. To pin a release by hand:

```sh
bun scripts/interp/repin.ts snapshot-3b56c2b
```

The command downloads the release into `.interp-work/`, builds the unified module and rewrites the
lock. Boot a consumer on the result before merging it, since the build step starts no PHP.

A fresh install downloads from the release, then from the copy phasm puts at
`cdn.drupflare.com/interp/<tag>/`. Keep any release that a published Buildsmith version pins. Editing the unified pass or `src/interp/unified-clone.json` changes the built
module, so it needs a re-pin in the same change.
