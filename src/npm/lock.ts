import { BuildsmithError } from '../core/errors';

/** How a locked package reaches the tree: a tarball to fetch, a workspace link, or neither. */
export type NpmPackageKind = 'tarball' | 'link' | 'unsupported';

/** One package a lock places in `node_modules`. */
export interface NpmLockedPackage {
	/** Directory the package installs into, such as `node_modules/a/node_modules/b`. */
	location: string;
	/** Name the package is installed under, the last `node_modules` segment of `location`. */
	name: string;
	/** Name on the registry. It differs from `name` for an alias. */
	packageName: string;
	version: string;
	kind: NpmPackageKind;
	/** The tarball URL for a tarball, or the link target relative to the lock root for a link. */
	resolved?: string;
	/** Registry base URL a Bun lock names for this package. Absent means the default registry. */
	registry?: string;
	/** Subresource Integrity string, such as `sha512-...`. */
	integrity?: string;
	/** Why an `unsupported` package is not installed. */
	reason?: string;
	/** True when the parent package's tarball already carries the files. */
	bundled: boolean;
	dev: boolean;
	optional: boolean;
	peer: boolean;
	devOptional: boolean;
	os: string[];
	cpu: string[];
	libc: string[];
	/** Executable name to file path inside the package. */
	bin: Record<string, string>;
	hasInstallScript: boolean;
	dependencies: Record<string, string>;
	optionalDependencies: Record<string, string>;
	peerDependencies: Record<string, string>;
	/** Names in `peerDependencies` the package marks optional. */
	optionalPeers: string[];
}

/** The root project's own dependency ranges as the lock records them. */
export interface NpmRootManifest {
	name?: string;
	version?: string;
	dependencies: Record<string, string>;
	devDependencies: Record<string, string>;
	optionalDependencies: Record<string, string>;
	peerDependencies: Record<string, string>;
}

/** A lock read into one shape, whichever file it came from. */
export interface ParsedNpmLock {
	format: 'package-lock' | 'bun.lock';
	lockfileVersion: number;
	root: NpmRootManifest;
	/** Every package the lock places, workspace links included, in location order. */
	packages: NpmLockedPackage[];
	/** Workspace members: `path` is their directory, relative to the lock root. */
	workspaces: NpmWorkspace[];
}

/** A workspace member and the dependency ranges its own manifest declares. */
export interface NpmWorkspace {
	path: string;
	name: string;
	dependencies: Record<string, string>;
	devDependencies: Record<string, string>;
	optionalDependencies: Record<string, string>;
	peerDependencies: Record<string, string>;
}

export type StringMap = Record<string, string>;

const NAME_SEGMENT = /^[A-Za-z0-9_~][A-Za-z0-9._~!'()*-]*$/;
const SCOPE_SEGMENT = /^@[A-Za-z0-9_~][A-Za-z0-9._~!'()*-]*$/;

/**
 * Splits a location into the directory before its first `node_modules` and the package names
 * nested through `node_modules` segments. A name is `scope/name` for a scoped package. Throws
 * `LockMismatch` for a segment that is not a valid package name or a path that is not relative.
 */
export function splitLocation(location: string): { prefix: string; names: string[] } {
	const bad = (why: string) =>
		new BuildsmithError('LockMismatch', `lock location ${JSON.stringify(location)} ${why}`, {
			stage: 'inspect',
			remedy: 'regenerate the lock'
		});
	const parts = location.split('/');
	const prefix: string[] = [];
	const names: string[] = [];
	let i = 0;
	while (i < parts.length && parts[i] !== 'node_modules') prefix.push(parts[i++]!);
	while (i < parts.length) {
		if (parts[i] !== 'node_modules') throw bad('has a path segment between package names');
		const first = parts[i + 1];
		if (first === undefined) throw bad('ends in node_modules');
		if (first.startsWith('@')) {
			const second = parts[i + 2];
			if (!SCOPE_SEGMENT.test(first) || second === undefined || !NAME_SEGMENT.test(second)) {
				throw bad('has an invalid scoped package name');
			}
			names.push(`${first}/${second}`);
			i += 3;
		} else {
			if (!NAME_SEGMENT.test(first) || first === 'node_modules') {
				throw bad('has an invalid package name');
			}
			names.push(first);
			i += 2;
		}
	}
	if (
		prefix.some((part) => part === '' || part === '.' || part === '..' || part.includes('\\'))
	) {
		throw bad('is not a plain relative path');
	}
	return { prefix: prefix.join('/'), names };
}

/** Builds the location of `name` nested through `parents`, under an optional directory prefix. */
export function locationOf(names: readonly string[], prefix = ''): string {
	const body = names.map((name) => `node_modules/${name}`).join('/');
	return prefix === '' ? body : `${prefix}/${body}`;
}

/** The directory whose `node_modules` holds a location: its parent package, or the root as ''. */
export function parentBase(location: string): string {
	const at = location.lastIndexOf('/node_modules/');
	return at === -1 ? '' : location.slice(0, at);
}

/**
 * Finds the location Node would resolve `name` to for code at `from`: the nearest `node_modules`
 * on the way up that holds it. Returns undefined when no ancestor does.
 */
export function resolveFrom(
	has: (location: string) => boolean,
	from: string,
	name: string
): string | undefined {
	let base = from;
	for (;;) {
		const candidate = base === '' ? `node_modules/${name}` : `${base}/node_modules/${name}`;
		if (has(candidate)) return candidate;
		if (base === '') return undefined;
		base = parentBase(base);
	}
}

/** A string-to-string record from a JSON value, dropping entries that are not strings. */
export function stringMap(value: unknown): StringMap {
	const out: StringMap = {};
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return out;
	for (const [key, item] of Object.entries(value)) if (typeof item === 'string') out[key] = item;
	return out;
}

/** A string list from a string or an array of strings. */
export function stringList(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === 'string')
		: [];
}

/**
 * The bin map of a package: an object as given, or a string naming one executable called by the
 * package name without its scope.
 */
export function binMap(value: unknown, packageName: string): StringMap {
	if (typeof value === 'string') return { [packageName.split('/').pop() ?? packageName]: value };
	return stringMap(value);
}

/**
 * Whether a platform value passes an `os`, `cpu` or `libc` list. A name with a leading `!` rules
 * that value out; any plain names are the only values allowed. An empty list allows everything,
 * and Bun's `none` is a plain name no target equals, so it allows nothing. An unknown value
 * (`undefined`) passes.
 */
export function platformMatches(list: readonly string[], value: string | undefined): boolean {
	if (list.length === 0 || value === undefined) return true;
	const plain = list.filter((item) => !item.startsWith('!'));
	if (list.includes(`!${value}`)) return false;
	return plain.length === 0 || plain.includes(value);
}

/** The tarball URL a registry serves for a package version, such as `.../@s/n/-/n-1.0.0.tgz`. */
export function tarballUrl(registry: string, packageName: string, version: string): string {
	const base = registry.replace(/\/+$/, '');
	const bare = packageName.split('/').pop() ?? packageName;
	return `${base}/${packageName}/-/${bare}-${version}.tgz`;
}

/** The edges a package contributes, as a dependency name and the kind of edge. */
function edgesOf(pkg: NpmLockedPackage): [string, 'prod' | 'optional'][] {
	const out: [string, 'prod' | 'optional'][] = [];
	for (const name of Object.keys(pkg.dependencies)) out.push([name, 'prod']);
	for (const name of Object.keys(pkg.optionalDependencies)) out.push([name, 'optional']);
	for (const name of Object.keys(pkg.peerDependencies)) {
		out.push([name, pkg.optionalPeers.includes(name) ? 'optional' : 'prod']);
	}
	return out;
}

/** A way into the tree: the directory the edge starts from, the name, and the kind. */
export interface RootEdge {
	from: string;
	name: string;
	kind: 'prod' | 'dev' | 'optional';
}

/**
 * Sets `dev`, `optional` and `devOptional` on every package from how the roots reach it, the way
 * npm defines them: `dev` when every path passes a dev edge, `optional` when every path passes an
 * optional edge, `devOptional` when every path passes one of the two but no single kind covers
 * all of them. A package no root reaches keeps all three false, so it installs. Used for locks
 * that do not record the flags, such as `bun.lock`.
 */
export function markFlags(packages: NpmLockedPackage[], roots: readonly RootEdge[]): void {
	const byLocation = new Map(packages.map((pkg) => [pkg.location, pkg] as const));
	const has = (location: string) => byLocation.has(location);
	// one bit per reaching state, indexed by (dev ? 1 : 0) | (optional ? 2 : 0)
	const seen = new Map<string, number>();
	const queue: { location: string; dev: boolean; optional: boolean }[] = [];
	const visit = (from: string, name: string, dev: boolean, optional: boolean) => {
		const location = resolveFrom(has, from, name);
		if (location === undefined) return;
		const bit = 1 << ((dev ? 1 : 0) | (optional ? 2 : 0));
		const before = seen.get(location) ?? 0;
		if ((before & bit) !== 0) return;
		seen.set(location, before | bit);
		queue.push({ location, dev, optional });
	};
	for (const root of roots) {
		visit(root.from, root.name, root.kind === 'dev', root.kind === 'optional');
	}
	while (queue.length > 0) {
		const { location, dev, optional } = queue.pop()!;
		for (const [name, kind] of edgesOf(byLocation.get(location)!)) {
			visit(location, name, dev, optional || kind === 'optional');
		}
	}
	for (const pkg of packages) {
		const mask = seen.get(pkg.location);
		if (mask === undefined) continue;
		const clean = (mask & 1) !== 0;
		pkg.dev = (mask & 0b0101) === 0;
		pkg.optional = (mask & 0b0011) === 0;
		pkg.devOptional = !clean && !pkg.dev && !pkg.optional;
	}
}

/** A package with every optional field set to its empty value, then the given fields on top. */
export function lockedPackage(
	fields: Pick<NpmLockedPackage, 'location' | 'name' | 'version' | 'kind'> &
		Partial<NpmLockedPackage>
): NpmLockedPackage {
	return {
		packageName: fields.name,
		bundled: false,
		dev: false,
		optional: false,
		peer: false,
		devOptional: false,
		os: [],
		cpu: [],
		libc: [],
		bin: {},
		hasInstallScript: false,
		dependencies: {},
		optionalDependencies: {},
		peerDependencies: {},
		optionalPeers: [],
		...fields
	};
}

/** The strongest Subresource Integrity entry of a string, as an algorithm and base64 digest. */
export function parseIntegrity(
	integrity: string
): { algorithm: 'sha512' | 'sha384' | 'sha256' | 'sha1'; base64: string } | undefined {
	const order = ['sha512', 'sha384', 'sha256', 'sha1'] as const;
	const entries = integrity
		.trim()
		.split(/\s+/)
		.map((entry) => /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/]+={0,2})(?:\?.*)?$/.exec(entry))
		.filter((match): match is RegExpExecArray => match !== null);
	for (const algorithm of order) {
		const found = entries.find((match) => match[1] === algorithm);
		if (found) return { algorithm, base64: found[2]! };
	}
	return undefined;
}
