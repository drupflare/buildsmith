# Plan and Receipt

A **plan** describes a job as data: the request, the target, the policy, the pinned inputs and the
tasks. It carries a digest, so two parties can check they are talking about the same job. A
**receipt** records how a job ended.

## Canonical JSON

`canonicalJson` encodes a value so equal values always give equal bytes:

- object keys are sorted by UTF-16 code unit
- there is no whitespace
- properties whose value is `undefined` are left out, and an `undefined` array element becomes `null`
- a non-finite number, function, symbol or bigint throws `TypeError`

`canonicalDigest` hashes those bytes with SHA-256. A digest is written as the algorithm, a colon and
lowercase hex, such as `sha256:` followed by 64 digits. `parseDigest` accepts `sha1:` with 40 digits
and `sha256:` with 64.

## Seal a Plan

`sealPlan` takes a plan without `schema` and `digest`, sets `schema` to the current plan schema (1),
and sets `digest` to the canonical digest of everything else. `verifyPlan` removes `digest`, hashes
the rest, and returns whether it matches.

```ts
import { defaultBudget, sealPlan, verifyPlan, type Plan } from '@drupflare/buildsmith/core';

const target = { os: 'linux', arch: 'x64', runtime: { name: 'workerd', version: '1' } };

const plan: Plan = sealPlan({
	request: {
		kind: 'source',
		source: {
			kind: 'git',
			remote: 'https://github.com/drupflare/buildsmith.git',
			ref: 'master'
		},
		target
	},
	target,
	policy: {
		compatibility: { mode: 'strict' },
		lock: 'prefer',
		objective: 'latency',
		compression: { mode: 'none' },
		trustScope: 'example',
		budget: defaultBudget('latency')
	},
	pins: {},
	tasks: [],
	requires: [],
	estimate: { bytes: 0, requests: 0, tasks: 0 }
});

console.log(plan.digest, verifyPlan(plan));
```

The policy is part of the digest. Changing a budget or a patch rule gives a different plan.

Every plan field is plain data. The types have no place for a secret, a closure or a local path.

## Requests

A plan has one request, of one of five kinds:

| Kind        | Describes                                                             |
| ----------- | --------------------------------------------------------------------- |
| `source`    | A git remote, an archive or a tree to read                            |
| `package`   | A Composer, npm, Bun, pip, Cargo or Ruby manifest and lock to install |
| `provision` | A CMS source with a profile to set up                                 |
| `edit`      | File writes, deletes, moves and mode changes on a pinned commit       |
| `export`    | A tree digest and an output format                                    |

## Receipts

A `Receipt` records one job. It holds:

- the plan digest and the outcome
- the assurance level reached
- the stage and serialized error, if the job failed
- the version constraints requested and the ones applied, with each relaxation
- the packages selected, with their provenance
- the tree and bundle digests
- execution results, reuse counts and timings
- the state of each output and the steps still owed

`OutcomeKind` is one of `complete`, `blocked`, `failed`, `cancelled`, `checkpointed` or `conflict`.
`Assurance` rises through `prepared`, `initialized`, `verified` and `deployed`, and each level
includes the ones before it.

A `BuildEvent` is one progress message. `createEventSink` numbers each event in a job, counting up
by one, and delivers it to a callback.

## Errors

Every failure is a `BuildsmithError` with one of ten codes: `UnsupportedFeature`, `Unsatisfiable`,
`LockMismatch`, `BudgetExhausted`, `ExecutionRequired`, `IntegrityMismatch`, `AuthRequired`,
`Conflict`, `PolicyDenied` and `NetworkFailure`. [Security](security.md) gives what raises each one
and whether a retry can succeed. A receipt stores the error as a `SerializedError`, which has the
same fields without the cause.
