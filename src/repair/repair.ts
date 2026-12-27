import { BuildsmithError } from '../core/errors';
import type { TreeEntry } from '../core/types';
import { buildManifest } from '../storage/manifest';
import { DROP_OVERSIZE, DROP_SECRETS, isOversizeEntry, isSecretEntry } from './diagnose';
import type { Change, RepairContext, RepairOptions, RepairResult } from './types';

const SELECTS = new Map<string, (entry: TreeEntry) => boolean>([
	[DROP_SECRETS.id, isSecretEntry],
	[DROP_OVERSIZE.id, isOversizeEntry]
]);

/**
 * Applies one repair by id and returns a new tree; the input tree is never changed. Running it
 * again on the result changes nothing. A `dryRun` reports the same changes and writes nothing.
 */
export async function repair(
	id: string,
	ctx: RepairContext,
	options: RepairOptions = {}
): Promise<RepairResult> {
	const selects = SELECTS.get(id);
	if (selects === undefined) {
		throw new BuildsmithError('UnsupportedFeature', `no repair ${JSON.stringify(id)}`, {
			remedy: 'use a repair id a finding names',
			detail: { repair: id }
		});
	}
	ctx.meter.checkDeadline();
	const removed = ctx.tree.entries.filter(selects);
	const changes: Change[] = removed
		.map((entry) => ({ path: entry.path, kind: 'removed' as const }))
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	if (removed.length === 0 || options.dryRun === true) {
		return { tree: ctx.tree, changes, done: true };
	}
	const gone = new Set(removed.map((entry) => entry.path));
	const kept = ctx.tree.entries.filter((entry) => !gone.has(entry.path));
	// removing entries cannot create a collision the input did not already hold
	const tree = await buildManifest(kept, { caseCollisions: 'allow' });
	return { tree, changes, done: true };
}
