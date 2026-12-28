# Persistent Hosts

A host keeps blobs and trees between runs. The memory host holds them in process. The Node host
keeps them on a local directory. The Cloudflare hosts keep them in an R2 bucket or in Durable
Object SQLite. Each one provides the same `BlobStore` and `TreeStore` contracts, so a build can move
between them without changes to the calling code.

## Node

`createNodeHost` builds a host on a directory. It uses the global `fetch` and holds no credentials.

```ts
import { createNodeHost } from '@drupflare/buildsmith/hosts/node';

const host = createNodeHost({ root: '/var/cache/buildsmith' });
```

Blobs sit at `<root>/<algorithm>/<2 hex>/<rest>`, and manifests use the same layout under their
digest. `createFsBlobStore(root)` and `createFsTreeStore(root)` return the two stores on their own.

Writes go to a temp file under `<root>/tmp`. The file is renamed into place once its digest matches
the expected one. A mismatch removes the temp file and raises `IntegrityMismatch`.

The store never follows a link. Each directory below the root is checked with `lstat`, and each
blob is opened with `O_NOFOLLOW`. A link in either place raises `PolicyDenied`. The root itself may
be a link, because the caller chose it.

## R2

`createR2BlobStore(bucket, { prefix })` stores blobs in an R2 bucket. The bucket is typed by a small
structural interface, so the module does not import Workers types.

```ts
import { createR2BlobStore, type R2BucketLike } from '@drupflare/buildsmith/hosts/cloudflare';

declare const env: { ARTIFACTS: R2BucketLike };

const blobs = createR2BlobStore(env.ARTIFACTS, { prefix: 'site/' });
```

Keys follow the same layout as the Node store, after the prefix. The key depends on the digest, so
the store reads each blob whole before it writes. The limit is 256 MiB per blob. A larger blob raises
`BudgetExhausted` and nothing is written.

## Durable Object SQLite

`createDoBlobStore(sql)` and `createDoTreeStore(sql)` store blobs and manifests in the SQLite
storage of a Durable Object. Each store creates two tables on first use, `buildsmith_blobs` and
`buildsmith_chunks`.

```ts
import {
	createDoBlobStore,
	createDoTreeStore,
	type DoSqlStorage
} from '@drupflare/buildsmith/hosts/cloudflare';

// inside a Durable Object, this is this.ctx.storage.sql
declare const sql: DoSqlStorage;

const blobs = createDoBlobStore(sql);
const trees = createDoTreeStore(sql);
```

A row holds at most 2 MB, so each blob is written as 1 MiB chunks, as they arrive. The size row is
written last, so a blob cut short by an error does not read back. A put holds one chunk in memory,
and the 256 MiB limit of the R2 store does not apply. Reading a blob whole still takes its size in
memory.

## One class per heavy role

Objects of one class can share an isolate and its memory limit. Give each role that holds much
memory its own Durable Object class: the object that runs PHP, the solver and the unpack lanes.

`host.solver` moves the dependency solve, which holds every candidate version at once, to another
object. A stub with a `solve` method is enough:

```ts
import { solveComposer } from '@drupflare/buildsmith/composer';
import { BudgetMeter } from '@drupflare/buildsmith/core';
import type { Host, SolveRequest } from '@drupflare/buildsmith/core';
import {
	createDoBlobStore,
	workerBudget,
	workerFetch,
	type DoSqlStorage
} from '@drupflare/buildsmith/hosts/cloudflare';

// the body of `solve(request)` on the solver class
declare const sql: DoSqlStorage;
function solve(request: SolveRequest) {
	return solveComposer(request, {
		host: {
			fetch: workerFetch,
			blobs: createDoBlobStore(sql),
			credentials: { lease: async () => null }
		},
		meter: new BudgetMeter(workerBudget)
	});
}

// in the object that runs the build
declare const stub: NonNullable<Host['solver']>;
const solver: Host['solver'] = stub;
```

Two builds in the PHP class can still land in one isolate. They share module scope, so
`claimIsolate` tells the second one, which then moves to a new object id:

```ts
import { claimIsolate } from '@drupflare/buildsmith/hosts/cloudflare';

declare const objectId: string;
const release = claimIsolate(objectId);
if (!release) throw new Error('isolate taken: retry under a new object id');
try {
	// boot PHP and build
} finally {
	release();
}
```

## Unpacking on lane objects

A Durable Object isolate has 128 MB, and an install that downloads and extracts every package in
one object can pass it. `laneUnpacker` moves that work to other objects. Each lane downloads zip
archives, inflates them and sends the files to the coordinator over RPC in batches of at most
2 MiB, and `drupal/core` is split across eight tasks. Set it as `host.unpacker`.

```ts
import { defaultLimits } from '@drupflare/buildsmith/archive';
import type { BlobStore } from '@drupflare/buildsmith/core';
import { workerBudget, type DoSqlStorage } from '@drupflare/buildsmith/hosts/cloudflare';
import {
	createUnpackStore,
	laneUnpacker,
	unpackTasks,
	type UnpackBatch
} from '@drupflare/buildsmith/hosts/cloudflare/unpack';
import { LanePool, serveLane } from '@gmitch215/folio/workers';

// in each lane object: `coordinator` is the stub of the object that runs the build
function work(coordinator: {
	unpackBatch(batch: UnpackBatch): Promise<number>;
	unpackReport(name: string, downloaded: number): Promise<void>;
}) {
	const tasks = unpackTasks({
		send: (batch) => coordinator.unpackBatch(batch),
		report: (name, downloaded) => coordinator.unpackReport(name, downloaded),
		limits: defaultLimits(workerBudget)
	});
	return serveLane(tasks).work(coordinator as never);
}

// in the coordinator object
declare const sql: DoSqlStorage;
declare const blobs: BlobStore;
declare function lane(index: number): Promise<unknown>;

const store = createUnpackStore(sql, blobs);
const pool = new LanePool(sql as never, {
	width: 8,
	leaseMs: 60_000,
	table: 'buildsmith_lane_tasks',
	transport: { work: (index) => lane(index) as never }
});
const unpacker = laneUnpacker({ pool, store, scope: 'site-1' });
```

The coordinator object also exposes these RPC methods, which the lanes call:

| Method                   | Body                                                             |
| ------------------------ | ---------------------------------------------------------------- |
| `unpackBatch(batch)`     | `store.receive(batch)`                                           |
| `unpackReport(name, n)`  | `unpacker.note({ name, downloaded: n })`                         |
| `claim`, `renew`, `fail` | the same method on `pool`                                        |
| `complete(id, n, row)`   | `unpacker.note({ name, done: true })`, then `pool.complete(...)` |

`name` in `complete` is the `name` field of the JSON row. Only zip dists from anonymous public
https go to lanes; the rest install in the coordinator. A `table` name that starts with
`buildsmith_` stays out of the exported site.

## Behavior shared by all hosts

Every host returns the same results for the same calls:

- `has` returns `false` for a digest it does not hold. `get` returns `null`.
- `putVerified` with an expected digest that does not match raises `IntegrityMismatch` and stores
  nothing.
- A range read outside the blob raises `RangeError`.
- `delete` removes a blob. Deleting a missing blob does nothing.
- `TreeStore.put` sorts and checks the entries the same way for every host. An unsafe path raises
  `PolicyDenied`. `get` returns the manifest under its digest, or `null`.

The shared checks run against the memory store, the Node store, the R2 store and the Durable Object
store.
