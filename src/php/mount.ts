import type { Digest } from '../core/hash';
import type { TreeEntry, TreeManifest } from '../core/types';

/** Decides whether a tree file is left out of a mount. Directories are never skipped. */
export type SkipRule = (path: string, entry: TreeEntry) => boolean;

/** Options for {@link planMount}. */
export interface MountOptions {
	/** Files to leave out. Defaults to {@link defaultSkip}. Pass `() => false` to mount everything. */
	skip?: SkipRule;
	/** Paths a run may write. A path is under a root when it equals the root or sits below it. */
	carryRoots: readonly string[];
}

/** What a boot writes into the interpreter's filesystem. */
export interface MountPlan {
	/** Every directory in the tree, parents first, including ones whose files are all skipped. */
	directories: string[];
	/** Entries to write, in path order. */
	files: TreeEntry[];
	/** The mounted entries that sit under a carry root, so a run's writes there can be diffed. */
	carried: TreeEntry[];
	/** Number of files left out by the skip rule. */
	skipped: number;
}

const SKIP_DIRS = new Set([
	'tests',
	'Tests',
	'node_modules',
	'.git',
	'docs',
	'test',
	'example',
	'examples'
]);
const SKIP_FILE = /(\.md|\.txt|\.png|\.jpg|\.gif|\.ico|\.woff2?|\.ttf|\.map|\.zip|\.gz)$/i;
const KEEP_FILE = /(composer\.(json|lock)|LICENSE|robots\.txt)$/;
const KEEP_DIR = 'core/modules/system/tests';

/**
 * The rule the spike mounted with: documentation, tests, examples, raster images, fonts and archives
 * are not needed to run Drupal. `.svg` stays because Twig includes some at render time. Composer
 * files, licenses and `robots.txt` stay, and so does `core/modules/system/tests`.
 */
export const defaultSkip: SkipRule = (path) => {
	const name = path.slice(path.lastIndexOf('/') + 1);
	if (KEEP_FILE.test(name)) return false;
	return SKIP_FILE.test(name) || skipsDirectory(path);
};

/**
 * The default rule without its file-type list: a file under a test, docs or example directory is
 * still left out, but images, fonts and archives mount. A Drupal install copies core's icons from
 * `core/modules/media`, so it needs them.
 */
export const assetSkip: SkipRule = (path) => {
	const name = path.slice(path.lastIndexOf('/') + 1);
	if (KEEP_FILE.test(name)) return false;
	return skipsDirectory(path);
};

function skipsDirectory(path: string): boolean {
	const segments = path.split('/');
	let dir = '';
	for (let i = 0; i < segments.length - 1; i++) {
		const segment = segments[i] as string;
		dir = dir === '' ? segment : `${dir}/${segment}`;
		if (SKIP_DIRS.has(segment) && dir !== KEEP_DIR) return true;
	}
	return false;
}

/** True when `path` is `root` or sits below it. A trailing slash on `root` is ignored. */
export function isUnderRoot(path: string, root: string): boolean {
	const bare = root.endsWith('/') && root.length > 1 ? root.slice(0, -1) : root;
	return path === bare || path.startsWith(`${bare}/`);
}

const underAny = (path: string, roots: readonly string[]) =>
	roots.some((root) => isUnderRoot(path, root));

/**
 * Lists what a boot has to write for a tree. A skip rule drops files only: the directory of every
 * entry is still listed, because code that expects a directory to exist fails with "not a
 * directory" when only its files were left out. Tree-relative carry roots are listed as directories
 * too, even when the tree has nothing under them; a root that starts with `/` is a guest path the
 * interpreter owns. A gitlink becomes an empty directory.
 */
export function planMount(tree: TreeManifest, options: MountOptions): MountPlan {
	const skip = options.skip ?? defaultSkip;
	const directories = new Set<string>();
	const addParents = (path: string) => {
		const parts = path.split('/');
		for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'));
	};
	// an absolute root is a guest path outside the tree, such as /tmp, and the interpreter owns it
	for (const root of options.carryRoots) {
		const bare = root.replace(/\/+$/, '');
		if (bare === '' || bare.startsWith('/')) continue;
		if (tree.entries.some((entry) => entry.path === bare)) continue;
		// a root that names a file, such as settings.php, needs only its folder
		if (root.endsWith('/') || !/[^/]\.[a-z0-9]+$/i.test(bare)) directories.add(bare);
		addParents(bare);
	}
	const files: TreeEntry[] = [];
	let skipped = 0;
	for (const entry of tree.entries) {
		addParents(entry.path);
		if (entry.mode === '160000') {
			directories.add(entry.path);
			continue;
		}
		if (skip(entry.path, entry)) {
			skipped++;
			continue;
		}
		files.push(entry);
	}
	return {
		directories: [...directories].sort(compareDepthThenPath),
		files,
		carried: files.filter((entry) => underAny(entry.path, options.carryRoots)),
		skipped
	};
}

function compareDepthThenPath(a: string, b: string): number {
	const depth = a.split('/').length - b.split('/').length;
	if (depth !== 0) return depth;
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Paths that changed or went away between two views of a carried set. */
export interface CarriedDiff {
	/** Paths added or whose digest differs, in path order. */
	changed: string[];
	/** Paths present before and absent after, in path order. */
	removed: string[];
}

/**
 * Compares two carried sets (path to content digest) and reports what changed under the carry
 * roots. A path outside every root is ignored on both sides, so a runner that reports a write to
 * `vendor/` or `/etc` does not get it committed.
 */
export function diffCarried(
	before: ReadonlyMap<string, Digest>,
	after: ReadonlyMap<string, Digest>,
	roots: readonly string[]
): CarriedDiff {
	const changed: string[] = [];
	const removed: string[] = [];
	for (const [path, digest] of after) {
		if (underAny(path, roots) && before.get(path) !== digest) changed.push(path);
	}
	for (const path of before.keys()) {
		if (underAny(path, roots) && !after.has(path)) removed.push(path);
	}
	return { changed: changed.sort(), removed: removed.sort() };
}
