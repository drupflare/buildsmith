import type { TailwindCompiler, ViteProject } from '../types';
import { resolveSpecifier } from './resolve';
import {
	absolute,
	baseOf,
	dirOf,
	globToRegExp,
	joinTree,
	readText,
	relative,
	treeFiles
} from './tree';

/** A stylesheet that Tailwind has to compile: it imports Tailwind or uses one of its at-rules. */
export const TAILWIND_HINT =
	/@import\s+['"]tailwindcss|@(?:tailwind|apply|theme|source|plugin|utility|reference)\b/;

/** Theme values as Tailwind's static theme declares them, by namespace, in declaration order. */
export interface ThemeVars {
	color: [string, string][];
	font: [string, string][];
	text: [string, string][];
	radius: [string, string][];
}

/** What Tailwind's `compile` reports beside `build`: its `@source` lines and its auto-detected root. */
interface CompiledSheet {
	build(candidates: string[]): string | Promise<string>;
	sources: { base: string; pattern: string; negated: boolean }[];
	root: null | 'none' | { base: string; pattern: string };
}

/** Paths the candidate scan skips: dependencies, hidden and lock files, stylesheets and the output. */
function skipForScan(path: string, outDir: string): boolean {
	const segments = path.split('/');
	if (segments.some((s) => s === 'node_modules' || s.startsWith('.'))) return true;
	if (path.endsWith('.css')) return true;
	if (outDir && (path === outDir || path.startsWith(`${outDir}/`))) return true;
	return /(?:^|[-.])lock(?:\.json)?$|\.lock$/.test(segments[segments.length - 1] as string);
}

/**
 * Compiles a Tailwind stylesheet with the injected compiler. Candidates come from the project's
 * own text files, selected by the `@source` lines Tailwind reports and by its automatic detection
 * from the stylesheet's root. Returns the compiled CSS and the theme values it declares.
 */
export async function compileTailwind(options: {
	project: ViteProject;
	compiler: TailwindCompiler;
	file: string;
	css: string;
	outDir: string;
}): Promise<{ css: string; theme: ThemeVars }> {
	const { project, compiler, file, css, outDir } = options;
	const dir = project.dir;
	const loadStylesheet = async (id: string, base: string) => {
		const from = joinTree(base, '_');
		const path = await resolveSpecifier(project, id, from, ['style', 'import']);
		if (path === null) throw new Error(`stylesheet ${id} from ${base} is not in the tree`);
		const bytes = await project.read(path);
		return {
			path: absolute(path),
			base: absolute(dirOf(path)),
			content: new TextDecoder().decode(bytes ?? new Uint8Array())
		};
	};

	const compiled = (await compiler.compile(css, {
		base: absolute(dirOf(file)),
		from: absolute(file),
		loadStylesheet
	})) as unknown as CompiledSheet;
	const { sources, root } = compiled;

	const ignore = await ignoreRules(project);
	const pool = new Set<string>();
	if (root !== 'none') {
		const rootDir = root ? relative(root.base) : dir;
		for (const path of treeFiles(project)) {
			if (under(path, rootDir) && !ignored(path, rootDir, ignore)) pool.add(path);
		}
	}
	const negated: ((path: string) => boolean)[] = [];
	for (const source of sources) {
		const target = joinTree(relative(source.base), source.pattern);
		const match = matcherFor(target);
		if (source.negated) {
			negated.push(match);
			continue;
		}
		const walk = walkBaseOf(target);
		const byExtension = /\*\.[^/]*$/.test(target);
		for (const path of treeFiles(project)) {
			if (match(path) && (byExtension || !ignored(path, walk, ignore))) pool.add(path);
		}
	}

	const candidates = new Set<string>();
	for (const path of pool) {
		if (skipForScan(path, outDir) || negated.some((skip) => skip(path))) continue;
		const text = await readText(project, path);
		if (text === null) continue;
		for (const token of candidatesIn(text)) candidates.add(token);
	}

	const built = await compiled.build([...candidates]);
	return { css: built, theme: themeVars(built) };
}

/** One `.gitignore` line: its pattern as a regular expression over paths below `dir`. */
interface IgnoreRule {
	dir: string;
	re: RegExp;
	negated: boolean;
	dirOnly: boolean;
}

/** Every `.gitignore` rule in the tree, shallow files first so a deeper file overrides them. */
async function ignoreRules(project: ViteProject): Promise<IgnoreRule[]> {
	const rules: IgnoreRule[] = [];
	for (const path of treeFiles(project)) {
		if (baseOf(path) !== '.gitignore') continue;
		const text = await readText(project, path);
		if (text !== null) rules.push(...parseIgnore(text, dirOf(path)));
	}
	const depth = (rule: IgnoreRule) => (rule.dir === '' ? 0 : rule.dir.split('/').length);
	return rules.sort((a, b) => depth(a) - depth(b));
}

function parseIgnore(text: string, dir: string): IgnoreRule[] {
	const rules: IgnoreRule[] = [];
	for (const raw of text.split('\n')) {
		let line = raw.replace(/\r$/, '').replace(/(?<!\\)\s+$/, '');
		if (line === '' || line.startsWith('#')) continue;
		const negated = line.startsWith('!');
		line = negated ? line.slice(1) : line.replace(/^\\([!#])/, '$1');
		const dirOnly = line.endsWith('/');
		if (dirOnly) line = line.slice(0, -1);
		const anchored = line.includes('/');
		line = line.replace(/^\//, '');
		if (line === '') continue;
		const body = globBody(line);
		rules.push({
			dir,
			re: new RegExp(anchored ? `^${body}$` : `(?:^|/)${body}$`),
			negated,
			dirOnly
		});
	}
	return rules;
}

/** A gitignore glob as a regular expression body: `**` spans directories, `*` and `?` do not. */
function globBody(glob: string): string {
	let out = '';
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i] as string;
		if (glob.startsWith('**/', i) && (i === 0 || glob[i - 1] === '/')) {
			out += '(?:.*/)?';
			i += 2;
		} else if (ch === '*') {
			if (glob[i + 1] === '*') {
				out += '.*';
				i++;
			} else {
				out += '[^/]*';
			}
		} else if (ch === '?') {
			out += '[^/]';
		} else if (ch === '[' && glob.indexOf(']', i + 1) > i + 1) {
			const end = glob.indexOf(']', i + 1);
			out += `[${glob.slice(i + 1, end).replace(/^!/, '^')}]`;
			i = end;
		} else if (ch === '\\' && i + 1 < glob.length) {
			out += escapeRe(glob[++i] as string);
		} else {
			out += escapeRe(ch);
		}
	}
	return out;
}

function escapeRe(ch: string): string {
	return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether the `.gitignore` rules at or below `base` exclude a tree path. Like Oxide's walk, a
 * directory an ancestor rule excludes takes everything under it, so a negation cannot reach in.
 */
function ignored(path: string, base: string, rules: IgnoreRule[]): boolean {
	const applicable = rules.filter((rule) => under(rule.dir, base) && under(path, rule.dir));
	if (applicable.length === 0) return false;
	const parts = path.split('/');
	for (let i = 1; i < parts.length; i++) {
		const dir = parts.slice(0, i).join('/');
		if (dir !== base && under(dir, base) && verdict(dir, true, applicable)) return true;
	}
	return verdict(path, false, applicable);
}

function verdict(path: string, isDir: boolean, rules: IgnoreRule[]): boolean {
	let out = false;
	for (const rule of rules) {
		if (path === rule.dir || !under(path, rule.dir) || (rule.dirOnly && !isDir)) continue;
		const rel = rule.dir === '' ? path : path.slice(rule.dir.length + 1);
		if (rule.re.test(rel)) out = !rule.negated;
	}
	return out;
}

/** The directory an explicit source walks: the leading segments of its pattern that hold no glob. */
function walkBaseOf(target: string): string {
	const segments: string[] = [];
	for (const segment of target.split('/')) {
		if (/[*?[]/.test(segment)) break;
		segments.push(segment);
	}
	return segments.join('/');
}

/**
 * Candidate class names in a file's text, read the way Tailwind's scanner reads them: an escape
 * ends a run and drops the rest of it (`.h-1\.5` in inline CSS yields `h-1`), a dot ends a run
 * unless a digit follows it, a run ending at `}` or `;` is a CSS value, and a bracketed arbitrary
 * value stays whole, commas and dots included.
 */
function candidatesIn(text: string): string[] {
	const runs = text.replace(/\\[^\s"'`<>{}\\=;,]*/g, ' ');
	const out: string[] = [];
	for (const match of runs.matchAll(/(?:\[[^\]\s]*\]|[^\s"'`<>{}\\=;,.[\]]|\.(?=\d))+/g)) {
		const next = runs[match.index + match[0].length];
		if (next !== '}' && next !== ';') out.push(match[0]);
	}
	return out;
}

function under(path: string, dir: string): boolean {
	return dir === '' || path === dir || path.startsWith(`${dir}/`);
}

/** A matcher for a directory (everything under it) or a glob with `*`, `**` or `?`. */
function matcherFor(target: string): (path: string) => boolean {
	if (/[*?]/.test(target)) {
		const re = globToRegExp(target);
		return (path) => re.test(path);
	}
	return (path) => under(path, target);
}

/** Reads `--color-*`, `--font-*`, `--text-*` and `--radius-*` declarations, first one per name. */
export function themeVars(css: string): ThemeVars {
	const vars: ThemeVars = { color: [], font: [], text: [], radius: [] };
	const seen = new Set<string>();
	for (const match of css.matchAll(/--(color|font|text|radius)-([a-z0-9-]+):\s*([^;]+);/g)) {
		const space = match[1] as keyof ThemeVars;
		const name = match[2] as string;
		const value = (match[3] as string).trim();
		if (name.includes('--') || seen.has(`${space}-${name}`)) continue;
		if (
			(space === 'font' && name.startsWith('weight-')) ||
			(space === 'text' && name.startsWith('shadow-'))
		) {
			continue;
		}
		seen.add(`${space}-${name}`);
		vars[space].push([name, value]);
	}
	return vars;
}
