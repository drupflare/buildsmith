import { maxSatisfying, satisfies, validRange } from 'semver';
import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import type { Provenance } from '../core/types';
import {
	lockedPackage,
	markFlags,
	resolveFrom,
	stringMap,
	type NpmLockedPackage,
	type ParsedNpmLock,
	type RootEdge,
	type StringMap
} from './lock';
import type { NpmPackument, NpmRegistry, NpmVersion } from './metadata';

/** Options for {@link resolveNpm}. */
export interface NpmResolveOptions {
	/** The parsed package.json of the project. */
	manifest: Record<string, unknown>;
	registry: NpmRegistry;
	/** Includes `devDependencies`. Default true, so the lock carries them with a `dev` flag. */
	dev?: boolean;
	/** Counts each placed package as a decision. */
	meter?: BudgetMeter;
	signal?: AbortSignal;
}

/** Something the resolver repaired or skipped without stopping. */
export interface NpmResolveWarning {
	kind: 'missing-peer' | 'peer-conflict' | 'unsatisfiable' | 'unsupported-spec' | 'override';
	/** The requesting package, or the project name for a root dependency. */
	from: string;
	dependency: string;
	message: string;
}

/** A package the resolver chose. */
export interface ResolvedNpmPackage {
	name: string;
	version: string;
	location: string;
	/** `publisher-digest` when the registry gave an integrity value, else `trust-on-first-use`. */
	provenance: Provenance;
	integrity?: string;
}

/** A required dependency no version fit, which the resolver skipped. */
export interface NpmResolveMissing {
	name: string;
	range: string;
	/** The requesting package, or the project name for a root dependency. */
	requiredBy: string;
}

/** What {@link resolveNpm} returns. */
export interface NpmResolveResult {
	lock: ParsedNpmLock;
	/** Required dependencies that were skipped, each also recorded in `warnings`. */
	missing: NpmResolveMissing[];
	selected: ResolvedNpmPackage[];
	warnings: NpmResolveWarning[];
}

interface Node {
	location: string;
	name: string;
	packageName: string;
	version: NpmVersion;
	optionalPath: boolean;
}

interface Edge {
	from: Node | undefined;
	name: string;
	spec: string;
	kind: 'prod' | 'dev' | 'optional' | 'peer';
	peerOptional: boolean;
	optionalPath: boolean;
}

interface Rule {
	parent?: string;
	name: string;
	range?: string;
	spec: string;
}

const UNSUPPORTED_SPEC = /^[a-z][a-z0-9+.-]*:|\//i;

/**
 * Resolves a package.json into a tree and a package-lock.json shape. Each edge takes the nearest
 * package up the `node_modules` chain that satisfies its range; otherwise it picks the registry's
 * best version (the `latest` tag when it fits, else the highest, avoiding deprecated ones) and
 * places it at the top level, or under the requesting package when the top level already holds a
 * version that does not fit. Edges are placed in breadth-first order, so a package's own edges
 * are all placed before the edges of anything nested under it, and a nested copy never shadows a
 * package an earlier edge resolved to. Peer dependencies are checked and never installed.
 * `overrides` (npm) and `resolutions` (Bun and Yarn) apply to a dependency by name, by
 * `name@range`, or one level under a parent. A range can be a dist-tag or an `npm:` alias.
 *
 * A dependency with no version that fits, required or optional, is skipped with an `unsatisfiable`
 * warning; the required ones are also listed in `missing`. A peer problem, a git, file or URL spec
 * and an override that cannot apply are warnings too. Throws `Unsatisfiable` only for a root
 * package.json that is not an object.
 */
export async function resolveNpm(options: NpmResolveOptions): Promise<NpmResolveResult> {
	const { manifest, registry, meter, signal } = options;
	if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
		throw new BuildsmithError('Unsatisfiable', 'the root package.json is not a JSON object', {
			stage: 'inspect',
			remedy: 'pass the parsed package.json'
		});
	}
	const warnings: NpmResolveWarning[] = [];
	const rootName = typeof manifest.name === 'string' ? manifest.name : '(root)';
	const rootDeps = {
		dependencies: stringMap(manifest.dependencies),
		devDependencies: options.dev === false ? {} : stringMap(manifest.devDependencies),
		optionalDependencies: stringMap(manifest.optionalDependencies),
		peerDependencies: stringMap(manifest.peerDependencies)
	};
	const rules = rulesOf(manifest, warnings, rootName);
	const nodes = new Map<string, Node>();
	const has = (location: string) => nodes.has(location);
	const allEdges: Edge[] = [];
	const queue: Edge[] = [];

	const addEdges = (from: Node | undefined, deps: typeof rootDeps | NpmVersion) => {
		const optionalNames = new Set(Object.keys(deps.optionalDependencies));
		const push = (name: string, spec: string, kind: Edge['kind'], peerOptional = false) => {
			const edge: Edge = {
				from,
				name,
				spec,
				kind,
				peerOptional,
				optionalPath: kind === 'optional' || (from?.optionalPath ?? false)
			};
			allEdges.push(edge);
			if (kind !== 'peer') queue.push(edge);
		};
		const dev = 'devDependencies' in deps ? deps.devDependencies : {};
		for (const [name, spec] of Object.entries(deps.dependencies)) {
			if (!optionalNames.has(name)) push(name, spec, 'prod');
		}
		for (const [name, spec] of Object.entries(dev)) {
			if (!(name in deps.dependencies) && !optionalNames.has(name)) push(name, spec, 'dev');
		}
		for (const [name, spec] of Object.entries(deps.optionalDependencies)) {
			push(name, spec, 'optional');
		}
		const optionalPeers = 'optionalPeers' in deps ? deps.optionalPeers : [];
		for (const [name, spec] of Object.entries(deps.peerDependencies)) {
			push(name, spec, 'peer', optionalPeers.includes(name));
		}
	};
	addEdges(undefined, rootDeps);

	const missing: NpmResolveMissing[] = [];
	const fail = (
		edge: Edge,
		reason: string,
		kind: NpmResolveWarning['kind'] = 'unsatisfiable'
	) => {
		const from = edge.from?.name ?? rootName;
		if (kind !== 'unsatisfiable') {
			warnings.push({ kind, from, dependency: edge.name, message: reason });
			return;
		}
		warnings.push({
			kind,
			from,
			dependency: edge.name,
			message: `unsatisfiable: ${edge.name}@${edge.spec} required by ${from}: ${reason}; skipped`
		});
		if (!edge.optionalPath)
			missing.push({ name: edge.name, range: edge.spec, requiredBy: from });
	};

	const place = async (edge: Edge): Promise<void> => {
		signal?.throwIfAborted();
		let spec = edge.spec;
		const override = rules.find(
			(rule) =>
				rule.name === edge.name &&
				(rule.parent === undefined || rule.parent === edge.from?.name) &&
				(rule.range === undefined || rule.range === edge.spec)
		);
		if (override) spec = override.spec;
		const parsed = parseSpec(edge.name, spec);
		if ('unsupported' in parsed) {
			fail(edge, `${parsed.unsupported} specs are not resolved`, 'unsupported-spec');
			return;
		}
		const { packageName, range } = parsed;
		const base = edge.from?.location ?? '';
		const found = resolveFrom(has, base, edge.name);
		const existing = found === undefined ? undefined : nodes.get(found);
		const packument = await registry.packument(packageName, signal);
		if (
			existing &&
			existing.packageName === packageName &&
			fits(existing.version, range, packument)
		) {
			return;
		}
		if (!packument) {
			fail(edge, 'not on the registry');
			return;
		}
		const version = pick(packument, range);
		if (!version) {
			fail(edge, 'no version fits');
			return;
		}
		const nested =
			existing !== undefined && base !== '' ? `${base}/node_modules/${edge.name}` : undefined;
		const location = nested ?? `node_modules/${edge.name}`;
		if (nodes.has(location)) {
			fail(edge, `${location} already holds ${nodes.get(location)!.version.version}`);
			return;
		}
		meter?.spend('decisions');
		const node: Node = {
			location,
			name: edge.name,
			packageName,
			version,
			optionalPath: edge.optionalPath
		};
		nodes.set(location, node);
		addEdges(node, version);
	};

	while (queue.length > 0) await place(queue.shift()!);

	for (const edge of allEdges) {
		if (edge.kind !== 'peer') continue;
		const found = resolveFrom(has, edge.from?.location ?? '', edge.name);
		const from = edge.from?.name ?? rootName;
		if (found === undefined) {
			if (!edge.peerOptional) {
				warnings.push({
					kind: 'missing-peer',
					from,
					dependency: edge.name,
					message: `${from} needs ${edge.name}@${edge.spec} as a peer and the tree has none`
				});
			}
			continue;
		}
		const have = nodes.get(found)!;
		const range = validRange(edge.spec);
		if (range !== null && !satisfies(have.version.version, edge.spec)) {
			warnings.push({
				kind: 'peer-conflict',
				from,
				dependency: edge.name,
				message: `${from} needs ${edge.name}@${edge.spec} as a peer but ${have.version.version} is installed`
			});
		}
	}

	const packages: NpmLockedPackage[] = [...nodes.values()]
		.sort((a, b) => (a.location < b.location ? -1 : 1))
		.map((node) =>
			lockedPackage({
				location: node.location,
				name: node.name,
				packageName: node.packageName,
				version: node.version.version,
				kind: 'tarball',
				resolved: node.version.tarball,
				...(node.version.integrity ? { integrity: node.version.integrity } : {}),
				os: node.version.os,
				cpu: node.version.cpu,
				libc: node.version.libc,
				bin: node.version.bin,
				hasInstallScript: node.version.hasInstallScript,
				dependencies: node.version.dependencies,
				optionalDependencies: node.version.optionalDependencies,
				peerDependencies: node.version.peerDependencies,
				optionalPeers: node.version.optionalPeers
			})
		);
	const roots: RootEdge[] = [
		...Object.keys(rootDeps.dependencies).map((name) => ({
			from: '',
			name,
			kind: 'prod' as const
		})),
		...Object.keys(rootDeps.devDependencies).map((name) => ({
			from: '',
			name,
			kind: 'dev' as const
		})),
		...Object.keys(rootDeps.optionalDependencies).map((name) => ({
			from: '',
			name,
			kind: 'optional' as const
		}))
	];
	markFlags(packages, roots);

	return {
		lock: {
			format: 'package-lock',
			lockfileVersion: 3,
			root: {
				...(typeof manifest.name === 'string' ? { name: manifest.name } : {}),
				...(typeof manifest.version === 'string' ? { version: manifest.version } : {}),
				...rootDeps
			},
			packages,
			workspaces: []
		},
		selected: packages.map((pkg) => ({
			name: pkg.name,
			version: pkg.version,
			location: pkg.location,
			provenance: pkg.integrity === undefined ? 'trust-on-first-use' : 'publisher-digest',
			...(pkg.integrity === undefined ? {} : { integrity: pkg.integrity })
		})),
		missing,
		warnings
	};
}

/**
 * Writes the package-lock.json (lockfileVersion 3) text of a lock: two-space JSON, packages sorted
 * by location, with `link: true` entries and the workspace source entry for each workspace link. Reading the text back with
 * `parsePackageLock` gives the same packages.
 */
export function writePackageLock(lock: ParsedNpmLock): string {
	const packages: Record<string, unknown> = {
		'': {
			...(lock.root.name ? { name: lock.root.name } : {}),
			...(lock.root.version ? { version: lock.root.version } : {}),
			...nonEmpty('dependencies', lock.root.dependencies),
			...nonEmpty('devDependencies', lock.root.devDependencies),
			...nonEmpty('optionalDependencies', lock.root.optionalDependencies),
			...nonEmpty('peerDependencies', lock.root.peerDependencies)
		}
	};
	for (const pkg of [...lock.packages].sort((a, b) => (a.location < b.location ? -1 : 1))) {
		if (pkg.kind === 'unsupported') continue;
		if (pkg.kind === 'link') {
			packages[pkg.location] = { resolved: pkg.resolved, link: true };
			packages[pkg.resolved ?? pkg.location] = {
				name: pkg.packageName,
				version: pkg.version,
				...nonEmpty('bin', pkg.bin)
			};
			continue;
		}
		const meta: Record<string, { optional: true }> = {};
		for (const name of pkg.optionalPeers) meta[name] = { optional: true };
		packages[pkg.location] = {
			version: pkg.version,
			...(pkg.packageName !== pkg.name ? { name: pkg.packageName } : {}),
			...(pkg.resolved ? { resolved: pkg.resolved } : {}),
			...(pkg.integrity ? { integrity: pkg.integrity } : {}),
			...(pkg.dev ? { dev: true } : {}),
			...(pkg.optional ? { optional: true } : {}),
			...(pkg.devOptional ? { devOptional: true } : {}),
			...(pkg.peer ? { peer: true } : {}),
			...(pkg.bundled ? { inBundle: true } : {}),
			...(pkg.hasInstallScript ? { hasInstallScript: true } : {}),
			...nonEmpty('dependencies', pkg.dependencies),
			...nonEmpty('optionalDependencies', pkg.optionalDependencies),
			...nonEmpty('peerDependencies', pkg.peerDependencies),
			...(pkg.optionalPeers.length > 0 ? { peerDependenciesMeta: meta } : {}),
			...nonEmpty('bin', pkg.bin),
			...(pkg.os.length > 0 ? { os: pkg.os } : {}),
			...(pkg.cpu.length > 0 ? { cpu: pkg.cpu } : {}),
			...(pkg.libc.length > 0 ? { libc: pkg.libc } : {})
		};
	}
	const doc = {
		...(lock.root.name ? { name: lock.root.name } : {}),
		...(lock.root.version ? { version: lock.root.version } : {}),
		lockfileVersion: 3,
		requires: true,
		packages
	};
	return `${JSON.stringify(doc, null, 2)}\n`;
}

function nonEmpty(key: string, value: StringMap): Record<string, StringMap> {
	return Object.keys(value).length > 0 ? { [key]: value } : {};
}

/** The registry name and range a spec asks for, or the scheme of a spec that is not resolved. */
function parseSpec(
	name: string,
	spec: string
): { packageName: string; range: string } | { unsupported: string } {
	const trimmed = spec.trim();
	if (trimmed.startsWith('npm:')) {
		const rest = trimmed.slice(4);
		const at = rest.lastIndexOf('@');
		return at > 0
			? { packageName: rest.slice(0, at), range: rest.slice(at + 1) || 'latest' }
			: { packageName: rest, range: 'latest' };
	}
	if (UNSUPPORTED_SPEC.test(trimmed)) {
		return { unsupported: /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1] ?? 'path or repository' };
	}
	return { packageName: name, range: trimmed === '' ? '*' : trimmed };
}

function fits(version: NpmVersion, range: string, packument: NpmPackument | null): boolean {
	if (validRange(range) !== null) return satisfies(version.version, range);
	return packument?.distTags[range] === version.version;
}

/** The best version for a range the way npm-pick-manifest chooses: `latest` if it fits, else the highest. */
function pick(packument: NpmPackument, range: string): NpmVersion | undefined {
	const all = Object.keys(packument.versions);
	if (validRange(range) === null) {
		const tagged = packument.distTags[range];
		return tagged === undefined ? undefined : packument.versions[tagged];
	}
	const fitting = all.filter((version) => satisfies(version, range));
	const healthy = fitting.filter(
		(version) => packument.versions[version]?.deprecated === undefined
	);
	const pool = healthy.length > 0 ? healthy : fitting;
	const latest = packument.distTags.latest;
	if (latest !== undefined && pool.includes(latest)) return packument.versions[latest];
	const best = maxSatisfying(pool, range);
	return best === null ? undefined : packument.versions[best];
}

/** Override rules from `overrides` (npm) and `resolutions` (Bun, Yarn), one level of nesting. */
function rulesOf(
	manifest: Record<string, unknown>,
	warnings: NpmResolveWarning[],
	rootName: string
): Rule[] {
	const rules: Rule[] = [];
	const root = {
		...stringMap(manifest.devDependencies),
		...stringMap(manifest.optionalDependencies),
		...stringMap(manifest.dependencies)
	};
	const value = (raw: unknown): string | undefined =>
		typeof raw === 'string' ? (raw.startsWith('$') ? root[raw.slice(1)] : raw) : undefined;
	const split = (key: string): { name: string; range?: string } => {
		const at = key.lastIndexOf('@');
		return at > 0 ? { name: key.slice(0, at), range: key.slice(at + 1) } : { name: key };
	};
	const overrides = manifest.overrides;
	if (typeof overrides === 'object' && overrides !== null && !Array.isArray(overrides)) {
		for (const [key, raw] of Object.entries(overrides)) {
			const target = split(key);
			const spec = value(raw);
			if (spec !== undefined) {
				rules.push({ ...target, spec });
				continue;
			}
			if (typeof raw !== 'object' || raw === null) continue;
			for (const [childKey, childRaw] of Object.entries(raw)) {
				const childSpec = value(childRaw);
				if (childKey === '.' && childSpec !== undefined)
					rules.push({ ...target, spec: childSpec });
				else if (childSpec !== undefined) {
					rules.push({ ...split(childKey), parent: target.name, spec: childSpec });
				} else {
					warnings.push({
						kind: 'override',
						from: rootName,
						dependency: childKey,
						message: `the override under ${key} is nested more than one level and is ignored`
					});
				}
			}
		}
	}
	const resolutions = manifest.resolutions;
	if (typeof resolutions === 'object' && resolutions !== null && !Array.isArray(resolutions)) {
		for (const [rawKey, raw] of Object.entries(resolutions)) {
			const spec = value(raw);
			if (spec === undefined) continue;
			const key = rawKey.replace(/^(\*\*\/)+/, '');
			const parts = key.match(/@[^/]+\/[^/]+|[^/]+/g) ?? [key];
			if (parts.length === 1) rules.push({ ...split(parts[0]!), spec });
			else if (parts.length === 2)
				rules.push({ ...split(parts[1]!), parent: parts[0]!, spec });
			else {
				warnings.push({
					kind: 'override',
					from: rootName,
					dependency: rawKey,
					message: `the resolution ${rawKey} is nested more than one level and is ignored`
				});
			}
		}
	}
	return rules.sort((a, b) => Number(b.parent !== undefined) - Number(a.parent !== undefined));
}
