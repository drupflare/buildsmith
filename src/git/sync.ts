/** A change between two snapshots of the same remote's files. */
export interface TreeChange {
	path: string;
	kind: 'added' | 'modified' | 'removed' | 'unchanged';
}

/**
 * Compares file identities in two snapshots. Both maps must contain only files owned by the same
 * remote; otherwise a removed path could belong to another source. This function performs no writes.
 *
 * @param current - Existing path-to-content-identity mapping.
 * @param incoming - Incoming path-to-content-identity mapping.
 * @returns Changes in path order, including unchanged files.
 * @since 1.0.0
 */
export function diffTrees(
	current: ReadonlyMap<string, string>,
	incoming: ReadonlyMap<string, string>
): TreeChange[] {
	const result: TreeChange[] = [];
	for (const [path, identity] of incoming) {
		const before = current.get(path);
		result.push({
			path,
			kind: before === undefined ? 'added' : before === identity ? 'unchanged' : 'modified'
		});
	}
	for (const path of current.keys())
		if (!incoming.has(path)) result.push({ path, kind: 'removed' });
	return result.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
