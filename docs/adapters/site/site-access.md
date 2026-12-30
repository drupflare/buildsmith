# Site Access

`@drupflare/buildsmith/site` calls the routes a running drupflare site keeps for its owner: rotate
the owner token, recover a lost one, and set a new admin password. It runs on Node, Bun and Workers.
Storing the token stays with the caller. The site needs drupflare worker 1.1 or newer.

```ts
import { resetAdminPassword, rotateOwnerToken } from '@drupflare/buildsmith/site';

declare const current: string;
declare function store(token: string): Promise<void>;

const site = { origin: 'https://site.example' };
const token = await rotateOwnerToken(site, current);
await store(token);

const admin = await resetAdminPassword(site, token);
```

`rotateOwnerToken` makes the old token stop working at once, so store the new one before anything
else. Show the admin password once and do not store it; another call sets a new one.

## A Lost Token

The site keeps only a hash of the token. `recoverOwnerToken` proves write access to the site's
Cloudflare account instead: it hands you a key and a value to write into the site's `CONFIG_KV`
namespace, then presents the matching nonce until the site has seen it.

```ts
import { recoverOwnerToken } from '@drupflare/buildsmith/site';

declare function putKv(key: string, value: string, ttl: number): Promise<void>;

const token = await recoverOwnerToken({ origin: 'https://site.example' }, { writeProof: putKv });
```

A recovery rotates the token, so every other holder of the old one is signed out. A workflow that
persists its steps can call `recoveryProof` and `presentRecoveryProof` itself.

## Delivering Packages

`deliverPackages` uploads prepared packages to a running site, then enables modules. Each package
is planned, sent in blob batches, and committed. The site answers every step, so a refusal comes
back in the result. Only a rejected token or an unreachable origin throws.

```ts
import { deliverPackages, type DeliverOptions, type SiteTarget } from '@drupflare/buildsmith/site';

declare const site: SiteTarget;
declare const token: string;
declare const preparedPackages: DeliverOptions['packages'];
declare const bytesOf: (hash: string) => Uint8Array;

const result = await deliverPackages(site, token, {
	packages: preparedPackages,
	read: async (pkg, file) => bytesOf(file.hash),
	enable: ['key', 'pathauto'],
	label: 'release 12',
	origin: 'git:4f2c1a9'
});
if (!result.ok) console.error(result.failed);
```

`read` is called only for the files the site asks for. Unchanged files are never read.

**Verify modes.** `verify` picks when the site checks that the kernel still boots.

- `each` checks every commit. A failed check rolls back that package alone.
- `last` checks only the final commit. When the check fails, updated packages go back to their
  previous revision and new ones are unmounted, then each is sent again with its own check, so the
  good ones land and the bad one is named. A site without `action=unmount` cannot undo a new
  package; it stays mounted and is listed in `unrestored`.
- `none` never checks. `verified` is false.

Without `verify`, a call with several packages uses `last` on a site that can unmount, and `each` on
one that cannot.

`verified` is true only when a commit that ran the check succeeded.

**Dry run.** `dryRun: true` plans each package and reports `have`, `want`, `wantBytes`, `counts`,
`rowsWritten` and `batches`. It sends no bytes and commits and enables nothing.

**Stop on failure.** `stopOnFailure: true` ends the run at the first failed package. The packages
after it are listed in `notSent`, and no module is enabled.

**Large files.** A file over one request goes in parts when the site's plan gives `partBytes` and
`maxParts`. A file that needs more parts than the site takes is left out of the commit and listed
in that package's `skippedFiles`. The rest of the package still commits, which removes the file from
the site if it was there. `partial: 'refuse'` commits nothing for that package instead.

`read` returns the bytes `file.hash` was taken from. A caller that hashed decoded text returns that
text as UTF-8, not the bytes on disk.

**Enable.** Modules are enabled after every upload, in groups of `enableSize` (default 48). The
site answers 202 while it is busy, and the same request repeats after `Retry-After`. A refused
group is retried one module at a time, so each refusal names its module. A module whose package
failed to upload is not enabled.

**Repeats.** A call that repeats a committed manifest, or enables a module that is already on,
answers as a success.

**Reasons.** `failed[].reason` and each package's `error` are plain text from the site, with URLs
removed. They never carry the owner token.

## Refusals

Every call needs https, except on localhost, and follows no redirect. A refused token is
`AuthRequired`. An unclaimed site or a replica is `Conflict`. A worker without the route is
`UnsupportedFeature`. No error carries a token or a password.
