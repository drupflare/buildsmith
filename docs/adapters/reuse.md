# Reuse

`installPrepared` installs a lock with as little work as it can. It keys each install by its inputs.
An exact repeat returns the stored tree without a request. A run that has the record of an earlier
install fetches only the packages that were added or changed. Every path returns the same manifest
that a clean `installLock` returns for the same inputs.

```ts
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import {
	createMemoryPreparedStore,
	installPrepared,
	parseLock
} from '@drupflare/buildsmith/composer';
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import type { Policy } from '@drupflare/buildsmith/core';

declare const lockText: string;
declare const composerJson: Record<string, unknown>;
declare const policy: Policy;

const host = createMemoryHost();
const store = createMemoryPreparedStore();
const lock = parseLock(lockText);
const options = {
	lock,
	composerJson,
	host,
	meter: new BudgetMeter(defaultBudget('latency')),
	policy,
	store
};

const first = await installPrepared(options);

const next = await installPrepared({
	...options,
	meter: new BudgetMeter(defaultBudget('latency')),
	previous: first.record
});

console.log(next.mode);
```

`mode` reports the path taken: `hit`, `delta` or `full`.

## Keys

The key covers the inputs that change the tree:

- the lock's packages and dev packages, with each entry as written
- the platform entries of the lock
- the root `config` and `extra`, which set the vendor and bin directories and the installer paths
- the patch set, with the digest of each project patch file
- the patch policy fields `mode`, `onFailure` and `skipPackages`
- the digest of a base tree, when one is given
- the transform version

A key that matches a stored record returns that record when every blob in its tree is still
present. Otherwise the run continues to the next path.

## Delta installs

Pass `previous` to reuse an earlier record. Each installed package has an identity: its lock entry,
its install path, its dev flag and its patches. A package whose identity matches keeps its files.
The rest is removed from the base tree and fetched again.

The delta path is skipped and the install runs in full when:

- a blob in the previous tree is missing
- the call sets a `base` tree of its own
- a changed package would write into the directory or bin link of a kept package

Archives that the previous run fetched are reused from the blob store, so a changed package with an
unchanged URL and reference does not download again.

## Stores

`PreparedStore` maps a key to a record. `createMemoryPreparedStore` keeps records in memory for the
life of the process. A host that keeps records across runs implements the same two methods, `get`
and `put`. The record holds the manifest digest and the package identities, not the file bytes.
Those stay in the blob store.
