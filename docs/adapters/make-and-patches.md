# Make and Patches

The make reader reads a Drush Make file and turns it into a plan of projects, libraries and
patches. The reader repairs and skips what it can, and it records each change. The patch adapters
read the patch declarations of other tools: Vaimo's composer-patches, Drush Make, patch-package, and
the `patchedDependencies` and `patch:` entries of npm, Bun, pnpm and Yarn. Each adapter returns a
`PatchSet` that the Composer installer applies. The make reader is exported from
`@drupflare/buildsmith/make`. The patch adapters are exported from `@drupflare/buildsmith/patches`.

## Reading a Make File

`resolveMake(entry, { read, allowRemote?, parseYaml? })` reads the entry file and every file it
includes, then merges them. Includes are read first, so the including file wins. `read` takes a
root-relative path or an https URL and returns the file's text. A file ending in `.yml` or `.yaml`,
or any file whose text starts with `---`, is read as YAML. Any other file is read as INI.

```ts
import { makePlan, resolveMake } from '@drupflare/buildsmith/make';

const files = new Map([
	[
		'site.make',
		[
			'api = 2',
			'core = 7.x',
			'projects[views][version] = 3.0',
			'projects[views][subdir] = contrib',
			'projects[panels][download][type] = git',
			'projects[panels][download][url] = https://git.example.com/panels.git',
			'projects[panels][download][tag] = 7.x-3.10',
			'projects[panels][patch][] = https://example.com/panels-fix.patch',
			''
		].join('\n')
	]
]);

const resolved = await resolveMake('site.make', {
	read: async (path) => {
		const text = files.get(path);
		if (text === undefined) throw new Error(`${path} is not in the example`);
		return text;
	}
});

const plan = makePlan(resolved);
console.log(plan.projects.map((entry) => `${entry.name} ${entry.destination}`));

for (const warning of plan.warnings) {
	console.log(`${warning.file}:${warning.line ?? '?'} ${warning.action} ${warning.reason}`);
}
```

### INI Syntax

| Form                                                                                           | Meaning                                                                    |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `api`, `core`, `includes[]`                                                                    | Top-level values. `includes` lists files to read first                     |
| `projects[name] = 1.0`                                                                         | A project at that version                                                  |
| `projects[name][version] = 1.0`                                                                | The same, with the option table                                            |
| `projects[name][subdir]`, `[type]`, `[directory_name]`, `[destination]`, `[overwrite]`         | Placement options                                                          |
| `projects[name][download][type]`, `[url]`, `[revision]`, `[tag]`, `[branch]`, `[full_version]` | Where the project comes from                                               |
| `projects[name][patch][] = url`                                                                | One patch URL. A keyed form such as `[patch][12345] = url` names the patch |
| `libraries[name]...`                                                                           | The same options for a library                                             |
| `defaults[projects][subdir]`                                                                   | A subdir applied to every project that names none                          |

Repeated keys follow the make file's own rules. A key assigned again becomes a list, and `[]`
always appends. When an option that takes one value is set more than once, the last line wins and
a repaired warning records the earlier lines. An option that takes one value and receives a nested
table or list raises `UnsupportedFeature`.

`parseMakeIni(text, file)` and `parseMakeYaml(value, file)` return one `MakeFile` for one file,
before includes are followed. Use them when the caller reads the file itself.

### Repairs and Skips

The reader repairs a line when the fix is obvious, and it skips a line it cannot read. Both leave a
`MakeWarning` on the resolved make and on the plan. A file's other lines are still read.

| Defect                                                                                 | Action                                             |
| -------------------------------------------------------------------------------------- | -------------------------------------------------- |
| A key missing its `[` or `]`                                                           | `repaired`. The key is read with the bracket added |
| Whitespace inside a key                                                                | `repaired`. The whitespace is removed              |
| A stray `;` or `#` after an unquoted value                                             | `repaired`. The value is read without the marker   |
| A single-value option set more than once, with different values                        | `repaired`. The last line wins                     |
| A line with no `=`, an empty `[]` in the middle of a key, or an unclosed quote         | `skipped`. The line is left out                    |
| A patch list item that is not a plain URL, or a nested patch form such as an md5 field | `skipped`. The other patches are kept              |
| An `api` other than 2                                                                  | `kept`. The file is read with the api 2 rules      |

A file in which no line can be read throws `Unsatisfiable`. The plan adds its own skips for entries
it cannot place: an unknown project type, a download type other than `git`, `file` or `get`, and a
version that is not a release. Those entries are listed as `skipped` in `plan.warnings`, and the
rest of the plan is built.

Each `MakeWarning` has a `file`, the `line` when the file has one, the `text` as written, an
`action` of `repaired`, `skipped` or `kept`, the `repaired` line as read when the action is
`repaired`, and a `reason`.

### YAML

Every file the reader opens is checked the same way. A file is read as YAML when its name ends in
`.yml` or `.yaml`, or when its text starts with `---` after an optional byte-order mark and comment
lines. The name does not matter otherwise, so a `.make` file that holds YAML is read as YAML. The keys
match the INI form. The YAML parser reads every scalar as text unless the caller passes `parseYaml`. A
YAML file that does not parse throws `Unsatisfiable`. A YAML file whose top level is not a mapping
throws `UnsupportedFeature`.

### Includes

An include is a path under the including file's directory or an https URL. A path may not be
absolute, may not climb out of the project, and may not contain shell syntax. A URL include must be
https. `allowRemote(url)` decides which hosts an include may name, and the default is
`publicHttpsRemote`. A relative include inside a remote make file is refused, because it has no
directory to resolve against. The include depth is limited to 8 levels, which is exported as
`MAX_INCLUDE_DEPTH`.

### Refusals

| Raised               | When                                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PolicyDenied`       | An absolute path, a path that climbs out of the project, a `file://` URL, a non-https include, an include `allowRemote` refuses, a relative include in a remote file, shell syntax in a value, or a destination that leaves the tree |
| `Unsatisfiable`      | An include cycle, an include chain deeper than 8, YAML that does not parse, a file with no readable line, or a drupal.org release with no core branch to name it                                                                     |
| `UnsupportedFeature` | A single-value option that receives a nested table or list, or a YAML file whose top level is not a mapping                                                                                                                          |

### The Plan

`makePlan(resolved, { tarballUrl? })` returns a `MakePlan`.

| Field        | Holds                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `core`       | The core entry, when the make names a core                                                                             |
| `branch`     | The core branch the make names, such as `7.x`                                                                          |
| `projects`   | Each project as a `PlanEntry`, with its `kind`, `release`, `download`, `pin` and `destination`                         |
| `libraries`  | The libraries, in the same shape                                                                                       |
| `patches`    | The patches of each entry, keyed by `patchKeyOf(entry)`: the project name, or `library:<name>` for a library           |
| `unpinned`   | Git entries with no `revision` or `tag`. Each stays in the plan and gets a `kept` warning                              |
| `unresolved` | Entries whose tarball URL the `tarballUrl` option did not supply                                                       |
| `warnings`   | The reader's warnings, then the entries the plan skipped, then the `kept` warnings for unpinned entries, in file order |

The plan does not refuse an unpinned git entry. A caller that needs every source pinned checks
`unpinned` and decides for itself.

A project with no `download` block comes from drupal.org, and so does one whose download block has
a `full_version` and no `type` or `url`. Its release name is built from the name, the core branch
and the version, for example `views-7.x-3.0`. The core entry is named `drupal-<version>`. The
default tarball URL is `https://ftp.drupal.org/files/projects/<release>.tar.gz`. Pass `tarballUrl`
to change it. A release of `N.x` gets a `-dev` suffix.

A git project with no `url` takes `https://git.drupalcode.org/project/<name>.git`. A `url` on
`git.drupal.org` is read as the same path on `git.drupalcode.org`, where drupal.org redirects it.

A drupal.org project that names no version has no release in the plan. When it is fetched, the
newest published release on the make's core branch is used. A release with an extra suffix (dev,
alpha, beta, rc) is not chosen. The entry is marked `chosenBy: 'recommended'` in the materialized
result, so the choice is on record.

## Patch Adapters

Each adapter reads declarations and returns a `PatchSet`, which is a map from package name to its
`PatchSpec` list. A `PatchSpec` holds the `url`, the `depth` and the `source` that declared it.

| Function                                         | Reads                                                                | Returns                      |
| ------------------------------------------------ | -------------------------------------------------------------------- | ---------------------------- |
| `vaimoPatchSet({ composerJson, dependencies? })` | `extra.patches` of the root and of each dependency                   | `{ set, sha1 }`              |
| `drushMakePatchSet(entries)`                     | The `patch` URLs of make projects and libraries                      | `PatchSet`                   |
| `patchPackageSet(files, installed?)`             | `patches/<name>+<version>.patch` files, as patch-package writes them | `{ set, local }`             |
| `patchedDependenciesOf(packageJson)`             | `patchedDependencies` at the top level (Bun) or under `pnpm` (pnpm)  | `{ set, local, yarnHashes }` |
| `yarnPatchesOf(descriptors)`                     | Yarn Berry `patch:` descriptors                                      | `{ set, local, yarnHashes }` |

Vaimo labels that map to `{ source, sha1 }` put the sha1 in `sha1` and never in a sha256 field.
Patches from Drush Make and patch-package are depth 1 and carry no digest. A `PatchSpec` gets a
`sha256` only when a source supplies one.

```ts
import {
	patchedDependenciesOf,
	patchPackageSet,
	vaimoPatchSet
} from '@drupflare/buildsmith/patches';

const bun = patchedDependenciesOf({
	patchedDependencies: { 'left-pad@1.3.0': 'patches/left-pad.patch' }
});
console.log(bun.local);

const packagePatches = patchPackageSet(
	[{ fileName: 'left-pad+1.3.0.patch', text: '--- a/index.js\n+++ b/index.js\n' }],
	{ 'left-pad': '1.3.0' }
);
console.log(packagePatches.local);

const vaimo = vaimoPatchSet({
	composerJson: {
		extra: { patches: { 'vendor/pkg': { 'fix a bug': 'https://example.com/fix.patch' } } }
	}
});
console.log(vaimo.set.size, vaimo.sha1.length);
```

### Applying Patches

The patch engine reads each hunk as patch(1) does. A patch cut short at its end is read with its
missing lines as blank context, and it applies only where those lines are blank in the file. When
the old name of a file is not in the package but its new name is, the new name is patched, as with
a `.orig` backup. A patch that names a file missing from the package is still refused, and a
patch's path safety checks are unchanged.

### Local Patches

The patch-package and npm readers return a `local` list for each patch kept in the project. Each
entry names the package, its version and the path. Its `PatchSpec.url` is `local:<path>`. The
Composer installer reads that file through the `patchSources` option of `installLock`, which takes
a path and returns its bytes.

Only the `root`, `file`, `make`, `patch-package` and `package-manager` sources may use a `local:` URL. A
patch that a dependency declares and that names a project file is refused with `PolicyDenied`. Such
a patch needs an https URL.

### Relative Patch Paths

A patch URL in a make file is resolved against that file. An absolute http or https URL is kept as
written. A relative path in a project's make file becomes `local:` followed by its path under the
project root, so the installer reads it from the project. A relative path in a make file read from a URL
resolves against that URL, and it is skipped unless the result is https. A patch with
any other scheme is skipped. Each skip is a warning on the resolved make.

### Refusals

| Adapter         | Refused                                                                                                                                                                         | Error                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Vaimo           | `patches-file`, depth keys such as `patchLevel` or `package-depths`, list-form patches, a patch with an unknown key, a sha1 that is not 40 lowercase hex digits                 | `UnsupportedFeature`                    |
| Drush Make      | A `patch_level` option                                                                                                                                                          | `UnsupportedFeature`                    |
| patch-package   | A scoped or `.dev` package name raises `UnsupportedFeature`. A patch for a version other than the installed one, or a file name the reader cannot parse, raises `Unsatisfiable` | `UnsupportedFeature` or `Unsatisfiable` |
| Bun, pnpm, Yarn | A patch path that is absolute or climbs out of the package, a `patch:` descriptor with no patch file, and a descriptor with a protocol other than `npm:`                        | `UnsupportedFeature`                    |
| Yarn            | A `builtin<...>` patch, which needs yarn to run                                                                                                                                 | `ExecutionRequired`                     |

`ExecutionRequired` means the package manager must run once to write its lock before the lock can be
replayed.
