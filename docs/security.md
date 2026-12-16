# Security

Buildsmith reads remote content and writes it into a tree. Every check below refuses by throwing a
`BuildsmithError` with a stable code, listed at the end of the page. The checks fall into four
groups: what may leave the tree, where a download may come from, what an archive or patch may
contain, and how much a job may spend.

## Links and Paths

A symlink may not point outside its tree. `linkEscapes(path, target)` refuses a target that is
empty, absolute, or holds a backslash, a NUL byte or a drive letter. It also refuses a target that
climbs above the root when resolved from the link's own directory.

`assertLinksStayInside` follows links through other links, because a second link can leave the tree
even when the first one does not. It refuses a loop and any chain longer than 40 links, and it
throws `PolicyDenied`.

`buildManifest` runs this check on every manifest it builds, so a tree cannot be stored or committed
without it. The memory tree store and `Vfs.commit` both build through `buildManifest`.

`buildManifest` also refuses, with `PolicyDenied`:

- a path that is absolute, holds a backslash or NUL, or has an empty, `.` or `..` segment
- two entries with the same path
- two paths that differ only by case, unless `caseCollisions: 'allow'` is passed
- a path that is both a file and a directory

The git reader applies one more rule to tree entries. It refuses a name that is empty, `.`, `..`,
contains a slash, backslash or NUL, or is `.git` in any case.

## Remote Hosts

Every git and archive download passes a host policy, `allowRemote`. The default,
`publicHttpsRemote`, accepts a URL when all of these hold:

- the scheme is `https:` and the URL has no user name or password
- the host is not `localhost` and does not end in `.localhost`, `.local`, `.internal`, `.lan` or
  `.home.arpa`
- the host is not an IPv6 literal or a name made only of digits and dots
- an IPv4 literal is not loopback, private, link-local, carrier-grade NAT, multicast or reserved

The policy reads the URL. It does not resolve the name, and a public name can point at a private
address. A service that fetches on behalf of its users should also set egress rules at the network
layer, or pass an `allowRemote` that lists the hosts it accepts.

Redirects are followed by hand, up to three. Each hop must be `https:` and must pass `allowRemote`
again. A fourth redirect raises `NetworkFailure`. A refused host raises `PolicyDenied`.

Credentials come from `host.credentials.lease`, requested per host and purpose. A remote that
answers 401 or 403 raises `AuthRequired`.

## Archives

### Zip

The zip reader checks the central directory before it yields an entry, then checks each entry as it
reads it. A refusal throws `ArchiveRefused`, a `PolicyDenied` error whose `detail.rule` names the
rule.

| Rule                                                                             | Refuses                                                                            |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `not-a-zip`                                                                      | Truncated or split archives, and malformed central-directory or zip64 records      |
| `encrypted`                                                                      | Encrypted entries                                                                  |
| `unsupported-compression`                                                        | Any method other than stored and deflate                                           |
| `symlink`                                                                        | Symlinks, unless the caller keeps links; a kept link must stay in the archive      |
| `device-entry`                                                                   | Device, pipe and socket entries                                                    |
| `backslash`, `absolute-path`, `drive-letter`, `path-traversal`                   | Names with a backslash, a leading slash, a drive letter or a `..` segment          |
| `invalid-name`                                                                   | Names that are not UTF-8, or have an empty or `.` segment                          |
| `duplicate-name`, `case-collision`, `overlap`                                    | Equal names, names that differ only by case, and entries that share bytes          |
| `size-mismatch`, `crc-mismatch`                                                  | Sizes or checksums that disagree with the data                                     |
| `archive-too-large`, `too-many-entries`, `entry-too-large`, `expanded-too-large` | A limit from the budget                                                            |
| `ratio`                                                                          | Expansion past 100 times the compressed size, overall and for any file over 64 KiB |

The limits come from the budget. The archive may not exceed `maxTransferBytes`, the entry count may
not exceed `maxFiles`, one entry may not expand past `maxMemoryBytes`, and the total may not exceed
`maxExpandedBytes`.

### Tar and Gzip

Tar archives are read through `@drupflare/untarl`. A limit from that reader raises
`BudgetExhausted`. A malformed archive, a refused path or a disallowed entry type raises
`PolicyDenied`. A tar symlink is kept when it stays inside the tree, and the tree's link check
refuses it otherwise.

`sniffCompression` reads the first bytes and reports `gzip`, `zip`, `tar` or `none`. `gunzip` stops
at the job's expanded-size cap, so a decompression bomb halts near that size instead of filling
memory.

## Packages

Each package installs to the path `installPath` computes from its Composer installer type. A path
that is absolute, contains `..`, lands inside `.git` or is the project root raises `PolicyDenied`.
So does an archive that holds a `.git` entry at any depth. A dist type with no installer raises
`UnsupportedFeature`.

## Patches

`resolveComposerPatches` collects patches and `installLock` applies them.

- A patch downloads over https only, through the same host policy as a package.
- A `sha256` on the patch must match the download. A mismatch raises `IntegrityMismatch`, even under
  `onFailure: 'tolerate'`.
- A patch is capped at 1 MiB, must be valid UTF-8, and must be a unified diff. Binary patches and
  quoted paths are refused.
- A hunk may match with up to two lines of fuzz.
- Every path in a patch stays inside the package. A patch cannot create a file that exists or move
  one that does not.
- `lock: 'frozen'` requires a `sha256` on every patch and raises `LockMismatch` without one.
- The caps are 32 patches per package and 500 per build unless the policy sets others. Past a cap
  the check raises `BudgetExhausted`.

A patch that does not apply raises `Conflict` under `onFailure: 'exit'` and is recorded as failed
under `'tolerate'`.

## Generated PHP

The platform check writes PHP that names each required extension. `generatePlatformCheck`
lowercases the name and accepts letters, digits, `.`, `_` and `-`. Any other character raises
`UnsupportedFeature` before the name reaches a PHP string. The autoload generator applies the same
rule to the autoloader suffix, and escapes every package-supplied string it writes.

## Error Codes

Every error is a `BuildsmithError` with one of ten stable codes. Branch on the code. `remedy` says
what to change, and `retrySafe` says whether the same call can succeed later.

| Code                 | Retry safe | Raised for                                                                                                                                                         |
| -------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `UnsupportedFeature` | No         | A protocol, object format, pack version or zlib option the reader cannot handle; a Composer 1 lock; an installer type with no installer; an unusual extension name |
| `Unsatisfiable`      | No         | A ref the remote lacks; an object missing from a pack; a blob missing from the store                                                                               |
| `LockMismatch`       | No         | A malformed `composer.lock`; a `composer.json` that is not an object; a frozen patch with no `sha256`                                                              |
| `BudgetExhausted`    | Yes        | A counter, memory reservation, byte cap, response size, archive limit, patch cap or deadline past its limit                                                        |
| `ExecutionRequired`  | Yes        | A step that needs code execution the host cannot provide                                                                                                           |
| `IntegrityMismatch`  | No         | A digest that does not match; a failed git object or pack checksum; a zlib stream that does not decode                                                             |
| `AuthRequired`       | Yes        | A remote that answers 401 or 403                                                                                                                                   |
| `Conflict`           | No         | A patch that does not apply under `exit`; a generation another publisher moved                                                                                     |
| `PolicyDenied`       | No         | A refused host; a non-https or credentialed URL; an unsafe path, link or tree entry; an archive refusal                                                            |
| `NetworkFailure`     | Yes        | A failed request; a status other than 401 or 403; more than three redirects; a malformed pkt-line                                                                  |

`publishGeneration` sets `retrySafe` on the `Conflict` it throws, since re-reading the generation
and publishing again resolves it.
