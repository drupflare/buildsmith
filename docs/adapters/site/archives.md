# Archives

The archive module reads zip archives, compresses and decompresses gzip streams, and applies
unified diffs. Every reader runs under an `ArchiveLimits` value, and `defaultLimits(budget)`
derives one from a job's budget. A refusal throws `ArchiveRefused`, a `PolicyDenied` error whose
`detail.rule` names the rule. [Security](../../security.md) lists each rule.

## Zip

`readZip(archive, limits, options)` yields each entry of a zip held in memory or in a `Blob`. An
entry has its path, mode, size, whether it is a directory or a symlink, and `read()` and `stream()`
for its bytes. The central directory is read and checked on the first pull.

`readZipTree(archive, limits, { strip })` yields the files as `{ path, bytes, mode }`, ready to put
in a tree. `strip` removes leading folders: a number removes that many, and `'auto'` removes the
single top folder when every entry sits under one.

```ts
import { defaultBudget } from '@drupflare/buildsmith/core';
import { defaultLimits, readZipTree, type ZipTreeFile } from '@drupflare/buildsmith/archive';

const limits = defaultLimits(defaultBudget('latency'));

export async function filesOf(archive: Uint8Array): Promise<ZipTreeFile[]> {
	const files: ZipTreeFile[] = [];
	for await (const file of readZipTree(archive, limits, { strip: 'auto' })) files.push(file);
	return files;
}
```

`readZip` refuses symlinks unless you pass `links: 'keep'`, and a kept symlink must point inside
the archive. `readZipTree` refuses every symlink. `allowCaseCollision` admits names that differ only
by case, which a case-insensitive filesystem would merge. It is off by default.

## Limits

`defaultLimits` derives these caps from the budget:

- The compressed archive may not exceed `maxTransferBytes`.
- The entry count may not exceed `maxFiles`.
- One entry may not expand past `maxMemoryBytes`, since a whole entry is held in memory.
- The expanded size of all entries may not exceed `maxExpandedBytes`.
- Expansion may not exceed 100 times the compressed size, overall and for any file over 1 MiB.

A count or size cap raises a refusal with a rule such as `archive-too-large`, `too-many-entries`,
`entry-too-large` or `expanded-too-large`. The ratio cap raises one with the `ratio` rule.

## Gzip

`gzip(stream)` compresses a stream. `gunzip(stream, { maxBytes })` decompresses one and stops at
`maxBytes` of output, so a decompression bomb halts near that size. `sniffCompression(head)` reads
the first bytes of an input and returns `gzip`, `zip`, `tar` or `none`.

## Tar

`installLock` reads `tar`, `tgz` and gzip-wrapped tar dists through `@drupflare/untarl`. A limit
from that reader raises `BudgetExhausted`. A malformed archive, an unsafe path or an entry type the
reader refuses raises `PolicyDenied`.

## Patches

`parseUnifiedDiff(text)` parses a unified diff and returns `{ ok: true, files }` or
`{ ok: false, reason }`. It refuses a binary patch, a quoted path and a hunk whose line counts
disagree with its header.

`stripPath(path, depth)` drops `depth` leading components, the way `patch -p<depth>` does. A path
with no components left, or one that leaves the package, is refused.

`applyPatch(files, patchText, depth)` applies a diff to a map of package-relative paths to text. It
is atomic: every file and hunk applies, or the result is `{ ok: false }` and the input map is
unchanged. A hunk may match with up to `MAX_FUZZ` (2) lines of context lost from each end.

```ts
import { applyPatch } from '@drupflare/buildsmith/archive';

const files = new Map([['src/index.ts', 'export const a = 1;\n']]);
const patch = `--- a/src/index.ts
+++ b/src/index.ts
@@ -1 +1 @@
-export const a = 1;
+export const a = 2;
`;

const result = applyPatch(files, patch, 1);
if (result.ok) console.log(result.files.get('src/index.ts'));
else console.error(result.reason);
```

`installLock` applies Composer patches with these same functions. The [Composer](../composer/composer.md) and
[Security](../../security.md) pages cover the patch limits and refusals.
