import { tokenize } from '@drupflare/anachron';
import { parse as parseYaml } from 'yaml';
import { entryBytes, isRegularFile } from '../../../bake/assets';
import type { BakeInput } from '../../../bake/types';

/** What the install order needs to know about one module. */
export interface ModuleInfo {
	name: string;
	/** Machine names from `dependencies:`, without the project prefix or version constraint. */
	dependencies: string[];
	/** Declares `hook_modules_installed`, as a procedural function or a `#[Hook]` attribute. */
	implementsModulesInstalled: boolean;
}

interface Token {
	t: string;
	s: string;
}

const TEST_PATH = /(^|\/)tests?\//;
const SOURCE = /\.(module|install|inc|php)$/;
const PROCEDURAL = /\.(module|install|inc)$/;
const SKIPPED = new Set(['T_WHITESPACE', 'T_COMMENT', 'T_DOC_COMMENT']);

/**
 * Reads every module in a tree from its `*.info.yml`, without booting PHP. Themes, profiles and
 * test directories are skipped. Of two copies of a module the one drupal would use counts.
 */
export async function scanModules(input: BakeInput): Promise<ModuleInfo[]> {
	const files = input.tree.entries.filter(isRegularFile).filter((e) => !TEST_PATH.test(e.path));
	const decoder = new TextDecoder();
	const byPath = new Map(files.map((e) => [e.path, e] as const));
	const text = async (path: string): Promise<string> =>
		decoder.decode(await entryBytes(input, byPath.get(path)!));

	const modules = new Map<string, { dirs: string[]; rank: number; dependencies: string[] }>();
	for (const { path } of files) {
		if (!path.endsWith('.info.yml')) continue;
		const name = path.slice(path.lastIndexOf('/') + 1, -'.info.yml'.length);
		const yaml = (parseYaml(await text(path)) ?? {}) as Record<string, unknown>;
		if ((yaml.type ?? 'module') !== 'module') continue;
		const dependencies = Array.isArray(yaml.dependencies)
			? yaml.dependencies.filter((d): d is string => typeof d === 'string').map(withoutPrefix)
			: [];
		const found = {
			dirs: [path.slice(0, Math.max(0, path.lastIndexOf('/')))],
			rank: originOf(path),
			dependencies
		};
		const held = modules.get(name);
		if (held === undefined || found.rank > held.rank) modules.set(name, found);
		else if (found.rank === held.rank) {
			// drupal takes whichever its directory scan reads last, so keep what either one needs
			held.dirs.push(...found.dirs);
			held.dependencies = [...new Set([...held.dependencies, ...dependencies])];
		}
	}

	const dirs = new Map(
		[...modules].flatMap(([name, m]) => m.dirs.map((dir) => [dir, name] as const))
	);
	const hooked = new Set<string>();
	for (const { path } of files) {
		if (!SOURCE.test(path)) continue;
		const owner = ownerOf(path, dirs);
		if (owner === undefined || hooked.has(owner)) continue;
		const source = await text(path);
		// cheap prefilter; the tokenizer does the real match
		if (!source.includes('modules_installed')) continue;
		const tokens = tokenize(source).filter((tok) => !SKIPPED.has(tok.t));
		if (
			(PROCEDURAL.test(path) && declaresProcedural(tokens, `${owner}_modules_installed`)) ||
			hasHookAttribute(tokens)
		) {
			hooked.add(owner);
		}
	}

	return [...modules].map(([name, m]) => ({
		name,
		dependencies: m.dependencies,
		implementsModulesInstalled: hooked.has(name)
	}));
}

// drupal's precedence between copies of one extension: core, profiles, sites/all, the root, a site
function originOf(path: string): number {
	if (path.startsWith('core/')) return 0;
	if (path.startsWith('profiles/')) return 1;
	if (path.startsWith('sites/all/')) return 2;
	return path.startsWith('sites/') ? 4 : 3;
}

function withoutPrefix(dep: string): string {
	return dep
		.replace(/\s*\(.*\)\s*$/, '')
		.split(':')
		.pop()!
		.trim();
}

// the nearest module directory above the file, so a nested module keeps its own hooks
function ownerOf(path: string, dirs: ReadonlyMap<string, string>): string | undefined {
	let dir = path.slice(0, Math.max(0, path.lastIndexOf('/')));
	for (;;) {
		const owner = dirs.get(dir);
		if (owner !== undefined || dir === '') return owner;
		dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')));
	}
}

function declaresProcedural(tokens: readonly Token[], fn: string): boolean {
	return tokens.some(
		(tok, i) =>
			tok.t === 'T_FUNCTION' && tokens[i + 1]?.t === 'T_STRING' && tokens[i + 1]!.s === fn
	);
}

// #[Hook('modules_installed')] or #[Hook(hook: 'modules_installed')], with any namespace
function hasHookAttribute(tokens: readonly Token[]): boolean {
	return tokens.some((tok, i) => {
		if (tok.t !== 'T_ATTRIBUTE') return false;
		const name = tokens[i + 1];
		if (name === undefined || name.s.split('\\').pop() !== 'Hook') return false;
		if (tokens[i + 2]?.s !== '(') return false;
		let k = i + 3;
		if (tokens[k]?.s === 'hook' && tokens[k + 1]?.s === ':') k += 2;
		const arg = tokens[k];
		return (
			arg?.t === 'T_CONSTANT_ENCAPSED_STRING' && arg.s.slice(1, -1) === 'modules_installed'
		);
	});
}
