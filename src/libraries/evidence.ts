import { parse as parseYaml } from 'yaml';
import type { TreeEntry } from '../core/types';
import { discoverLibraries, type Discovery } from './declare';

/** A library name that PHP asks for. `requirement` is set when the file also defines `hook_requirements`. */
export interface PhpRef {
	module: string;
	file: string;
	name: string;
	requirement: boolean;
}

/** What a tree says about libraries beyond its `*.libraries.yml` references. */
export interface Evidence {
	discovery: Discovery;
	/** Modules and themes the tree enables, with their dependencies. Undefined when the tree shows none. */
	enabled: ReadonlySet<string> | undefined;
	phpRefs: PhpRef[];
	/** Files that name a module-local `node_modules` or `vendor` directory. */
	localDirs: { module: string; file: string; dir: 'node_modules' | 'vendor' }[];
	/** Exact-version dependencies in module and theme `package.json` files. */
	packages: { module: string; file: string; name: string; version: string }[];
	/** Composer `suggest` keys in module and theme `composer.json` files, by last segment. */
	suggests: { module: string; file: string; name: string }[];
}

/** One reason a library is wanted: the module, the file that says so, and whether that module is enabled. */
export interface Want {
	module: string;
	kind: 'libraries' | 'php' | 'cdn' | 'composer-suggest';
	file: string;
	/** True or false when the tree shows enablement; null when it does not. */
	enabled: boolean | null;
	/** Whether this reason alone makes the library required. */
	required: boolean;
}

const SITE = /(?:^|\/)(?:modules|themes|profiles)\/(?:(?:contrib|custom)\/)?([^/]+)\//;
const PHP = /\.(module|install|theme|inc|php|profile)$/;
const LIB = /['"/]libraries\/([A-Za-z0-9_.-]+)/g;
const GET_PATH = /libraries_get_path\(\s*['"]([^'"]+)['"]/g;
const LOCAL = /__DIR__\s*\.\s*['"]\/?(node_modules|vendor)\b|['"]\/?node_modules\//;
const REQUIREMENTS = /function\s+\w+_requirements\s*\(/;
const EXACT = /^\d+\.\d+\.\d+$/;
const FIXTURE = /(^|\/)(core|tests?|fixtures)\//;

/**
 * Reads what a tree says about libraries. Works on a partial tree: each source is optional, and
 * without enablement evidence the result reports `enabled` as undefined.
 */
export async function gatherEvidence(
	entries: readonly Pick<TreeEntry, 'path'>[],
	read: (path: string) => Promise<Uint8Array>
): Promise<Evidence> {
	const discovery = await discoverLibraries(entries, read);
	const decoder = new TextDecoder();
	const text = async (path: string) => decoder.decode(await read(path));
	const seeds = new Set<string>();
	const deps = new Map<string, string[]>();
	const phpRefs: PhpRef[] = [];
	const localDirs: Evidence['localDirs'] = [];
	const packages: Evidence['packages'] = [];
	const suggests: Evidence['suggests'] = [];
	let known = false;
	for (const { path } of entries) {
		const base = path.slice(path.lastIndexOf('/') + 1);
		if (base === 'core.extension.yml') {
			// core's defaults and test fixtures are not a site's enablement
			if (FIXTURE.test(path)) continue;
			const doc = yamlMap(await text(path));
			const names = [...Object.keys(asMap(doc.module)), ...Object.keys(asMap(doc.theme))];
			if (names.length > 0) known = true;
			for (const name of names) seeds.add(name);
			continue;
		}
		if (base.endsWith('.info.yml')) {
			const doc = yamlMap(await text(path));
			if (doc.type === 'profile' && !FIXTURE.test(path)) {
				const names = listOf(doc.install);
				if (names.length > 0) known = true;
				for (const name of names) seeds.add(name);
			} else {
				deps.set(base.slice(0, -'.info.yml'.length), listOf(doc.dependencies).map(depName));
			}
			continue;
		}
		const module = SITE.exec(path)?.[1];
		if (module === undefined || path.includes('/vendor/') || path.includes('/node_modules/')) {
			continue;
		}
		if (PHP.test(base)) {
			const src = await text(path);
			const requirement = REQUIREMENTS.test(src);
			const names = new Set<string>();
			for (const match of src.matchAll(LIB)) names.add(match[1]!);
			for (const match of src.matchAll(GET_PATH)) names.add(match[1]!.split('/').pop()!);
			for (const name of names) phpRefs.push({ module, file: path, name, requirement });
			const local = LOCAL.exec(src);
			if (local) {
				const dir = (local[1] ?? 'node_modules') as 'node_modules' | 'vendor';
				localDirs.push({ module, file: path, dir });
			}
		} else if (base === 'package.json') {
			const doc = jsonMap(await text(path));
			const all = { ...asMap(doc.dependencies), ...asMap(doc.devDependencies) };
			for (const [name, version] of Object.entries(all)) {
				if (typeof version === 'string' && EXACT.test(version)) {
					packages.push({ module, file: path, name, version });
				}
			}
		} else if (base === 'composer.json') {
			for (const key of Object.keys(asMap(jsonMap(await text(path)).suggest))) {
				suggests.push({ module, file: path, name: key.split('/').pop()! });
			}
		}
	}
	const enabled = known ? closure(seeds, deps) : undefined;
	return { discovery, enabled, phpRefs, localDirs, packages, suggests };
}

/** Every reason the tree gives for wanting `name`, with whether each one makes it required. */
export function wantsOf(name: string, evidence: Evidence): Want[] {
	const enabledOf = (module: string) =>
		evidence.enabled === undefined ? null : evidence.enabled.has(module);
	const wants: Want[] = [];
	for (const block of evidence.discovery.blocks) {
		const enabled = enabledOf(block.module);
		if (block.refs.some(([lib]) => lib === name)) {
			wants.push({
				module: block.module,
				kind: 'libraries',
				file: block.file,
				enabled,
				required: enabled !== false
			});
		}
		for (const cdn of block.cdn) {
			if (cdn.package.split('/').pop() === name) {
				wants.push({
					module: block.module,
					kind: 'cdn',
					file: block.file,
					enabled,
					required: false
				});
			}
		}
	}
	for (const ref of evidence.phpRefs) {
		if (ref.name !== name) continue;
		const enabled = enabledOf(ref.module);
		wants.push({
			module: ref.module,
			kind: 'php',
			file: ref.file,
			enabled,
			required: ref.requirement && enabled !== false
		});
	}
	for (const suggest of evidence.suggests) {
		if (suggest.name !== name) continue;
		wants.push({
			module: suggest.module,
			kind: 'composer-suggest',
			file: suggest.file,
			enabled: enabledOf(suggest.module),
			required: false
		});
	}
	return wants;
}

/** Required when any reason makes it so; otherwise optional. */
export function levelOf(wants: readonly Want[]): 'required' | 'optional' {
	return wants.some((want) => want.required) ? 'required' : 'optional';
}

function closure(seeds: ReadonlySet<string>, deps: ReadonlyMap<string, string[]>): Set<string> {
	const out = new Set<string>();
	const queue = [...seeds];
	while (queue.length > 0) {
		const name = queue.pop()!;
		if (out.has(name)) continue;
		out.add(name);
		queue.push(...(deps.get(name) ?? []));
	}
	return out;
}

/** `drupal:views` and `token:token` name the module after the colon. */
const depName = (dep: string) => dep.split(':').pop()!.trim();

const listOf = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const asMap = (value: unknown): Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

function yamlMap(text: string): Record<string, unknown> {
	try {
		return asMap(parseYaml(text));
	} catch {
		return {};
	}
}

function jsonMap(text: string): Record<string, unknown> {
	try {
		return asMap(JSON.parse(text));
	} catch {
		return {};
	}
}
