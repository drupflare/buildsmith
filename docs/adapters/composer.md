# Composer

The Composer adapter reads a `composer.lock`, installs its packages into a tree the way Composer
does, and generates the files Composer writes into `vendor/`. It reads and writes no files itself.
You pass in the parsed lock and the root `composer.json`, and you get back a tree and file text to
add to it.

## Lock

`parseLock(input)` reads a lock from its text or from a parsed object. It raises `LockMismatch` for
malformed input and for a package listed twice, and `UnsupportedFeature` for a Composer 1 lock.

| Function                     | Returns                                                        |
| ---------------------------- | -------------------------------------------------------------- |
| `lockedPackages(lock, opts)` | The `packages` list, or `packages-dev` when `dev` is true      |
| `lockIndex(lock)`            | Every locked package keyed by name                             |
| `describeSkips(lock)`        | The packages that install no files, with the reason for each   |
| `contentHash(composerJson)`  | The hash Composer stores as `content-hash`                     |
| `isLockFresh(json, lock)`    | Whether the lock matches the `composer.json`, with both hashes |

## Installing a Lock

`installLock` downloads each package archive, checks its digest, extracts it to the install path,
applies that package's patches and returns the tree. [Getting Started](../getting-started.md) has a
working call.

| Option        | Meaning                                                                                |
| ------------- | -------------------------------------------------------------------------------------- |
| `dev`         | Installs `packages-dev` too. Default false                                             |
| `allowRemote` | The host policy for downloads. Default `publicHttpsRemote`                             |
| `known`       | Digests from an earlier run, keyed `url#reference` for packages and `url#` for patches |
| `base`        | An existing tree to modify                                                             |
| `pathSources` | Supplies the files of a `path` dist                                                    |
| `onEvent`     | Receives a progress event for each step                                                |
| `signal`      | Cancels the install                                                                    |

GitHub allows an anonymous client 60 API requests an hour, fewer than one Drupal project needs. A
`zipball` URL on `api.github.com` that names a full commit is therefore fetched from
`codeload.github.com`, where the API redirects. With a credential for `api.github.com`, the request
stays on the API.

A `zip` dist reads as a zip archive. A `tar`, `gzip` or `tgz` dist is sniffed: gzip data inflates
and tar data reads as tar. Any other dist type raises `UnsupportedFeature`.

A dist with a `shasum` is checked against it, and a mismatch raises `IntegrityMismatch`. A dist
without one has its sha256 recorded in `known`, so a later run given the same map verifies the
download against it.

The result holds the tree and these lists:

| Field               | Holds                                                           |
| ------------------- | --------------------------------------------------------------- |
| `selected`          | The packages written, with name, version, provenance and digest |
| `skipped`           | The packages that install no files                              |
| `requiresExecution` | Plugins installed as files that still need PHP at install time  |
| `patches`           | Each patch as applied, failed or skipped                        |
| `known`             | The digests learned in this run                                 |
| `stats`             | Requests, bytes, reused blobs, extracted archives and files     |

When the lock contains `composer/installers`, packages with a framework type install to that
framework's path even if the root `composer.json` does not require it.

## Install Paths

Composer chooses a package's install path from its type. `installPath(pkg, root, options)` returns
the path relative to the project root, and `binLinks(pkg, root, options)` returns the links a
package needs in `bin-dir`.

`INSTALLER_TYPES` maps each installer type to its framework and path template, `INSTALLER_FRAMEWORKS`
names the frameworks, and `UNSUPPORTED_INSTALLERS` lists installers the package does not run, with
the reason. The table covers 365 types across 96 frameworks. A type with no entry raises
`UnsupportedFeature`. A path that is absolute, contains `..` or lands in `.git` raises
`PolicyDenied`.

## Generated Files

An install writes the package files. These generators produce the files that make them loadable.
Each returns text for you to add to the tree.

- **`generateInstalled`** returns `vendor/composer/installed.json` and `installed.php`. It takes
  the root project, the packages and whether dev packages are installed. `vendorDir` defaults to
  `vendor`.
- **`generateAutoload`** returns a map from vendor-relative path to file text: `autoload.php`, the
  `composer/` autoload files and `InstalledVersions.php`. It raises `UnsupportedFeature` for an
  autoloader suffix that is not a plain identifier fragment, and `Unsatisfiable` when a classmap
  directory is missing from the tree.
- **`generatePlatformCheck`** returns the PHP that checks the PHP version, the 64-bit requirement
  and each required extension, or `null` when there is nothing to check. `checkPlatform` is `true`
  for the full check or `'php-only'` for the PHP version alone.
- **`applyScaffold`** copies and appends the files `drupal/core-composer-scaffold` writes, for the
  packages in the root's `allowed-packages`, and generates `autoload.php` and `autoload_runtime.php`
  in the web root. It reads each source through `read` and writes each target through `write`, and
  returns what it copied, appended and skipped. It raises `LockMismatch` for a missing source file
  and `PolicyDenied` for a path that leaves the project.
- **`scanClasses(source, tokenize)`** returns the fully qualified names of the classes, interfaces,
  traits and enums in PHP source. You supply the tokenizer.

## Versions and Constraints

`parseConstraint` reads a Composer constraint and `satisfies(version, constraint)` answers `yes`,
`no` or `unknown`. The grammar covers ranges, wildcards, tilde and caret, hyphen ranges, `||` and
`,` groups, `dev-` branches, `as` aliases and stability flags. `unknown` means a clause could not
be judged. `normalizeVersion`, `stabilityOf`, `isBranch` and `normalizeBranch` read a version
string, and `compareNormalized` and `phpVersionCompare` order two normalized versions.

## Patches

`resolveComposerPatches` returns the patch set for a project. It reads the root's `extra.patches`,
the file named by `patches-file`, each dependency's `extra.patches`, and the filters
`ignore-dependency-patches`, `allowed-dependency-patches` and `patches-ignore`. A
`patches.lock.json` you supply is the whole answer.

`checkPatchSet` checks a set against a policy's caps and its frozen-lock rule. [Security](../security.md)
lists the patch refusals.

## Merge Plugin

`readMergePlugin(composerJson)` returns the `extra.merge-plugin` settings with the defaults of
wikimedia/composer-merge-plugin applied. It returns undefined when the section is absent, and throws
`UnsupportedFeature` when `include` or `require` is neither a string nor a list of strings.

`mergeIncludes(composerJson, files)` merges the included files into a copy of the root. `files` maps
project-relative paths to their text. Each include pattern is a `glob()` pattern (`*`, `?`, `[...]`,
no `**`), resolved against the directory of the file that names it. Files merge in alphabetical
order within a pattern. With `recurse`, the merge sections of included files are followed. A file
merges once, so a cycle ends.

Sections merged are `require`, `require-dev` (with `merge-dev`), `conflict`, `provide`, `replace`
(with `merge-replace`), `suggest`, `repositories`, `autoload`, `autoload-dev` (with `merge-dev`) and
`extra` (with `merge-extra`). On a clash the root wins. A differing `require` constraint is a
warning. With `replace` set, the included file wins. A `require` pattern that matches no file throws
`LockMismatch`, and so does an included file that is not a JSON object.

```ts
import { mergeIncludes, readMergePlugin } from '@drupflare/buildsmith/composer';

const root = {
	extra: { 'merge-plugin': { include: ['modules/*/composer.json'] } },
	require: { 'drupal/core-recommended': '^11.0' }
};
const files = new Map([['modules/token/composer.json', '{"require": {"drupal/token": "^1.15"}}']]);

console.log(readMergePlugin(root)?.include);
const merged = mergeIncludes(root, files);
console.log(merged.composerJson, merged.merged, merged.warnings);
```

[Composer Projects](composer-project.md) runs this merge against the installed tree and installs what it adds.

## Loose JSON

`readJsonLoose(text, label)` parses a composer.json as written. When the text does not parse, it
repairs the usual typos and parses again. The repairs are a byte-order mark, `//`, `#` and `/* */`
comments, trailing commas before `}` or `]`, single-quoted strings and bare object keys. Each repair
is one line that names its line number, and it returns `{ value, repairs }`. Nothing is evaluated.
Input that still does not parse throws `UnsupportedFeature`, which names `label` and the line and
column of the first character the grammar rejects.

```ts
import { readJsonLoose } from '@drupflare/buildsmith/composer';

const loose = readJsonLoose(
	"{ 'name': 'vendor/site', // the root\n 'require': {}, }",
	'composer.json'
);
console.log(loose.value, loose.repairs);
```

## Metadata

`metadataUrl(name)` returns the registry metadata URL for a `vendor/name` package and raises
`TypeError` for any other name. `expandMinified` expands the minified version records a registry
returns.
