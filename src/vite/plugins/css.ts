import type { ViteProject } from '../types';
import { resolveSpecifier } from './resolve';
import { dirOf, joinTree, readText } from './tree';

const IMPORT = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?([^;]*);/g;
const URL_REF = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;

/** Inlines `@import` of stylesheets in the tree, the way Vite's CSS pipeline does for plain CSS. */
export async function inlineImports(
	project: ViteProject,
	file: string,
	css: string,
	depth = 0
): Promise<string> {
	if (depth > 20) throw new Error(`@import nested too deep in ${file}`);
	const parts: string[] = [];
	let last = 0;
	for (const match of css.matchAll(IMPORT)) {
		const specifier = match[1] as string;
		const at = match.index as number;
		parts.push(css.slice(last, at));
		last = at + match[0].length;
		if (/^(?:https?:)?\/\//.test(specifier)) {
			parts.push(match[0]);
			continue;
		}
		const path = await resolveSpecifier(project, specifier, file, ['style', 'import']);
		if (path === null) throw new Error(`cannot resolve @import ${specifier} in ${file}`);
		const text = await readText(project, path);
		if (text === null) throw new Error(`@import ${path} is not text`);
		const inlined = await inlineImports(project, path, text, depth + 1);
		parts.push(wrapImport(inlined, (match[2] as string).trim()));
	}
	parts.push(css.slice(last));
	return parts.join('');
}

/** Wraps inlined CSS in the `layer()` and media or supports condition an `@import` names. */
function wrapImport(content: string, modifiers: string): string {
	if (!modifiers) return content;
	const layer = /\blayer(?:\(([^)]*)\))?/.exec(modifiers);
	const rest = modifiers.replace(/\blayer(?:\([^)]*\))?/, '').trim();
	let out = content;
	if (rest) {
		const kind = rest.startsWith('supports(') ? 'supports' : 'media';
		out = `@${kind} ${rest} {${out}}`;
	}
	if (layer) {
		const name = (layer[1] ?? '').trim();
		out = `@layer${name ? ` ${name}` : ''} {${out}}`;
	}
	return out;
}

/** A `url()` in CSS that points at a file in the tree, which the build copies to its output. */
export interface UrlRef {
	/** The reference as written. */
	text: string;
	/** Tree path of the file it names. */
	path: string;
}

/**
 * Finds the `url()` references of a stylesheet that point at files in the tree. Remote, data and
 * fragment URLs are left alone, and so are files the tree does not hold.
 */
export function urlRefs(project: ViteProject, file: string, css: string): UrlRef[] {
	const refs: UrlRef[] = [];
	const known = new Set(project.entries.map((entry) => entry.path));
	for (const match of css.matchAll(URL_REF)) {
		const target = (match[2] as string).split(/[?#]/)[0] as string;
		if (!target || /^(?:[a-z]+:|\/\/|#|\/)/i.test(target)) continue;
		const path = joinTree(dirOf(file), target);
		if (known.has(path)) refs.push({ text: match[0], path });
	}
	return refs;
}
