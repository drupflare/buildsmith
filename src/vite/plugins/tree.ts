import { sha256Hex } from '../../core/hash';
import type { ViteProject } from '../types';

/** Joins path parts into a normalized tree path with no leading or trailing slash. */
export function joinTree(...parts: string[]): string {
	const out: string[] = [];
	for (const part of parts.join('/').split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') out.pop();
		else out.push(part);
	}
	return out.join('/');
}

/** The directory part of a tree path; `''` for the tree root. */
export function dirOf(path: string): string {
	const at = path.lastIndexOf('/');
	return at < 0 ? '' : path.slice(0, at);
}

/** The last path segment, without `ext` when given. */
export function baseOf(path: string, ext = ''): string {
	const name = path.slice(path.lastIndexOf('/') + 1);
	return ext && name.endsWith(ext) ? name.slice(0, -ext.length) : name;
}

/** The extension with its dot, `''` when there is none. */
export function extOf(path: string): string {
	const name = baseOf(path);
	const at = name.lastIndexOf('.');
	return at <= 0 ? '' : name.slice(at);
}

/** A glob with `*`, `**` and `?` as a regular expression over whole tree paths. */
export function globToRegExp(pattern: string): RegExp {
	let source = '';
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i] as string;
		if (ch === '*') {
			if (pattern[i + 1] === '*') {
				i++;
				if (pattern[i + 1] === '/') {
					i++;
					source += '(?:.*/)?';
				} else {
					source += '.*';
				}
			} else {
				source += '[^/]*';
			}
		} else if (ch === '?') {
			source += '[^/]';
		} else {
			source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
		}
	}
	return new RegExp(`^${source}$`);
}

/** Tree paths of regular files; gitlinks and symlinks are left out. */
export function treeFiles(project: ViteProject): string[] {
	return project.entries
		.filter((entry) => entry.mode === '100644' || entry.mode === '100755')
		.map((entry) => entry.path);
}

/** Reads a tree file as UTF-8 text; null when the tree does not hold it or it is not text. */
export async function readText(project: ViteProject, path: string): Promise<string | null> {
	const bytes = await project.read(path);
	if (!bytes || bytes.includes(0)) return null;
	return new TextDecoder().decode(bytes);
}

/** Eight hex characters of the SHA-256 of `bytes`, the `[hash]` in an output name. */
export function shortHash(bytes: Uint8Array | string): string {
	return sha256Hex(bytes).slice(0, 8);
}

/** Name a file gets from its base name, its hash and its extension. */
export function hashedName(name: string, bytes: Uint8Array, ext: string): string {
	return `${name}-${shortHash(bytes)}${ext}`;
}

/** Converts a tree path into the absolute path Tailwind and the loaders use. */
export function absolute(path: string): string {
	return `/${path}`;
}

/** Converts an absolute path (leading slash) back into a tree path. */
export function relative(path: string): string {
	return joinTree(path);
}
