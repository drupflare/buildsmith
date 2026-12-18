# npm

The npm adapter installs a JavaScript project's packages into a tree from its lock file. It reads
`package-lock.json` (lockfileVersion 2 and 3) and `bun.lock` (lockfileVersion 1 and 2) into one
shape, fetches each tarball once, checks it against the lock's integrity value, and places it where
the lock says. When a project has no lock, the resolver picks versions from the registry and writes
one. The adapter is exported from `@drupflare/buildsmith/npm`.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { installNpmLock, parsePackageLock } from '@drupflare/buildsmith/npm';

const lockText = `{
	"name": "site",
	"lockfileVersion": 3,
	"packages": {
		"": { "name": "site", "version": "1.0.0", "dependencies": { "left-pad": "1.3.0" } },
		"node_modules/left-pad": {
			"version": "1.3.0",
			"resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
			"integrity": "sha512-placeholder"
		}
	}
}`;

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));

const result = await installNpmLock({
	lock: parsePackageLock(lockText),
	host,
	meter,
	policy: {
		lock: 'frozen',
		objective: 'latency',
		compression: { mode: 'auto' },
		trustScope: 'provision',
		budget: meter.budget
	},
	target: { os: 'linux', arch: 'x64' }
});

console.log(result.selected.map((pkg) => `${pkg.location} ${pkg.version}`));
console.log(result.requiresExecution.map((pkg) => pkg.name));
```

The `integrity` in the sample is a placeholder. A real lock carries the `sha512-` digest that the
registry published, and the install fails with `IntegrityMismatch` when the tarball does not match.

## Locks

`parsePackageLock(input)` reads a `package-lock.json` from its text or a parsed object. `parseBunLock(input)`
reads a `bun.lock` from its JSONC text or a parsed object. Both return a `ParsedNpmLock`, so the
installer takes either one.

| Input               | Accepted                | Refused with `UnsupportedFeature`                                   |
| ------------------- | ----------------------- | ------------------------------------------------------------------- |
| `package-lock.json` | lockfileVersion 2 and 3 | lockfileVersion 1 or an unknown version                             |
| `bun.lock`          | lockfileVersion 1 and 2 | another version, or a top-level key or tuple shape it does not know |

A lock that is not valid JSON or JSONC, has no `packages` or `workspaces` map, or has an entry with no
version raises `LockMismatch`. For a `package-lock.json`, the `packages` map is the only source, and the
version 2 `dependencies` tree is ignored. A `link: true` entry becomes a workspace link. A git, file or
URL source is kept as `unsupported` with its reason, and the installer skips it.

`writePackageLock(lock)` writes a `ParsedNpmLock` back as `package-lock.json` (lockfileVersion 3). It
writes two-space JSON with the packages sorted by location. Reading the text back gives the same
packages.

## Installing

`installNpmLock(options)` writes the lock's packages into the tree.

- Each tarball is fetched once per integrity value, and the digest is checked as it streams. The
  integrity may use sha512, sha384, sha256 or sha1. A value the reader cannot use raises
  `LockMismatch`. A tarball that does not match raises `IntegrityMismatch`.
- The first path component of each tarball is removed. The files then sit at the exact location the
  lock names, such as `node_modules/a/node_modules/b`.
- Workspace links become relative symlinks. Each package's `bin` entries become relative symlinks in
  the `.bin` folder beside the package. Executables keep their bit.
- A package is skipped when its `os`, `cpu` or `libc` does not fit `target`, when it is a dev
  dependency and `dev` is off, or when it is optional and `optional` is off. Bundled packages are
  skipped because their files ship in the parent tarball. A package that only skipped packages reach
  is skipped too. Every skip is listed in `skipped` with a `cause` of `platform`, `dev`, `optional`,
  `bundled`, `unsupported` or `orphan`.
- Install scripts never run. A package that defines `preinstall`, `install` or `postinstall` is listed
  in `requiresExecution` with its script names.
- `known` takes the digests an earlier run learned, keyed by integrity. A digest that the blob store
  still holds is reused with no request. `result.known` holds the digests this run learned, for the
  caller to keep.
- A tarball that fails with a 5xx, a 429 or a dropped connection is retried. `retries` defaults to 2,
  and `retryDelayMs` defaults to 250 ms, growing by one step on each retry.
- `optional` defaults to true, and `dev` defaults to false.

On Linux, a package's `libc` list is matched against the target's libc. A target that names none
leaves those constraints unchecked, and the result says so in `warnings`.

### Patches

`patchFiles` takes the files of a project's `patches/` folder, named the way patch-package names
them. A scoped name keeps its scope separator as `+`, so `@types+node+14.0.0.patch` patches
`@types/node`. `++` separates a nested dependency from its parent, so `a++b+1.0.0.patch` patches `b`
under `a`. Each patch applies to the copy at its own location in the tree, and only when the installed
version matches the patch's version.

Each result is listed in `patches` with a status of `applied`, `failed` or `skipped`. A patch is
skipped when `policy.patches` is in `skip` mode, when its package is listed in `skipPackages`, or
when no installed copy matches. A patch that does not apply throws `Conflict` when
`policy.patches.onFailure` is `exit`, which is the default. Under `tolerate`, it is recorded as
`failed` and the install goes on.

## Registry

`npmRegistry({ host, meter, registry?, npmrc?, allowRemote?, cache?, maxDocumentBytes? })` reads
packuments from an npm registry. It asks for the abbreviated form, which carries the versions, the
dist-tags and the fields the resolver reads. Each package name is fetched once.

The registry for a package is the `@scope:registry` entry of `npmrc` when the package is scoped, then
`registry`, then the `registry` key of `npmrc`, then `https://registry.npmjs.org`. Only those keys
of `npmrc` are read. Credentials come from `host.credentials.lease`, one lease per host, and a
redirect to another host asks for its own lease. A request to a host that `allowRemote` refuses
raises `PolicyDenied`. A body over `maxDocumentBytes`, which defaults to 16 MiB, raises
`BudgetExhausted`.

## Resolving

`resolveNpm({ manifest, registry, dev?, meter?, signal? })` turns a `package.json` into a lock. It
returns `{ lock, selected, missing, warnings }`, and `writePackageLock(result.lock)` writes it out.

Each dependency takes the nearest installed version up the `node_modules` chain that satisfies its
range. Otherwise it takes the registry's `latest` tag when that fits, or the highest version that fits.
Deprecated versions are avoided. A dependency is placed at the top level, or under the package that
needs it when the top level already holds a version that does not fit. `overrides` and `resolutions`
apply by name, by `name@range`, or one level under a parent.

A dependency with no version that fits is not an error. It is skipped with an `unsatisfiable` warning,
and a required one is also listed in `missing` with the package that asked for it. Peer dependencies
are checked and never installed, and a peer problem is a warning. A git, file or URL range is a
warning, and so is an override that cannot apply. The resolver throws `Unsatisfiable` only when the
root `package.json` is not an object.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { npmRegistry, resolveNpm, writePackageLock } from '@drupflare/buildsmith/npm';

const host = createMemoryHost();
const meter = new BudgetMeter(defaultBudget('latency'));

const resolved = await resolveNpm({
	manifest: { name: 'site', version: '1.0.0', dependencies: { 'left-pad': '^1.3.0' } },
	registry: npmRegistry({ host, meter }),
	meter
});

for (const entry of resolved.missing) console.error(entry.name, entry.range, entry.requiredBy);
console.log(writePackageLock(resolved.lock));
```

## Errors

| Raised               | When                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| `IntegrityMismatch`  | A tarball does not match its integrity value                                                              |
| `LockMismatch`       | A lock is not JSON or JSONC, has no `packages` or `workspaces` map, or has an entry the reader cannot use |
| `UnsupportedFeature` | A lockfileVersion the reader does not read, or a `bun.lock` key or tuple shape it does not know           |
| `PolicyDenied`       | A host, path or link the policy refuses, or a registry host that `allowRemote` refuses                    |
| `Conflict`           | Two packages write the same file, or a patch does not apply under `onFailure: 'exit'`                     |
| `Unsatisfiable`      | The root `package.json` is not an object                                                                  |
| `NetworkFailure`     | A registry answer is missing or malformed, after the retries                                              |
| `BudgetExhausted`    | A registry body or a tarball passes a limit on the meter                                                  |
