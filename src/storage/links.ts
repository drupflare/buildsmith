import { BuildsmithError } from '../core/errors';

/**
 * Whether a symlink at `path` pointing at `target` leaves the tree: an empty or absolute target,
 * one with a backslash, NUL or drive letter, or one that climbs above the root once resolved
 * against the link's own directory.
 */
export function linkEscapes(path: string, target: string): boolean {
	if (
		target === '' ||
		target.startsWith('/') ||
		target.includes('\\') ||
		target.includes('\0') ||
		/^[A-Za-z]:/.test(target)
	)
		return true;
	const depth = path.split('/').length - 1;
	let level = depth;
	for (const part of target.split('/')) {
		if (part === '..') level--;
		else if (part !== '.' && part !== '') level++;
		if (level < 0) return true;
	}
	return false;
}

const MAX_LINK_HOPS = 40;

/**
 * Resolves every symlink through the other symlinks in the same tree and throws `PolicyDenied`
 * when one leaves the root, loops, or needs more than 40 hops. A per-link check alone misses a
 * chain: `dir/up -> ..` stays inside, but `link -> dir/up/..` then reaches above the root.
 * `buildManifest` calls it for every manifest, so no tree can be built without the check.
 */
export function assertLinksStayInside(
	entries: readonly { path: string; target?: string; mode: string }[]
): void {
	const links = new Map<string, string>();
	for (const e of entries)
		if (e.mode === '120000' && e.target !== undefined) links.set(e.path, e.target);
	if (links.size === 0) return;
	const refuse = (path: string, why: string) =>
		new BuildsmithError('PolicyDenied', `symlink ${JSON.stringify(path)} ${why}`, {
			stage: 'extract',
			remedy: 'remove the link or point it inside the tree'
		});
	for (const [path, first] of links) {
		if (linkEscapes(path, first)) throw refuse(path, 'points outside the tree');
		const stack = path.split('/').slice(0, -1);
		const queue = first.split('/');
		let hops = 0;
		while (queue.length > 0) {
			const part = queue.shift()!;
			if (part === '' || part === '.') continue;
			if (part === '..') {
				if (stack.length === 0) throw refuse(path, 'points outside the tree');
				stack.pop();
				continue;
			}
			stack.push(part);
			const next = links.get(stack.join('/'));
			if (next === undefined) continue;
			if (++hops > MAX_LINK_HOPS)
				throw refuse(path, 'loops or chains through too many links');
			if (linkEscapes(stack.join('/'), next))
				throw refuse(path, 'reaches a link that leaves the tree');
			stack.pop();
			queue.unshift(...next.split('/'));
		}
	}
}
