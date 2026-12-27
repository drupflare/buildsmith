# Add Packages

`addPackages` adds Composer packages to a Drupal site that already has a lock. It solves with the
locked versions kept, then fetches and lays out only the packages that are new or changed. The rest
of the site's tree is never read.

## Adding Packages

```ts
import { addPackages } from '@drupflare/buildsmith/cms/drupal';
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';

declare const host: Parameters<typeof addPackages>[0]['host'];
declare const composerJson: string;
declare const lockText: string;

const meter = new BudgetMeter(defaultBudget('latency'));

const result = await addPackages({
	composerJson,
	lock: lockText,
	add: { 'drupal/pathauto': '^1.13' },
	platform: { php: '8.3.0' },
	host,
	meter
});

if (result.ok) {
	// write result.composerJson and result.lock, then deliver result.packages
}
```

The result holds the new `composer.json` and `composer.lock` text, the delivery packages in install
order, and these lists:

- `added` and `updated`. An updated package carries `from` and `to`, so a dashboard can undo it.
- `removed`. Locked packages the new lock no longer holds. Their files stay on the site.
- `notDelivered`. Each name that did not land, with the reason.
- `relaxations`. What the solver widened to make the solve work, one per rule, with its evidence.
- `anachron`. The anachron answer for the delivered modules, when an anachron package is given.
- `notChecked`. What the answer did not read. A `needed: false` answer covers only what was read.

`platform` needs only `php`. The composer platform packages default to composer 2.9, and each
extension a stock Drupal build requires defaults to the php version. A value the caller passes
overrides its default. A site without one of those extensions cannot yet say so, so the solve
assumes it is present.

## Core

`drupal/core` and its `drupal/core-*` companions stay at the installed version. A name of that kind
in `add` is reported in `notDelivered`. A module that needs a newer core is still delivered: the
solver widens that module's `core_version_requirement`, and the widening appears in `relaxations`.

## Failures

A failure returns as data. A solve that cannot succeed sets `error` and delivers nothing. A name no
repository offers is dropped and reported. A package whose archive fails its digest, or whose path
is refused, is reported in `notDelivered` while the other packages still deliver.

## Anachron

Pass `anachron` to check the new modules with `anachronNeed`. Pass `core` as well, a tree
holding the site's core, so calls to core functions are read exactly. Without `core`, every function
anachron defines counts as a polyfill, so a call to one reports the module as needed. The `notChecked`
list says which check was skipped.
