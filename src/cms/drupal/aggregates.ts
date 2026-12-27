import { bakeAssets, entryBytes, isRegularFile, type AssetRules } from '../../bake/assets';
import type { BakeInput, BakedFile } from '../../bake/types';
import { sha256Hex } from '../../core/hash';
import type { TreeEntry } from '../../core/types';

/**
 * The files a browser fetches from a Drupal tree: the core, module and theme subtrees, minus
 * tests, PostCSS sources and the demo profile. The PHP packers drop the same kinds of file.
 */
export const DRUPAL_STATIC_RULES: AssetRules = {
	under: ['core/', 'modules/', 'themes/'],
	serve: /\.(css|js|woff2?|ttf|eot|svg|png|jpe?g|gif|ico|webp)$/i,
	skip: [/\/tests?\//i, /\/node_modules\//, /\.pcss\.css$/i, /profiles\/demo_umami\//]
};

/** The browser-fetched Drupal files of a tree, at their tree paths. */
export function bakeDrupalStatic(input: BakeInput): Promise<BakedFile[]> {
	return bakeAssets(input, DRUPAL_STATIC_RULES);
}

/** One library's files as tree paths, in declaration order. */
export type Library = {
	/** `<extension>/<name>`, which is how Drupal names it. */
	id: string;
	css: string[];
	js: string[];
};

/** What `agg/manifest.json` holds. The worker reads `libraries` and `files` and nothing else. */
export type AggregateManifest = {
	version: 1;
	libraries: Record<string, { css?: string; js?: string }>;
	files: Record<string, { css?: string[]; js?: string[] }>;
};

const SKIPPED_SEGMENTS = new Set(['node_modules', 'vendor', 'tests', 'test', '.git', 'coverage']);
const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const encoder = new TextEncoder();

/**
 * Reads every `*.libraries.yml` in the tree into a flat library list.
 *
 * A hand parser, not a YAML dependency: a libraries file is two levels of mapping whose leaves are
 * file paths. A library name it cannot parse is skipped and counted, so a changed shape shows up
 * as a count rather than as an empty aggregate.
 */
export async function readLibraries(
	input: BakeInput
): Promise<{ libraries: Library[]; skipped: number }> {
	const libraries: Library[] = [];
	let skipped = 0;
	const files = input.tree.entries
		.filter(
			(e) =>
				isRegularFile(e) &&
				e.path.endsWith('.libraries.yml') &&
				!e.path.split('/').some((segment) => SKIPPED_SEGMENTS.has(segment))
		)
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

	for (const file of files) {
		const extension = basename(file.path).replace(/\.libraries\.yml$/, '');
		const base = dirname(file.path);
		const text = decoder.decode(await entryBytes(input, file));
		let current: Library | null = null;
		let section: 'css' | 'js' | null = null;
		for (const raw of text.split('\n')) {
			const line = raw.replace(/\r$/, '');
			if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
			const indent = line.length - line.trimStart().length;
			const value = line.trim();

			if (indent === 0) {
				if (current) libraries.push(current);
				const name = value.replace(/:.*$/, '');
				current = /^[A-Za-z0-9_.-]+$/.test(name)
					? { id: `${extension}/${name}`, css: [], js: [] }
					: null;
				if (current === null) skipped++;
				section = null;
				continue;
			}
			if (current === null) continue;
			if (indent === 2) {
				section = value.startsWith('css:') ? 'css' : value.startsWith('js:') ? 'js' : null;
				continue;
			}
			if (section === null) continue;
			// a css group header (`theme:`, `base:`) has no extension and fails the same test
			const path = value.replace(/:.*$/, '').replace(/^['"]|['"]$/g, '');
			if (section === 'css' && path.endsWith('.css')) current.css.push(joinPath(base, path));
			if (section === 'js' && path.endsWith('.js')) current.js.push(joinPath(base, path));
		}
		if (current) libraries.push(current);
	}
	return { libraries, skipped };
}

const ABSOLUTE_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i;
const CSS_URL = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;

/**
 * Rewrites a stylesheet's relative `url()` targets to the absolute paths they resolved to in the
 * source. An aggregate is served from `/agg/`, so a relative target would otherwise resolve there.
 *
 * @param sourcePath the URL the source file is served at, which is what the relative targets meant.
 */
export function rebaseCssUrls(css: string, sourcePath: string): string {
	const dir = sourcePath.slice(0, sourcePath.lastIndexOf('/') + 1);
	return css.replace(CSS_URL, (whole: string, quote: string, target: string) => {
		const trimmed = target.trim();
		if (trimmed === '' || ABSOLUTE_TARGET.test(trimmed)) return whole;
		const at = new URL(trimmed, `https://agg.invalid${dir}`);
		return `url(${quote}${at.pathname}${at.search}${at.hash}${quote})`;
	});
}

/**
 * Builds the CSS and JS aggregates of every library and the manifest that maps each library to
 * them. Output paths are `agg/<name>`, where the name is the hash of the bytes.
 *
 * A library is replaced by its aggregate only when the page carries every one of its files in
 * order, so a file the tree does not hold is left out of the bytes and still listed in the
 * manifest. A library with no readable file gets no aggregate and no manifest entry.
 */
export async function bakeAggregates(input: BakeInput): Promise<BakedFile[]> {
	const { libraries } = await readLibraries(input);
	const byPath = new Map(
		input.tree.entries.filter(isRegularFile).map((e) => [e.path, e] as const)
	);
	const out = new Map<string, BakedFile>();
	const manifest: AggregateManifest = { version: 1, libraries: {}, files: {} };

	for (const library of libraries) {
		const entry: { css?: string; js?: string } = {};
		for (const kind of ['css', 'js'] as const) {
			const paths = library[kind];
			if (paths.length === 0) continue;
			const body = await bodyOf(input, byPath, paths, kind);
			if (body.length === 0) continue;
			const name = `${sha256Hex(body).slice(0, 16)}.${kind}`;
			out.set(`agg/${name}`, { path: `agg/${name}`, bytes: encoder.encode(body) });
			entry[kind] = name;
		}
		if (entry.css === undefined && entry.js === undefined) continue;

		manifest.libraries[library.id] = entry;
		const files: { css?: string[]; js?: string[] } = {};
		for (const kind of ['css', 'js'] as const) {
			if (entry[kind] === undefined) continue;
			const web = library[kind].map(webPath).filter((p): p is string => p !== null);
			if (web.length === library[kind].length) files[kind] = web;
		}
		manifest.files[library.id] = files;
	}

	out.set('agg/manifest.json', {
		path: 'agg/manifest.json',
		bytes: encoder.encode(`${JSON.stringify(manifest, null, '\t')}\n`)
	});
	return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The concatenated source of one library's files of a kind; a file the tree lacks adds nothing. */
async function bodyOf(
	input: BakeInput,
	byPath: Map<string, TreeEntry>,
	paths: readonly string[],
	kind: 'css' | 'js'
): Promise<string> {
	let body = '';
	for (const path of paths) {
		const entry = byPath.get(path);
		if (entry === undefined) continue;
		let text = decoder.decode(await entryBytes(input, entry));
		if (kind === 'css') text = rebaseCssUrls(text, `/${path}`);
		body +=
			kind === 'css'
				? `/* ${basename(path)} */\n${text}\n`
				: `/* ${basename(path)} */\n${text}\n;\n`;
	}
	return body;
}

/** A tree path as the URL Drupal emits for it, or null when it resolves outside the docroot. */
function webPath(path: string): string | null {
	return path === '..' || path.startsWith('../') ? null : `/${path}`;
}

/** Joins a directory and a relative path, resolving `.` and `..` the way a POSIX join does. */
function joinPath(base: string, rel: string): string {
	const out: string[] = [];
	for (const segment of `${base}/${rel}`.split('/')) {
		if (segment === '' || segment === '.') continue;
		if (segment === '..' && out.length > 0 && out[out.length - 1] !== '..') out.pop();
		else out.push(segment);
	}
	return out.join('/');
}

function dirname(path: string): string {
	const at = path.lastIndexOf('/');
	return at < 0 ? '' : path.slice(0, at);
}

function basename(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1);
}
