import { BuildsmithError } from '../core/errors';
import { gitObjectId } from '../core/hash';
import { assertSafePath } from '../storage/manifest';
import type { FileChange } from './changes';
import { createGitTree, type GitObject, type GitObjectTreeEntry } from './objects';
import type { RawTreeEntry } from './trees';

/**
 * The git trees an edit starts from. `root` is the root tree ID and `trees` maps tree IDs to their
 * entries as `parseTreeObject` returns them. Every tree on a changed path must be present; trees
 * off those paths are reused by ID and need not be.
 */
export interface GitBaseTree {
	root: string;
	trees: ReadonlyMap<string, readonly RawTreeEntry[]>;
}

/** Options for {@link applyChanges}. */
export interface ApplyOptions {
	/** Old blob IDs by path. A path whose current blob differs fails with `Conflict`. */
	expectedBlobs?: ReadonlyMap<string, string>;
}

/** The new tree an edit produced, as git objects ready to write. */
export interface AppliedTree {
	/** True when the changes leave the base tree ID unchanged. `objects` is then empty. */
	noop: boolean;
	root: string;
	/** New blobs first, then the changed trees bottom-up. The last object is the root tree. */
	objects: GitObject[];
}

interface Node {
	mode: string;
	oid: string;
}

const TREE = '40000';
const FILE_MODES = new Set(['100644', '100755']);
const TREE_MODES = new Set(['100644', '100755', '120000', '160000', TREE]);

/**
 * Applies changes to a {@link GitBaseTree} and returns the new tree as git objects. Changes apply
 * in order, and each one sees the effect of the ones before it. `options.expectedBlobs` holds the
 * blob IDs the caller read; a path that no longer matches fails with `Conflict`. Throws `Unsatisfiable` for a delete or chmod
 * of a missing path or a rename from one, `PolicyDenied` for an unsafe path, a case collision, a
 * file and directory at one path, or a rename onto an existing path, `UnsupportedFeature` for a
 * rename or chmod of a link or submodule, and `Conflict` when an `expectedBlobs` entry differs.
 */
export async function applyChanges(
	base: GitBaseTree,
	changes: readonly FileChange[],
	options: ApplyOptions = {}
): Promise<AppliedTree> {
	const overlay = new Map<string, Node | null>();
	const blobs = new Map<string, Uint8Array>();
	const objects: GitObject[] = [];
	const emitted = new Set<string>();
	const expected = options.expectedBlobs;

	const lookupBase = (path: string): Node | undefined => {
		const parts = path.split('/');
		let oid = base.root;
		for (const [i, part] of parts.entries()) {
			const entries = base.trees.get(oid);
			if (!entries) throw notFetched(oid);
			const entry = entries.find((e) => e.name === part);
			if (!entry) return undefined;
			if (i === parts.length - 1) return { mode: entry.mode, oid: entry.oid };
			if (entry.mode !== TREE) return undefined;
			oid = entry.oid;
		}
		return undefined;
	};

	const current = (path: string): Node | undefined =>
		overlay.has(path) ? (overlay.get(path) ?? undefined) : lookupBase(path);

	const checkExpected = (path: string, node: Node | undefined) => {
		const want = expected?.get(path);
		if (want === undefined || node?.oid === want) return;
		throw new BuildsmithError('Conflict', `${path} changed since it was read`, {
			stage: 'transform',
			remedy: 'read the tree again and apply the changes to the new state',
			retrySafe: true,
			detail: { path, expected: want, actual: node?.oid ?? null }
		});
	};

	const checkParents = (path: string) => {
		const parts = path.split('/');
		for (let i = 1; i < parts.length; i++) {
			const parent = parts.slice(0, i).join('/');
			const node = current(parent);
			if (node && node.mode !== TREE)
				throw new BuildsmithError('PolicyDenied', `${parent} is a file, not a directory`, {
					stage: 'transform',
					remedy: 'delete the file first, or write under a different path'
				});
		}
	};

	for (const change of changes) {
		if (change.kind === 'write') {
			checkPath(change.path);
			const node = current(change.path);
			checkExpected(change.path, node);
			if (node?.mode === TREE) throw directoryAt(change.path);
			checkParents(change.path);
			const oid = gitObjectId('blob', change.content);
			const mode = change.mode ?? (node && FILE_MODES.has(node.mode) ? node.mode : '100644');
			blobs.set(oid, change.content);
			overlay.set(change.path, { mode, oid });
		} else if (change.kind === 'delete') {
			checkPath(change.path);
			const node = current(change.path);
			if (!node || node.mode === TREE) throw missingPath(change.path);
			checkExpected(change.path, node);
			overlay.set(change.path, null);
		} else if (change.kind === 'rename') {
			checkPath(change.from);
			checkPath(change.to);
			if (change.from === change.to)
				throw new TypeError('A rename needs two different paths');
			const from = current(change.from);
			if (!from || from.mode === TREE) throw missingPath(change.from);
			checkExpected(change.from, from);
			if (!FILE_MODES.has(from.mode))
				throw new BuildsmithError(
					'UnsupportedFeature',
					`${change.from} is a link or submodule and cannot be renamed`,
					{
						stage: 'transform',
						remedy: 'write the target path and delete the source instead'
					}
				);
			if (current(change.to))
				throw new BuildsmithError('PolicyDenied', `${change.to} already exists`, {
					stage: 'transform',
					remedy: 'rename to a path that is free'
				});
			checkParents(change.to);
			overlay.set(change.from, null);
			overlay.set(change.to, from);
		} else {
			checkPath(change.path);
			const node = current(change.path);
			if (!node || node.mode === TREE) throw missingPath(change.path);
			checkExpected(change.path, node);
			if (!FILE_MODES.has(node.mode))
				throw new BuildsmithError(
					'UnsupportedFeature',
					`${change.path} is a link or submodule and has no file mode`,
					{ stage: 'transform', remedy: 'remove the chmod for this path' }
				);
			overlay.set(change.path, { mode: change.mode, oid: node.oid });
		}
	}

	if (overlay.size === 0) return { noop: true, root: base.root, objects: [] };
	const root = (await rebuild('', base.root, true))!;
	if (root === base.root) return { noop: true, root, objects: [] };
	return { noop: false, root, objects };

	/** Rebuilds one directory from its base entries and the overlay. Returns undefined when it empties. */
	async function rebuild(
		dir: string,
		baseOid: string | undefined,
		isRoot: boolean
	): Promise<string | undefined> {
		const prefix = dir ? `${dir}/` : '';
		const baseEntries = baseOid === undefined ? [] : base.trees.get(baseOid);
		if (!baseEntries) throw notFetched(baseOid!);
		const baseByName = new Map(baseEntries.map((e) => [e.name, e]));
		const names = new Map<string, Node>(
			baseEntries.map((e) => [e.name, { mode: e.mode, oid: e.oid }])
		);

		const exact = new Map<string, Node | null>();
		const nested = new Set<string>();
		for (const [path, node] of overlay) {
			if (!path.startsWith(prefix)) continue;
			const rest = path.slice(prefix.length);
			const slash = rest.indexOf('/');
			if (slash === -1) exact.set(rest, node);
			else nested.add(rest.slice(0, slash));
		}

		for (const [name, node] of exact) {
			if (node === null) {
				names.delete(name);
				continue;
			}
			const path = prefix + name;
			if (nested.has(name))
				throw new BuildsmithError('PolicyDenied', `${path} is a file and a directory`, {
					stage: 'transform',
					remedy: 'git cannot hold a file and a directory at one path'
				});
			const was = baseByName.get(name);
			if (was?.mode === TREE) throw directoryAt(path);
			names.set(name, node);
			if (node.oid !== was?.oid && blobs.has(node.oid) && !emitted.has(node.oid)) {
				emitted.add(node.oid);
				objects.push({ type: 'blob', data: blobs.get(node.oid)!, id: node.oid });
			}
		}

		for (const name of nested) {
			const was = baseByName.get(name);
			if (was && was.mode !== TREE && !exact.has(name))
				throw new BuildsmithError(
					'PolicyDenied',
					`${prefix}${name} is a file, not a directory`,
					{
						stage: 'transform',
						remedy: 'delete the file first, or write under a different path'
					}
				);
			const childOid = await rebuild(
				`${prefix}${name}`,
				was?.mode === TREE ? was.oid : undefined,
				false
			);
			if (childOid === undefined) names.delete(name);
			else names.set(name, { mode: TREE, oid: childOid });
		}

		assertNoCaseCollision(names, new Set([...exact.keys(), ...nested]), prefix);

		const entries: GitObjectTreeEntry[] = [];
		for (const [name, node] of names) {
			if (!TREE_MODES.has(node.mode))
				throw new BuildsmithError(
					'UnsupportedFeature',
					`${prefix}${name} has mode ${node.mode}, which this edit cannot rewrite`,
					{ stage: 'transform', remedy: 'rewrite this directory with native git' }
				);
			entries.push({ name, mode: node.mode as GitObjectTreeEntry['mode'], id: node.oid });
		}
		if (entries.length === 0 && !isRoot) return undefined;
		const tree = await createGitTree(entries);
		if (tree.id !== baseOid) objects.push(tree);
		return tree.id;
	}
}

function checkPath(path: string): void {
	assertSafePath(path);
	if (path.split('/').some((segment) => segment.toLowerCase() === '.git'))
		throw new BuildsmithError(
			'PolicyDenied',
			`path ${JSON.stringify(path)} names a .git entry`,
			{
				stage: 'transform',
				remedy: 'remove the .git segment from the path'
			}
		);
}

function assertNoCaseCollision(
	names: ReadonlyMap<string, Node>,
	touched: ReadonlySet<string>,
	prefix: string
): void {
	const groups = new Map<string, string[]>();
	for (const name of names.keys()) {
		const key = name.toLowerCase();
		groups.set(key, [...(groups.get(key) ?? []), name]);
	}
	for (const group of groups.values()) {
		if (group.length > 1 && group.some((name) => touched.has(name)))
			throw new BuildsmithError(
				'PolicyDenied',
				`${group.map((name) => `${prefix}${name}`).join(' and ')} differ only by case`,
				{ stage: 'transform', remedy: 'rename one of the paths' }
			);
	}
}

function notFetched(oid: string): BuildsmithError {
	return new BuildsmithError('Unsatisfiable', `tree ${oid} was not fetched`, {
		stage: 'transform',
		remedy: 'fetch every tree on the changed paths'
	});
}

function missingPath(path: string): BuildsmithError {
	return new BuildsmithError('Unsatisfiable', `${path} does not exist as a file`, {
		stage: 'transform',
		remedy: 'check the path against the branch head'
	});
}

function directoryAt(path: string): BuildsmithError {
	return new BuildsmithError('PolicyDenied', `${path} is a directory`, {
		stage: 'transform',
		remedy: 'write a file under the directory or choose another path'
	});
}
