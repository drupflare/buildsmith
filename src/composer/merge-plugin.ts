import { BuildsmithError } from '../core/errors';
import { readJsonLoose } from './json';

type Json = Record<string, unknown>;

/** The `extra.merge-plugin` settings of a composer.json, with the plugin's defaults applied. */
export interface MergePluginConfig {
	/** Glob patterns of files to merge. A pattern that matches nothing is a warning. */
	include: string[];
	/** Glob patterns of files that must each match a file. A pattern that matches nothing throws. */
	require: string[];
	recurse: boolean;
	/** Last file wins on duplicate package declarations. Never true together with `ignoreDuplicates`. */
	replace: boolean;
	/** First file wins on duplicate package declarations, with no warning. */
	ignoreDuplicates: boolean;
	mergeDev: boolean;
	mergeExtra: boolean;
	mergeExtraDeep: boolean;
	mergeReplace: boolean;
	mergeScripts: boolean;
}

/** What {@link mergeIncludes} produced. */
export interface MergeResult {
	/** The root composer.json with the included sections merged in. The input is not changed. */
	composerJson: Json;
	/** Paths of the merged files, in merge order. */
	merged: string[];
	/** Include patterns that matched nothing, skipped merge options and repairs, one line each. */
	warnings: string[];
}

const isObject = (value: unknown): value is Json =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const stringList = (value: unknown, key: string): string[] => {
	if (value === undefined) return [];
	const list = typeof value === 'string' ? [value] : value;
	if (!Array.isArray(list) || !list.every((item) => typeof item === 'string')) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`merge-plugin.${key} must be a string or a list of strings`,
			{ stage: 'inspect', remedy: `write merge-plugin.${key} as a path or a list of paths` }
		);
	}
	return list.map((item) => item.replace(/^\.\//, ''));
};

/**
 * Reads `extra.merge-plugin` from a parsed composer.json with the defaults the plugin's README
 * gives. Returns undefined when the section is absent. Throws `UnsupportedFeature` when `include`
 * or `require` is neither a string nor a list of strings.
 */
export function readMergePlugin(composerJson: Json): MergePluginConfig | undefined {
	const extra = isObject(composerJson.extra) ? composerJson.extra : {};
	const section = extra['merge-plugin'];
	if (!isObject(section)) return undefined;
	const flag = (key: string, fallback: boolean) =>
		typeof section[key] === 'boolean' ? section[key] : fallback;
	const ignoreDuplicates = flag('ignore-duplicates', false);
	return {
		include: stringList(section.include, 'include'),
		require: stringList(section.require, 'require'),
		recurse: flag('recurse', true),
		replace: flag('replace', false) && !ignoreDuplicates,
		ignoreDuplicates,
		mergeDev: flag('merge-dev', true),
		mergeExtra: flag('merge-extra', false),
		mergeExtraDeep: flag('merge-extra-deep', false),
		mergeReplace: flag('merge-replace', true),
		mergeScripts: flag('merge-scripts', false)
	};
}

/**
 * Merges the composer.json files a merge-plugin section includes into a copy of the root, the way
 * wikimedia/composer-merge-plugin does at Composer run time. `files` holds the candidate files by
 * project-relative path; each include pattern is a PHP `glob()` pattern (`*`, `?`, `[...]`, no
 * `**`) resolved against the directory of the file that names it. Included files merge in
 * alphabetical order within a pattern. Their own `merge-plugin` sections are followed when
 * `recurse` is on, and a file merges at most once, so cycles end.
 *
 * Merged: `require`, `require-dev` (merge-dev), `conflict`, `provide`, `replace` (merge-replace),
 * `suggest`, `repositories`, `autoload`, `autoload-dev` (merge-dev), and `extra` (merge-extra).
 * Without `replace` the root wins on a clash and a differing `require` constraint is a warning;
 * with `replace` the included file wins. Throws `LockMismatch` when a `require` pattern matches no
 * file, and `LockMismatch` when an included file is not a JSON object.
 */
export function mergeIncludes(composerJson: Json, files: Map<string, string>): MergeResult {
	const out = structuredClone(composerJson);
	const merged: string[] = [];
	const warnings: string[] = [];
	const config = readMergePlugin(composerJson);
	if (config === undefined) return { composerJson: out, merged, warnings };

	const seen = new Set<string>();
	const include = (
		patterns: string[],
		dir: string,
		required: boolean,
		cfg: MergePluginConfig
	) => {
		for (const pattern of patterns) {
			const full = joinPath(dir, pattern);
			const shape = globToRegExp(full);
			const matches = [...files.keys()].filter((path) => shape.test(path)).sort();
			if (matches.length === 0) {
				if (required) {
					throw new BuildsmithError(
						'LockMismatch',
						`merge-plugin require ${full} matched no file`,
						{
							stage: 'resolve',
							remedy: 'add the file to the project or remove the pattern from merge-plugin.require'
						}
					);
				}
				warnings.push(`merge-plugin: include ${full} matched no file`);
			}
			for (const path of matches) {
				if (seen.has(path)) continue;
				seen.add(path);
				visit(path, cfg);
			}
		}
	};

	const visit = (path: string, cfg: MergePluginConfig) => {
		const loose = readJsonLoose(files.get(path) ?? '', path);
		warnings.push(...loose.repairs.map((repair) => `${path}: ${repair}`));
		if (!isObject(loose.value)) {
			throw new BuildsmithError('LockMismatch', `${path} is not a JSON object`, {
				stage: 'resolve',
				remedy: 'fix the file so it holds one JSON object'
			});
		}
		mergeSections(out, loose.value, path, cfg, warnings);
		merged.push(path);
		const nested = cfg.recurse ? readMergePlugin(loose.value) : undefined;
		if (nested) {
			include(nested.include, dirOf(path), false, nested);
			include(nested.require, dirOf(path), true, nested);
		}
	};

	include(config.include, '', false, config);
	include(config.require, '', true, config);
	return { composerJson: out, merged, warnings };
}

function mergeSections(
	target: Json,
	source: Json,
	path: string,
	cfg: MergePluginConfig,
	warnings: string[]
): void {
	const keys = ['conflict', 'provide', 'suggest'];
	if (cfg.mergeReplace) keys.push('replace');
	keys.push('require');
	if (cfg.mergeDev) keys.push('require-dev');
	for (const key of keys) {
		mergeLinks(target, source, key, path, cfg, warnings);
	}
	mergeRepositories(target, source, path, cfg, warnings);
	mergeAutoload(target, source, 'autoload');
	if (cfg.mergeDev) mergeAutoload(target, source, 'autoload-dev');
	if (cfg.mergeExtra && isObject(source.extra)) {
		const rest: Json = { ...source.extra };
		delete rest['merge-plugin'];
		mergeValues(objectAt(target, 'extra'), rest, cfg);
	}
	if (cfg.mergeScripts && isObject(source.scripts)) {
		warnings.push(
			`merge-plugin: scripts in ${path} are not merged, buildsmith runs no scripts`
		);
	}
}

function mergeLinks(
	target: Json,
	source: Json,
	key: string,
	path: string,
	cfg: MergePluginConfig,
	warnings: string[]
): void {
	const from = source[key];
	if (!isObject(from)) return;
	const into = objectAt(target, key);
	for (const [name, value] of Object.entries(from)) {
		if (!Object.hasOwn(into, name)) {
			into[name] = value;
		} else if (cfg.replace) {
			into[name] = value;
		} else if ((key === 'require' || key === 'require-dev') && !cfg.ignoreDuplicates) {
			if (into[name] !== value) {
				warnings.push(
					`merge-plugin: ${name} ${String(into[name])} from the root kept, ${String(value)} in ${path} ignored`
				);
			}
		}
	}
}

function mergeRepositories(
	target: Json,
	source: Json,
	path: string,
	cfg: MergePluginConfig,
	warnings: string[]
): void {
	const from = source.repositories;
	if (from === undefined) return;
	const current = target.repositories;
	if ((current === undefined || isObject(current)) && isObject(from)) {
		const into = objectAt(target, 'repositories');
		for (const [name, repo] of Object.entries(from)) {
			if (!Object.hasOwn(into, name) || cfg.replace) {
				into[name] = repo;
			} else if (
				!cfg.ignoreDuplicates &&
				JSON.stringify(into[name]) !== JSON.stringify(repo)
			) {
				warnings.push(
					`merge-plugin: repository ${name} in ${path} ignored, the root defines it`
				);
			}
		}
		return;
	}
	// ponytail: dedupe compares JSON text; reordered keys count as different.
	const have = Array.isArray(current) ? current : isObject(current) ? Object.values(current) : [];
	const add = Array.isArray(from) ? from : isObject(from) ? Object.values(from) : [];
	target.repositories = [
		...have,
		...add.filter((repo) => !have.some((h) => JSON.stringify(h) === JSON.stringify(repo)))
	];
}

function mergeAutoload(target: Json, source: Json, key: 'autoload' | 'autoload-dev'): void {
	const from = source[key];
	if (!isObject(from)) return;
	const into = objectAt(target, key);
	for (const [type, rules] of Object.entries(from)) {
		if (!Object.hasOwn(into, type)) {
			into[type] = rules;
			continue;
		}
		const have = into[type];
		if (Array.isArray(have) && Array.isArray(rules)) {
			into[type] = [...new Set([...have, ...rules])];
		} else if (isObject(have) && isObject(rules)) {
			into[type] = { ...rules, ...have };
		}
	}
}

function mergeValues(into: Json, from: Json, cfg: MergePluginConfig): void {
	for (const [key, value] of Object.entries(from)) {
		if (!Object.hasOwn(into, key)) {
			into[key] = value;
		} else if (cfg.mergeExtraDeep && isObject(into[key]) && isObject(value)) {
			mergeValues(into[key], value, cfg);
		} else if (cfg.replace) {
			into[key] = value;
		}
	}
}

function objectAt(target: Json, key: string): Json {
	const found = target[key];
	if (isObject(found)) return found;
	const created: Json = {};
	target[key] = created;
	return created;
}

function joinPath(dir: string, pattern: string): string {
	return dir === '' ? pattern : `${dir}/${pattern}`;
}

function dirOf(path: string): string {
	return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

// PHP glob() semantics without GLOB_BRACE: `*` and `?` stop at a slash.
function globToRegExp(pattern: string): RegExp {
	let out = '';
	for (const ch of pattern) {
		if (ch === '*') out += '[^/]*';
		else if (ch === '?') out += '[^/]';
		else if (ch === '[' || ch === ']') out += ch;
		else out += ch.replace(/[.+^${}()|\\]/g, '\\$&');
	}
	return new RegExp(`^${out}$`);
}
