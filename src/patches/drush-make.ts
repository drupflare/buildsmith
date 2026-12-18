import type { PatchSet, PatchSpec } from '../composer/patches';
import { BuildsmithError } from '../core/errors';
import type { MakeEntry } from '../make/parse';

/**
 * Maps the `patch[]` URLs of make projects and libraries to a `PatchSet`, keyed by project name.
 * Patches are depth 1; no digest is recorded because a make file carries none. Throws
 * `UnsupportedFeature` for a `patch_level` option, which the Drush Make docs this reader was
 * written from do not describe.
 */
export function drushMakePatchSet(
	entries: Iterable<Pick<MakeEntry, 'name' | 'patches' | 'unhandled'>>
): PatchSet {
	const set: PatchSet = new Map();
	for (const entry of entries) {
		if (entry.unhandled.includes('patch_level')) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${entry.name} sets patch_level, which is not supported`,
				{ stage: 'resolve', remedy: 'remove patch_level; patches apply at depth 1' }
			);
		}
		if (entry.patches.length === 0) continue;
		const specs: PatchSpec[] = entry.patches.map((patch) => ({
			description: patch.key === undefined ? patch.url : `patch ${patch.key}`,
			url: patch.url,
			depth: 1,
			source: 'make'
		}));
		set.set(entry.name, specs);
	}
	return set;
}
