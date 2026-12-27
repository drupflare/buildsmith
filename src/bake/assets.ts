import { BuildsmithError } from '../core/errors';
import type { TreeEntry } from '../core/types';
import { readBytes } from '../storage/cas';
import type { BakeInput, BakedFile } from './types';

/** Which tree files a browser-fetched bake ships. */
export interface AssetRules {
	/** Path prefixes a file must start with, e.g. `core/`. */
	under: readonly string[];
	/** A file must match this to ship. */
	serve: RegExp;
	/** A file that matches any of these never ships, even when served. */
	skip: readonly RegExp[];
}

/** The extensions a browser fetches directly; PHP never opens these. */
export const BROWSER_FILES =
	/\.(css|js|png|jpe?g|gif|webp|avif|ico|bmp|svg|woff2?|ttf|otf|eot|mp4|webm)$/i;

/**
 * A `_headers` file with one rule per prefix and extension. Prefixes end in `/`. Stylesheets and
 * scripts are versioned by query, so they are immutable; other files get the year.
 */
export function cacheHeaders(paths: readonly string[], prefixes: readonly string[]): string {
	const blocks: string[] = [];
	for (const prefix of prefixes) {
		const exts = new Set<string>();
		for (const path of paths) {
			if (path.startsWith(prefix)) {
				exts.add(path.slice(path.lastIndexOf('.') + 1).toLowerCase());
			}
		}
		for (const ext of [...exts].sort()) {
			const immutable = ext === 'css' || ext === 'js' ? ', immutable' : '';
			blocks.push(
				`/${prefix}*.${ext}\n  Cache-Control: public, max-age=31536000${immutable}\n`
			);
		}
	}
	return blocks.join('');
}

/** True for a regular file. Links and gitlinks never ship. */
export function isRegularFile(entry: TreeEntry): boolean {
	return entry.mode === '100644' || entry.mode === '100755';
}

/** The bytes of one tree file. Refuses a missing blob or one whose length differs from the entry. */
export async function entryBytes(input: BakeInput, entry: TreeEntry): Promise<Uint8Array> {
	const bytes = entry.digest === undefined ? null : await readBytes(input.blobs, entry.digest);
	if (bytes === null) {
		throw new BuildsmithError('IntegrityMismatch', `no content for ${entry.path}`, {
			remedy: 'pin the tree from a store that holds every blob it names'
		});
	}
	if (bytes.byteLength !== entry.size) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`${entry.path} is ${bytes.byteLength} bytes, not ${entry.size}`,
			{ remedy: 'rebuild the tree manifest from the bytes it names' }
		);
	}
	return bytes;
}

/** The regular files the rules serve, at their tree paths, in tree order. */
export async function bakeAssets(input: BakeInput, rules: AssetRules): Promise<BakedFile[]> {
	const out: BakedFile[] = [];
	for (const entry of input.tree.entries) {
		if (!isRegularFile(entry)) continue;
		if (!rules.under.some((prefix) => entry.path.startsWith(prefix))) continue;
		if (!rules.serve.test(entry.path)) continue;
		if (rules.skip.some((re) => re.test(entry.path))) continue;
		out.push({ path: entry.path, bytes: await entryBytes(input, entry) });
	}
	return out;
}
