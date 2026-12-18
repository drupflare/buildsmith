import { md5 } from '@noble/hashes/legacy.js';
import { BuildsmithError } from '../core/errors';
import { toHex } from '../core/hash';
import { generatePlatformCheck, type PlatformLinks } from './platform-check';
import { CLASS_LOADER_PHP } from './templates/class-loader';
import { INSTALLED_VERSIONS_PHP } from './templates/installed-versions';
import { COMPOSER_LICENSE } from './templates/license';

/** Autoload rules as composer.json spells them. */
export interface AutoloadRules {
	'psr-0'?: Record<string, string | readonly string[]>;
	'psr-4'?: Record<string, string | readonly string[]>;
	classmap?: readonly string[];
	files?: readonly string[];
	'exclude-from-classmap'?: readonly string[];
}

/**
 * One installed package. `installPath` is project-relative, as Composer's installed.json records it,
 * because installer-paths put contrib packages outside vendor. Null for a metapackage.
 */
export interface AutoloadPackage {
	name: string;
	installPath: string | null;
	autoload?: AutoloadRules;
	requires?: readonly string[];
	replaces?: readonly string[];
	provides?: readonly string[];
	includePaths?: readonly string[];
	/** Constraint maps the platform check reads. Absent means the package has none. */
	platform?: PlatformLinks;
}

/** Read access to the project tree. Paths are relative to the project root; '' is the root. */
export interface SourceTree {
	/** Whether a path is a file, a directory, or missing (null). */
	kind(path: string): 'file' | 'dir' | null;
	/** The file's text, or null when the path is missing or a directory. */
	read(path: string): string | null;
	/** Every file under a directory, as project-relative paths. Only called for directories. */
	list(path: string): string[];
}

/** What one autoload dump reads. */
export interface AutoloadInput {
	root: {
		name: string;
		requires?: readonly string[];
		autoload?: AutoloadRules;
		autoloadDev?: AutoloadRules;
		platform?: PlatformLinks;
	};
	/** Project-relative files the autoloader requires before every package's own files. */
	firstFiles?: readonly string[];
	/** Installed packages other than the root, in lock order. */
	packages: readonly AutoloadPackage[];
	devMode: boolean;
	/** Dev package names from the lock. An empty list selects the legacy dev filter when devMode is false. */
	devPackageNames?: readonly string[];
	/** Scan PSR-0 and PSR-4 directories into the classmap (`optimize-autoloader`). */
	optimize: boolean;
	/** `false` writes no platform check. `true` and `'php-only'` write `platform_check.php` when there is something to check. */
	platformCheck: boolean | 'php-only';
	/** The content-hash of the lock, which names the generated classes. */
	suffix: string;
	tree: SourceTree;
	/** Lists the fully qualified names of the classes a PHP source declares. */
	scanClasses: (source: string) => string[];
}

const VENDOR = 'vendor';
const EXTENSIONS = ['php', 'inc', 'hh'];

interface Entry {
	name: string;
	/** Project-relative install directory, '' for the root, or null when not installed. */
	installRel: string | null;
	rules: AutoloadRules;
	requires: readonly string[];
	replaces: readonly string[];
	provides: readonly string[];
	includePaths: readonly string[];
}

/** A PHP value for the var_export layout. Strings are quoted, `code` is raw PHP. */
type PhpNode = number | { code: string } | { entries: [string | number, PhpNode][] };

/**
 * Generates the files Composer writes into `vendor/` for an optimized classmap dump. The result maps
 * vendor-relative paths to file text. Throws `Unsatisfiable` when a scanned classmap directory is
 * missing, and whatever `generatePlatformCheck` throws for a platform-check it cannot write.
 */
export function generateAutoload(input: AutoloadInput): Map<string, string> {
	// the suffix becomes part of PHP class names, and a root composer.json can set it
	if (!/^[A-Za-z0-9_]+$/.test(input.suffix)) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`autoloader suffix "${input.suffix}" is not a plain identifier fragment`,
			{
				stage: 'layout',
				remedy: 'use letters, digits and underscores in config.autoloader-suffix'
			}
		);
	}
	const platformCheck =
		input.platformCheck === false
			? null
			: generatePlatformCheck({
					packages: [
						{ name: input.root.name, ...input.root.platform },
						...input.packages.map((p) => ({ name: p.name, ...p.platform }))
					],
					devPackageNames: input.devPackageNames,
					checkPlatform: input.platformCheck
				});
	const root: Entry = {
		name: input.root.name,
		installRel: '',
		rules: input.devMode
			? mergeRules(input.root.autoload ?? {}, input.root.autoloadDev ?? {})
			: (input.root.autoload ?? {}),
		requires: input.root.requires ?? [],
		replaces: [],
		provides: [],
		includePaths: []
	};
	const others: Entry[] = input.packages.map((p) => ({
		name: p.name,
		installRel: p.installPath === null ? null : normalizeRel(p.installPath),
		rules: p.autoload ?? {},
		requires: p.requires ?? [],
		replaces: p.replaces ?? [],
		provides: p.provides ?? [],
		includePaths: p.includePaths ?? []
	}));
	const filtered = input.devMode
		? others
		: input.devPackageNames?.length
			? others.filter((e) => !input.devPackageNames!.includes(e.name))
			: filterByRequirements(others, root);
	const sorted = [...sortByWeight(filtered), root];
	const reversed = [...sorted].reverse();

	const psr0 = collectPsr(reversed, 'psr-0');
	const psr4 = collectPsr(reversed, 'psr-4');
	const classmapDirs = collectPaths(reversed, 'classmap');
	const files = new Map<string, string>();
	for (const path of input.firstFiles ?? []) {
		files.set(
			toHex(md5(new TextEncoder().encode(`${root.name}:${path}`))),
			relativeFor(root.installRel ?? '', path)
		);
	}
	for (const [id, rel] of collectFiles(sorted)) files.set(id, rel);
	const exclude = collectExclude(sorted, input.tree);
	const sortedPsr0 = krsort(psr0);
	const sortedPsr4 = krsort(psr4);

	const classMap = new Map<string, string>();
	const scanned = new Set<string>();
	const scanner = new Scanner(input, classMap, scanned, exclude);
	for (const dir of classmapDirs) scanner.scanPaths(dir, 'classmap');
	if (input.optimize) {
		const groups = new Map<string, { paths: string[]; type: 'psr-4' | 'psr-0' }[]>();
		for (const [type, map] of [
			['psr-4', sortedPsr4],
			['psr-0', sortedPsr0]
		] as const) {
			for (const [ns, paths] of map) {
				groups.set(ns, [...(groups.get(ns) ?? []), { paths, type }]);
			}
		}
		for (const ns of sortKeys([...groups.keys()]).reverse()) {
			for (const group of groups.get(ns)!) {
				for (const dir of group.paths) {
					if (input.tree.kind(normalizeRel(dir)) !== 'dir') continue;
					scanner.scanPaths(normalizeRel(dir), group.type, ns);
				}
			}
		}
	}
	classMap.set('Composer\\InstalledVersions', `${VENDOR}/composer/InstalledVersions.php`);
	const sortedClassMap = sortEntries(classMap);

	const out = new Map<string, string>();
	out.set(
		'composer/autoload_namespaces.php',
		fileFor('autoload_namespaces.php', psr0Lines(sortedPsr0))
	);
	out.set('composer/autoload_psr4.php', fileFor('autoload_psr4.php', psr4Lines(sortedPsr4)));
	out.set(
		'composer/autoload_classmap.php',
		fileFor('autoload_classmap.php', classMapLines(sortedClassMap))
	);
	const includePaths = includePathLines(others, root);
	if (includePaths !== null)
		out.set('composer/include_paths.php', fileFor('include_paths.php', includePaths));
	if (files.size > 0)
		out.set('composer/autoload_files.php', fileFor('autoload_files.php', filesLines(files)));
	out.set(
		'composer/autoload_static.php',
		staticFile(input.suffix, {
			psr0: sortedPsr0,
			psr4: sortedPsr4,
			classMap: sortedClassMap,
			files
		})
	);
	out.set('autoload.php', autoloadFile(input.suffix));
	if (platformCheck !== null) out.set('composer/platform_check.php', platformCheck);
	out.set(
		'composer/autoload_real.php',
		autoloadReal(input.suffix, includePaths !== null, files.size > 0, platformCheck !== null)
	);
	out.set('composer/ClassLoader.php', CLASS_LOADER_PHP);
	out.set('composer/InstalledVersions.php', INSTALLED_VERSIONS_PHP);
	out.set('composer/LICENSE', COMPOSER_LICENSE);
	return out;
}

class Scanner {
	readonly #input: AutoloadInput;
	readonly #classMap: Map<string, string>;
	readonly #scanned: Set<string>;
	readonly #excluded: readonly string[];

	constructor(
		input: AutoloadInput,
		classMap: Map<string, string>,
		scanned: Set<string>,
		excluded: readonly string[]
	) {
		this.#input = input;
		this.#classMap = classMap;
		this.#scanned = scanned;
		this.#excluded = excluded;
	}

	/** Adds the classes of every PHP file under `path` to the classmap. */
	scanPaths(raw: string, type: 'classmap' | 'psr-4' | 'psr-0', namespace?: string): void {
		const path = normalizeRel(raw);
		const files = this.#filesOf(path);
		const excluded = exclusionFor(path, this.#excluded, this.#input.tree);
		for (const file of files) {
			const abs = absOf(file);
			if (this.#scanned.has(abs)) continue;
			if (excluded && excluded.test(abs)) continue;
			const source = this.#input.tree.read(file);
			if (source === null) {
				throw new BuildsmithError('Unsatisfiable', `${file} cannot be read`, {
					remedy: 'check the package install and its autoload paths'
				});
			}
			let classes = this.#input.scanClasses(source);
			if (type === 'classmap') {
				this.#scanned.add(abs);
			} else {
				classes = filterByNamespace(classes, file, path, namespace ?? '', type);
				if (classes.length > 0) this.#scanned.add(abs);
			}
			for (const cls of classes) {
				if (!this.#classMap.has(cls)) this.#classMap.set(cls, file);
			}
		}
	}

	#filesOf(path: string): string[] {
		const kind = this.#input.tree.kind(path);
		if (kind === 'file') return hasPhpExtension(path) ? [path] : [];
		if (kind === null) {
			throw new BuildsmithError(
				'Unsatisfiable',
				`cannot scan ${path}: not a file or directory`,
				{
					remedy: 'check the autoload paths of the packages'
				}
			);
		}
		return sortKeys(this.#input.tree.list(path).filter(hasPhpExtension));
	}
}

function hasPhpExtension(path: string): boolean {
	const base = path.slice(path.lastIndexOf('/') + 1);
	const dot = base.lastIndexOf('.');
	return dot !== -1 && EXTENSIONS.includes(base.slice(dot + 1));
}

/** The exclusion regex for one scanned directory, as Composer builds it, or null when nothing applies. */
function exclusionFor(dir: string, excluded: readonly string[], tree: SourceTree): RegExp | null {
	const list = [...excluded];
	const dirAbs = dir === '' ? '' : `/${dir}`;
	if (`/${VENDOR}`.startsWith(`${dirAbs}/`)) list.push(pregQuote(`/${VENDOR}/`));
	if (list.length === 0) return null;
	let kept = list;
	if (tree.kind(dir) !== null) {
		const dirMatch = pregQuote(dirAbs);
		kept = list.filter((pattern) => {
			const prefix = constantPrefix(pattern);
			return prefix.startsWith(dirMatch) || dirMatch.startsWith(prefix);
		});
	}
	return kept.length > 0 ? new RegExp(`(${kept.join('|')})`) : null;
}

/** The leading literal part of an exclusion pattern, up to its first regex metacharacter. */
function constantPrefix(pattern: string): string {
	const m = /^(([^.+*?[^\]$(){}=!<>|:\\#-]+|\\[.+*?[^\]$(){}=!<>|:#-])*).*/s.exec(pattern);
	return m?.[1] ?? '';
}

function filterByNamespace(
	classes: string[],
	file: string,
	dir: string,
	namespace: string,
	type: 'psr-4' | 'psr-0'
): string[] {
	const prefix = dir === '' ? '' : `${dir}/`;
	let sub = file.slice(prefix.length);
	const dot = sub.lastIndexOf('.');
	if (dot !== -1) sub = sub.slice(0, dot);
	return classes.filter((cls) => {
		if (type === 'psr-0') {
			if (namespace !== '' && !cls.startsWith(namespace)) return false;
			const pos = cls.lastIndexOf('\\');
			const subPath =
				pos === -1
					? cls.replace(/_/g, '/')
					: cls.slice(0, pos + 1).replace(/\\/g, '/') +
						cls.slice(pos + 1).replace(/_/g, '/');
			return subPath === sub;
		}
		const rest = namespace !== '' ? cls.slice(namespace.length) : cls;
		return rest.replace(/\\/g, '/') === sub;
	});
}

function collectPsr(entries: readonly Entry[], type: 'psr-0' | 'psr-4'): Map<string, string[]> {
	const out = new Map<string, string[]>();
	for (const entry of entries) {
		if (entry.installRel === null) continue;
		for (const [key, paths] of Object.entries(entry.rules[type] ?? {})) {
			const ns = key.replace(/^\\+/, '');
			const list = out.get(ns) ?? [];
			for (const p of toArray(paths)) list.push(relativeFor(entry.installRel, p));
			out.set(ns, list);
		}
	}
	return out;
}

function collectPaths(entries: readonly Entry[], type: 'classmap'): string[] {
	const out: string[] = [];
	for (const entry of entries) {
		if (entry.installRel === null) continue;
		for (const p of entry.rules[type] ?? []) out.push(relativeFor(entry.installRel, p));
	}
	return out;
}

function collectFiles(entries: readonly Entry[]): Map<string, string> {
	const out = new Map<string, string>();
	for (const entry of entries) {
		if (entry.installRel === null) continue;
		for (const p of entry.rules.files ?? []) {
			out.set(
				toHex(md5(new TextEncoder().encode(`${entry.name}:${p}`))),
				relativeFor(entry.installRel, p)
			);
		}
	}
	return out;
}

/** The exclude-from-classmap patterns as regex sources, resolved against the project tree. */
function collectExclude(entries: readonly Entry[], tree: SourceTree): string[] {
	const out: string[] = [];
	for (const entry of entries) {
		if (entry.installRel === null) continue;
		for (const raw of entry.rules['exclude-from-classmap'] ?? []) {
			let pattern = pregQuote(raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).replace(
				/\/+/g,
				'/'
			);
			pattern = pattern.split('\\*\\*').join('.+?').split('\\*').join('[^/]+?');
			let updir = '';
			const up = /^((?:\\\.){1,2}\/)+/.exec(pattern);
			if (up) {
				updir = up[1]!.replace(/\\\./g, '.');
				pattern = pattern.slice(up[1]!.length);
			}
			const resolved = normalizeRel(`${entry.installRel}/${updir}`);
			if (tree.kind(resolved) === null) continue;
			out.push(`${pregQuote(absOf(resolved))}/${pattern}($|/)`);
		}
	}
	return out;
}

function mergeRules(a: AutoloadRules, b: AutoloadRules): AutoloadRules {
	const merged: AutoloadRules = { ...a };
	for (const type of ['psr-0', 'psr-4'] as const) {
		if (!b[type]) continue;
		const map: Record<string, string | readonly string[]> = { ...(a[type] ?? {}) };
		for (const [ns, paths] of Object.entries(b[type])) {
			map[ns] = ns in map ? [...toArray(map[ns]!), ...toArray(paths)] : paths;
		}
		merged[type] = map;
	}
	for (const type of ['classmap', 'files', 'exclude-from-classmap'] as const) {
		if (b[type]) merged[type] = [...(a[type] ?? []), ...b[type]];
	}
	return merged;
}

/** Drops packages that the root cannot reach through requires, as Composer's legacy dev filter does. */
function filterByRequirements(entries: readonly Entry[], root: Entry): Entry[] {
	const packages = new Map(entries.map((e) => [e.name, e] as const));
	const replacedBy = new Map<string, string>();
	for (const e of entries) for (const r of e.replaces) replacedBy.set(r, e.name);
	const include = new Set<string>();
	const add = (requires: readonly string[]): void => {
		for (const raw of requires) {
			const target = replacedBy.get(raw) ?? raw;
			if (include.has(target)) continue;
			include.add(target);
			const pkg = packages.get(target);
			if (pkg) add(pkg.requires);
		}
	};
	add(root.requires);
	return entries.filter((e) =>
		[e.name, ...e.replaces, ...e.provides].some((n) => include.has(n))
	);
}

/** Orders packages by how much the rest depends on them, then by name, as PackageSorter does. */
function sortByWeight(entries: readonly Entry[]): Entry[] {
	const usage = new Map<string, string[]>();
	for (const e of entries) {
		for (const target of e.requires) usage.set(target, [...(usage.get(target) ?? []), e.name]);
	}
	const computing = new Set<string>();
	const computed = new Map<string, number>();
	const importance = (name: string): number => {
		const known = computed.get(name);
		if (known !== undefined) return known;
		if (computing.has(name)) return 0;
		computing.add(name);
		let weight = 0;
		for (const user of usage.get(name) ?? []) weight -= 1 - importance(user);
		computing.delete(name);
		computed.set(name, weight);
		return weight;
	};
	return entries
		.map((entry, index) => ({ entry, index, weight: importance(entry.name) }))
		.sort((a, b) => a.weight - b.weight || naturalCaseCompare(a.entry.name, b.entry.name))
		.map((x) => x.entry);
}

/**
 * Compares names the way PHP's strnatcasecmp orders package names: digit runs by value, everything
 * else case-insensitively. Leading zeros and whitespace follow a simpler rule than PHP's.
 */
export function naturalCaseCompare(a: string, b: string): number {
	const x = a.toLowerCase().match(/\d+|\D+/g) ?? [];
	const y = b.toLowerCase().match(/\d+|\D+/g) ?? [];
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		const p = x[i]!;
		const q = y[i]!;
		const bothNumeric = /^\d/.test(p) && /^\d/.test(q);
		if (bothNumeric) {
			const pn = p.replace(/^0+(?=\d)/, '');
			const qn = q.replace(/^0+(?=\d)/, '');
			if (pn.length !== qn.length) return pn.length - qn.length;
			if (pn !== qn) return pn < qn ? -1 : 1;
		} else if (p !== q) {
			return compareBytes(p, q);
		}
	}
	return x.length - y.length;
}

function filesLines(files: Map<string, string>): string {
	return [...files]
		.map(([id, rel]) => `    ${exportString(id)} => ${pathCode(rel, NS_FILES)},\n`)
		.join('');
}

function psr0Lines(map: Map<string, string[]>): string {
	return [...map]
		.map(
			([ns, paths]) =>
				`    ${exportString(ns)} => array(${paths.map((p) => pathCode(p, NS_FILES)).join(', ')}),\n`
		)
		.join('');
}

function psr4Lines(map: Map<string, string[]>): string {
	return psr0Lines(map);
}

function classMapLines(map: Map<string, string>): string {
	return [...map]
		.map(([cls, rel]) => `    ${exportString(cls)} => ${pathCode(rel, NS_FILES)},\n`)
		.join('');
}

/** The entries of include_paths.php, or null when no package declares include paths. */
function includePathLines(entries: readonly Entry[], root: Entry): string | null {
	const paths: string[] = [];
	for (const entry of [root, ...entries]) {
		if (entry.installRel === null) continue;
		for (const raw of entry.includePaths) {
			const trimmed = raw.replace(/^\/+|\/+$/g, '');
			paths.push(entry.installRel === '' ? trimmed : `${entry.installRel}/${trimmed}`);
		}
	}
	if (paths.length === 0) return null;
	return paths.map((p) => `    ${pathCode(p, NS_FILES)},\n`).join('');
}

/** A generated namespace, classmap or files file: the shared header, the entries, and the closing. */
function fileFor(name: string, body: string): string {
	return `<?php\n\n// ${name} @generated by Composer\n\n$vendorDir = dirname(__DIR__);\n$baseDir = dirname($vendorDir);\n\nreturn array(\n${body});\n`;
}

function staticFile(
	suffix: string,
	maps: {
		psr0: Map<string, string[]>;
		psr4: Map<string, string[]>;
		classMap: Map<string, string>;
		files: Map<string, string>;
	}
): string {
	const sections: [string, PhpNode][] = [];
	if (maps.files.size > 0) {
		sections.push([
			'files',
			{
				entries: [...maps.files].map(([id, rel]) => [
					id,
					{ code: pathCode(rel, STATIC_VARS) }
				])
			}
		]);
	}
	const psr4Lengths = new Map<string, [string, number][]>();
	const psr4Dirs: [string, PhpNode][] = [];
	const psr0Prefixes = new Map<string, [string, PhpNode][]>();
	for (const [ns, paths] of maps.psr4) {
		if (ns === '') {
			sections.push(['fallbackDirsPsr4', listNode(paths)]);
			continue;
		}
		const first = ns[0]!;
		psr4Lengths.set(first, [...(psr4Lengths.get(first) ?? []), [ns, byteLength(ns)]]);
		psr4Dirs.push([ns, listNode(paths)]);
	}
	for (const [ns, paths] of maps.psr0) {
		if (ns === '') {
			sections.push(['fallbackDirsPsr0', listNode(paths)]);
			continue;
		}
		const first = ns[0]!;
		psr0Prefixes.set(first, [...(psr0Prefixes.get(first) ?? []), [ns, listNode(paths)]]);
	}
	const lengths: PhpNode = {
		entries: [...psr4Lengths].map(([first, list]) => [first, { entries: list }])
	};
	const prefixesPsr0: PhpNode = {
		entries: [...psr0Prefixes].map(([first, list]) => [first, { entries: list }])
	};
	const ordered: [string, PhpNode][] = [];
	if (psr4Lengths.size > 0) ordered.push(['prefixLengthsPsr4', lengths]);
	if (psr4Dirs.length > 0) ordered.push(['prefixDirsPsr4', { entries: psr4Dirs }]);
	const fallbackPsr4 = sections.find(([name]) => name === 'fallbackDirsPsr4');
	if (fallbackPsr4) ordered.push(fallbackPsr4);
	if (psr0Prefixes.size > 0) ordered.push(['prefixesPsr0', prefixesPsr0]);
	const fallbackPsr0 = sections.find(([name]) => name === 'fallbackDirsPsr0');
	if (fallbackPsr0) ordered.push(fallbackPsr0);
	if (maps.classMap.size > 0) {
		ordered.push([
			'classMap',
			{
				entries: [...maps.classMap].map(([cls, rel]) => [
					cls,
					{ code: pathCode(rel, STATIC_VARS) }
				])
			}
		]);
	}
	const files = sections.filter(([name]) => name === 'files');
	const cls = `ComposerStaticInit${suffix}`;
	let text = `<?php\n\n// autoload_static.php @generated by Composer\n\nnamespace Composer\\Autoload;\n\nclass ${cls}\n{\n`;
	for (const [name, node] of [...files, ...ordered.filter(([n]) => n !== 'files')]) {
		text += staticSection(name, node);
	}
	const initializer = ordered
		.map(([name]) => `            $loader->${name} = ${cls}::$${name};\n`)
		.join('');
	text += `    public static function getInitializer(ClassLoader $loader)\n    {\n        return \\Closure::bind(function () use ($loader) {\n${initializer}\n        }, null, ClassLoader::class);\n    }\n}\n`;
	return text;
}

function listNode(paths: readonly string[]): PhpNode {
	return { entries: paths.map((p, i) => [i, { code: pathCode(p, STATIC_VARS) }]) };
}

/** One `public static $name = ...;` block as var_export prints it, re-indented for a class body. */
function staticSection(name: string, node: PhpNode): string {
	let value = varExport(node, 1);
	value = value
		.replace(/^ */gm, (m) => `    ${m}${m}`)
		.replace(/^\s+/, '')
		.replace(/ +$/gm, '');
	return `    public static $${name} = ${value};\n\n`;
}

/** PHP's var_export layout for arrays, as the generator's nested levels print it. */
function varExport(node: PhpNode, level: number): string {
	if (typeof node === 'number') return String(node);
	if ('code' in node) return node.code;
	const pad = (n: number) => ' '.repeat(n);
	let out = level > 1 ? `\n${pad(level - 1)}array (\n` : 'array (\n';
	for (const [key, value] of node.entries) {
		const k = typeof key === 'number' ? String(key) : exportString(key);
		out += `${pad(level + 1)}${k} => ${varExport(value, level + 2)},\n`;
	}
	out += `${level > 1 ? pad(level - 1) : ''})`;
	return out;
}

function autoloadFile(suffix: string): string {
	return `<?php

// autoload.php @generated by Composer

if (PHP_VERSION_ID < 50600) {
    if (!headers_sent()) {
        header('HTTP/1.1 500 Internal Server Error');
    }
    $err = 'Composer 2.3.0 dropped support for autoloading on PHP <5.6 and you are running '.PHP_VERSION.', please upgrade PHP or use Composer 2.2 LTS via "composer self-update --2.2". Aborting.'.PHP_EOL;
    if (!ini_get('display_errors')) {
        if (PHP_SAPI === 'cli' || PHP_SAPI === 'phpdbg') {
            fwrite(STDERR, $err);
        } elseif (!headers_sent()) {
            echo $err;
        }
    }
    throw new RuntimeException($err);
}

require_once __DIR__ . '/composer/autoload_real.php';

return ComposerAutoloaderInit${suffix}::getLoader();
`;
}

function autoloadReal(
	suffix: string,
	useIncludePath: boolean,
	useIncludeFiles: boolean,
	usePlatformCheck: boolean
): string {
	const cls = `ComposerAutoloaderInit${suffix}`;
	const statics = `\\Composer\\Autoload\\ComposerStaticInit${suffix}`;
	let text = `<?php

// autoload_real.php @generated by Composer

class ${cls}
{
    private static $loader;

    public static function loadClassLoader($class)
    {
        if ('Composer\\Autoload\\ClassLoader' === $class) {
            require __DIR__ . '/ClassLoader.php';
        }
    }

    /**
     * @return \\Composer\\Autoload\\ClassLoader
     */
    public static function getLoader()
    {
        if (null !== self::$loader) {
            return self::$loader;
        }

`;
	if (usePlatformCheck) text += "        require __DIR__ . '/platform_check.php';\n\n";
	text += `        spl_autoload_register(array('${cls}', 'loadClassLoader'), true, true);
        self::$loader = $loader = new \\Composer\\Autoload\\ClassLoader(\\dirname(__DIR__));
        spl_autoload_unregister(array('${cls}', 'loadClassLoader'));

`;
	if (useIncludePath) {
		text += `        $includePaths = require __DIR__ . '/include_paths.php';
        $includePaths[] = get_include_path();
        set_include_path(implode(PATH_SEPARATOR, $includePaths));

`;
	}
	text += `        require __DIR__ . '/autoload_static.php';
        call_user_func(${statics}::getInitializer($loader));

        $loader->register(true);

`;
	if (useIncludeFiles) {
		text += `        $filesToLoad = ${statics}::$files;
        $requireFile = \\Closure::bind(static function ($fileIdentifier, $file) {
            if (empty($GLOBALS['__composer_autoload_files'][$fileIdentifier])) {
                $GLOBALS['__composer_autoload_files'][$fileIdentifier] = true;

                require $file;
            }
        }, null, null);
        foreach ($filesToLoad as $fileIdentifier => $file) {
            $requireFile($fileIdentifier, $file);
        }

`;
	}
	text += `        return $loader;
    }
}
`;
	return text;
}

const NS_FILES = { vendor: '$vendorDir', base: '$baseDir' };
const STATIC_VARS = { vendor: "__DIR__ . '/..'", base: "__DIR__ . '/../..'" };

/** The PHP expression for a project-relative path, in the vendor or base-directory form. */
function pathCode(rel: string, vars: { vendor: string; base: string }): string {
	const path = normalizeRel(rel);
	if (path === VENDOR || path.startsWith(`${VENDOR}/`)) {
		return `${vars.vendor} . ${exportString(path.slice(VENDOR.length))}`;
	}
	return `${vars.base} . ${exportString(`/${path}`)}`;
}

/** A PHP single-quoted string literal, as var_export prints it. */
function exportString(s: string): string {
	return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** The PCRE source preg_quote produces without a delimiter. */
function pregQuote(s: string): string {
	return s.replace(/[.\\+*?[^\]$(){}=!<>|:\-#]/g, '\\$&');
}

function relativeFor(installRel: string, path: string): string {
	return installRel === '' ? (path === '' ? '.' : path) : `${installRel}/${path}`;
}

/** Collapses '.' and '..' segments and repeated slashes. Keeps leading '..' segments. */
export function normalizeRel(path: string): string {
	const parts: string[] = [];
	for (const seg of path.replace(/\\/g, '/').split('/')) {
		if (seg === '' || seg === '.') continue;
		if (seg === '..' && parts.length > 0 && parts[parts.length - 1] !== '..') {
			parts.pop();
			continue;
		}
		parts.push(seg);
	}
	return parts.join('/');
}

function absOf(rel: string): string {
	return rel === '' ? '' : `/${rel}`;
}

function toArray(value: string | readonly string[]): string[] {
	return typeof value === 'string' ? [value] : [...value];
}

/** Sorts a map's entries by key, in UTF-8 byte order, as ksort does for class and namespace names. */
function sortEntries<V>(map: Map<string, V>): Map<string, V> {
	return new Map(sortKeys([...map.keys()]).map((k) => [k, map.get(k)!] as const));
}

function krsort<V>(map: Map<string, V>): Map<string, V> {
	return new Map(
		sortKeys([...map.keys()])
			.reverse()
			.map((k) => [k, map.get(k)!] as const)
	);
}

function sortKeys(keys: string[]): string[] {
	return keys.sort(compareBytes);
}

/** Orders strings by their UTF-8 bytes. */
export function compareBytes(a: string, b: string): number {
	const x = new TextEncoder().encode(a);
	const y = new TextEncoder().encode(b);
	const n = Math.min(x.length, y.length);
	for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
	return x.length - y.length;
}

function byteLength(s: string): number {
	return new TextEncoder().encode(s).length;
}
