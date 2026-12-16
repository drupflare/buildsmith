import { BuildsmithError } from '../core/errors';
import { toHex } from '../core/hash';

/** One entry of a Git tree object. `mode` is as git writes it, with no leading zero for a directory. */
export interface RawTreeEntry {
	mode: string;
	name: string;
	oid: string;
}

const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

/**
 * Parses the body of a Git tree object. Refuses a malformed entry, a name that could escape the
 * checkout (empty, `.`, `..`, a slash, a NUL, a backslash) and any `.git` entry, in any letter case,
 * because a checked-out `.git` directory can run code on the next git command.
 */
export function parseTreeObject(data: Uint8Array): RawTreeEntry[] {
	const entries: RawTreeEntry[] = [];
	const names = new Set<string>();
	let at = 0;
	while (at < data.length) {
		let space = at;
		while (space < data.length && data[space] !== 0x20) space++;
		let nul = space + 1;
		while (nul < data.length && data[nul] !== 0) nul++;
		if (space >= data.length || nul >= data.length || nul + 21 > data.length)
			throw bad('tree entry is truncated');
		const mode = decoder.decode(data.subarray(at, space));
		const name = decoder.decode(data.subarray(space + 1, nul));
		if (!/^(?:40000|100644|100664|100755|120000|160000)$/.test(mode))
			throw bad(`tree entry has the unknown mode ${mode}`);
		if (
			name === '' ||
			name === '.' ||
			name === '..' ||
			name.includes('/') ||
			name.includes('\\') ||
			name.includes('\0') ||
			name.toLowerCase() === '.git'
		)
			throw new BuildsmithError(
				'PolicyDenied',
				`tree entry name ${JSON.stringify(name)} is not allowed`,
				{
					stage: 'extract',
					remedy: 'the repository holds a path that cannot be checked out safely'
				}
			);
		if (names.has(name)) throw bad(`tree holds ${JSON.stringify(name)} twice`);
		names.add(name);
		entries.push({ mode, name, oid: toHex(data.subarray(nul + 1, nul + 21)) });
		at = nul + 21;
	}
	return entries;
}

function bad(message: string): BuildsmithError {
	return new BuildsmithError('IntegrityMismatch', `git: ${message}`, { stage: 'extract' });
}

export { assertLinksStayInside, linkEscapes } from '../storage/links';

/** The tree and parent lines of a commit object. */
export function parseCommitObject(data: Uint8Array): { tree: string; parents: string[] } {
	const text = decoder.decode(data);
	const header = text.split('\n\n', 1)[0] ?? '';
	const tree = /^tree ([0-9a-f]{40})$/m.exec(header)?.[1];
	if (!tree) throw bad('commit has no tree line');
	return {
		tree,
		parents: [...header.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((m) => m[1]!)
	};
}

/**
 * A set of path prefixes. A path matches when it equals a prefix or sits under one; a directory
 * also matches when it is an ancestor of a prefix, so a walk can reach the prefix.
 */
export class PathFilter {
	readonly prefixes: readonly string[];

	constructor(paths: readonly string[]) {
		this.prefixes = paths.map((p) => {
			const clean = p.replace(/^\.\//, '').replace(/\/+$/, '');
			if (
				clean === '' ||
				clean.startsWith('/') ||
				clean.split('/').some((s) => s === '' || s === '.' || s === '..')
			)
				throw new TypeError(`Invalid path filter ${JSON.stringify(p)}`);
			return clean;
		});
	}

	/** Whether a file at `path` is kept. */
	keeps(path: string): boolean {
		return this.prefixes.some((p) => path === p || path.startsWith(`${p}/`));
	}

	/** Whether a directory at `path` holds, or leads to, a kept path. */
	reaches(path: string): boolean {
		return this.prefixes.some(
			(p) => path === p || path.startsWith(`${p}/`) || p.startsWith(`${path}/`)
		);
	}
}
