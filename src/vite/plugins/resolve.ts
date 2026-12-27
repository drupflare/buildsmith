import type { ViteProject } from '../types';
import { dirOf, joinTree, readText } from './tree';

const EXTENSIONS = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.json'];

/**
 * Resolves an import to a tree path, the way Node and Vite do for the cases a theme uses: relative
 * and root-relative files, `node_modules` packages with `exports`, `module` or `main`.
 * `conditions` are tried in order inside `exports`.
 */
export async function resolveSpecifier(
	project: ViteProject,
	specifier: string,
	from: string,
	conditions: string[]
): Promise<string | null> {
	if (specifier.startsWith('.')) {
		const path = resolveFile(project, joinTree(dirOf(from), specifier));
		return path === null ? null : browserRemap(project, path);
	}
	if (specifier.startsWith('/')) {
		const path = resolveFile(project, joinTree(specifier));
		return path === null ? null : browserRemap(project, path);
	}
	const importer = await nearestPackage(project, from);
	const bare = importer && browserMap(importer.pkg)?.[specifier];
	if (importer && typeof bare === 'string') {
		return resolveFile(project, joinTree(importer.dir, bare));
	}
	const { name, subpath } = splitPackage(specifier);
	for (let dir = dirOf(from); ; dir = dirOf(dir)) {
		const pkgDir = joinTree(dir, 'node_modules', name);
		const pkg = await readPackage(project, pkgDir);
		if (pkg) {
			const found = await resolvePackage(project, pkgDir, pkg, subpath, conditions);
			if (found) return browserRemap(project, found);
		}
		if (dir === '') break;
	}
	return null;
}

/** The `browser` object of a package.json, when it has one. */
function browserMap(pkg: Record<string, unknown>): Record<string, unknown> | undefined {
	const map = pkg.browser;
	return map && typeof map === 'object' ? (map as Record<string, unknown>) : undefined;
}

/** The nearest package.json at or above `path`, and its directory. */
async function nearestPackage(
	project: ViteProject,
	path: string
): Promise<{ dir: string; pkg: Record<string, unknown> } | null> {
	for (let dir = dirOf(path); ; dir = dirOf(dir)) {
		const pkg = await readPackage(project, dir);
		if (pkg) return { dir, pkg };
		if (dir === '') return null;
	}
}

/**
 * Applies the `browser` object of the package that owns `path`, as Vite does for a browser build.
 * Returns null when the mapped file is not in the tree.
 */
async function browserRemap(project: ViteProject, path: string): Promise<string | null> {
	const owner = await nearestPackage(project, path);
	const map = owner && browserMap(owner.pkg);
	if (!owner || !map) return path;
	const rel = `./${owner.dir === '' ? path : path.slice(owner.dir.length + 1)}`;
	const target = map[rel];
	if (typeof target !== 'string') return path;
	return resolveFile(project, joinTree(owner.dir, target));
}

function splitPackage(specifier: string): { name: string; subpath: string } {
	const parts = specifier.split('/');
	const size = specifier.startsWith('@') ? 2 : 1;
	return {
		name: parts.slice(0, size).join('/'),
		subpath: parts.slice(size).join('/')
	};
}

async function readPackage(
	project: ViteProject,
	pkgDir: string
): Promise<Record<string, unknown> | null> {
	const path = joinTree(pkgDir, 'package.json');
	if (!isFile(project, path)) return null;
	const text = await readText(project, path);
	return text === null ? null : (JSON.parse(text) as Record<string, unknown>);
}

async function resolvePackage(
	project: ViteProject,
	pkgDir: string,
	pkg: Record<string, unknown>,
	subpath: string,
	conditions: string[]
): Promise<string | null> {
	const exportsMap = pkg.exports;
	if (exportsMap !== undefined) {
		const key = subpath ? `./${subpath}` : '.';
		const target = exportTarget(exportsMap, key, conditions);
		if (target === null) return null;
		return resolveFile(project, joinTree(pkgDir, target));
	}
	if (subpath) return resolveFile(project, joinTree(pkgDir, subpath));
	const entry = pkg.module ?? pkg.main ?? 'index.js';
	return resolveFile(project, joinTree(pkgDir, String(entry)));
}

/** Finds `key` in an `exports` value, following conditions and `*` patterns. */
function exportTarget(exportsMap: unknown, key: string, conditions: string[]): string | null {
	if (typeof exportsMap === 'string') return key === '.' ? exportsMap : null;
	if (Array.isArray(exportsMap)) return exportTarget(exportsMap[0], key, conditions);
	if (!exportsMap || typeof exportsMap !== 'object') return null;

	const map = exportsMap as Record<string, unknown>;
	const keys = Object.keys(map);
	const isSubpathMap = keys.some((k) => k.startsWith('.'));
	if (!isSubpathMap) {
		return conditionTarget(map, conditions);
	}

	if (key in map) return conditionTarget(map[key] as Record<string, unknown>, conditions);
	for (const pattern of keys) {
		const star = pattern.indexOf('*');
		if (star < 0) continue;
		const prefix = pattern.slice(0, star);
		const suffix = pattern.slice(star + 1);
		if (
			key.startsWith(prefix) &&
			key.endsWith(suffix) &&
			key.length >= prefix.length + suffix.length
		) {
			const hit = key.slice(prefix.length, key.length - suffix.length);
			const target = conditionTarget(map[pattern] as Record<string, unknown>, conditions);
			return target === null ? null : target.split('*').join(hit);
		}
	}
	return null;
}

function conditionTarget(value: unknown, conditions: string[]): string | null {
	if (typeof value === 'string') return value;
	if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : null;
	if (!value || typeof value !== 'object') return null;
	const map = value as Record<string, unknown>;
	for (const condition of [...conditions, 'default']) {
		if (condition in map) {
			const target = conditionTarget(map[condition], conditions);
			if (target !== null) return target;
		}
	}
	return null;
}

/** Resolves an extensionless or index path to the tree file it names; null when none exists. */
export function resolveFile(project: ViteProject, path: string): string | null {
	for (const ext of EXTENSIONS) {
		if (isFile(project, path + ext)) return path + ext;
	}
	for (const ext of EXTENSIONS.slice(1)) {
		const index = joinTree(path, `index${ext}`);
		if (isFile(project, index)) return index;
	}
	return null;
}

const pathSets = new WeakMap<readonly unknown[], Set<string>>();

function isFile(project: ViteProject, path: string): boolean {
	let set = pathSets.get(project.entries);
	if (!set) {
		set = new Set(project.entries.map((entry) => entry.path));
		pathSets.set(project.entries, set);
	}
	return set.has(path);
}
