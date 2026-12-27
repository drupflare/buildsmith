/**
 * Composer dependency solver for an unlocked or partly locked request.
 *
 * It works in two steps. First it loads the pool: every package the requirements can reach, fetched
 * concurrently and pruned by stability, platform and the constraints seen. Then it solves the pool in
 * memory with a conflict-driven search (see `cdcl.ts`): one variable per package name, dependencies
 * as nogoods, and each conflict learned so it is never explored twice.
 * @module
 */
import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import type { Nogood } from './cdcl';
import { complement, emptyMask, hasBit, Search, setBit, type Mask, type Term } from './cdcl';
import { parseConstraint, type Constraint } from './constraint';
import type { LockAlias, LockedPackage, ParsedLock } from './lock';
import type { Candidate, Repository } from './repository';
import {
	compareNormalized,
	isBranch,
	normalizeVersion,
	phpVersionCompare,
	stabilityOf,
	type Stability
} from './version';

/** A repository with the optional hooks the solver reads. */
export interface SolverRepository extends Repository {
	/** False lets later repositories add versions of a name this one already has. Default true. */
	readonly canonical?: boolean;
	/** Names of packages that provide or replace `name`, for names no repository holds under that name. */
	providers?(name: string, signal?: AbortSignal): Promise<string[]>;
}

/** The inputs of one solve. */
export interface SolveRequest {
	require: Record<string, string>;
	requireDev?: Record<string, string>;
	/** Include `requireDev` in the solve. */
	dev: boolean;
	/** Priority order. The first repository that has a name wins unless it sets `canonical: false`. */
	repositories: readonly SolverRepository[];
	/** Pseudo-packages the target provides: `php`, `php-64bit`, `ext-*`, `lib-*` and the composer APIs. */
	platform: Readonly<Record<string, string>>;
	minimumStability?: string;
	preferStable?: boolean;
	preferLowest?: boolean;
	/** Per-package stability flags (dev 20, alpha 15, beta 10, RC 5, stable 0). Default: read from the requirements. */
	stabilityFlags?: Record<string, number>;
	rootReplace?: Record<string, string>;
	rootProvide?: Record<string, string>;
	rootConflict?: Record<string, string>;
	/** The root package's `version` field. Default 1.0.0+no-version-set, as Composer's RootPackage. */
	rootVersion?: string;
	locked?: ParsedLock;
	/** Names, or `vendor/*` patterns, allowed to move. Every other locked package stays at its version. */
	update?: readonly string[];
	/** With `update`: also move the dependencies of the named packages. `all` includes root requirements. */
	updateWithDependencies?: boolean | 'all';
	meter: BudgetMeter;
	signal?: AbortSignal;
}

/** Why a package is in the solution. */
export type DecisionReason = 'root' | 'required' | 'locked' | 'preferred-stable' | 'relaxed';

/** One selected package and the reason for it. */
export interface Decision {
	name: string;
	version: string;
	why: DecisionReason;
	/** The links from the root to the first requirement that reached this package. */
	chain: string[];
	/** Platform names (`ext-*`, `lib-*`) this package provides or replaces in place of the target. */
	satisfiesPlatform?: string[];
}

/**
 * One relaxation the solver applied. `evidence` is the one-line reason. `ruleId` is one of
 * `relax:extension`, `relax:core-gate`, `relax:php-gate`, `relax:core-conflict`,
 * `relax:stability`, `relax:dev-link`, `relax:unparsable` and `relax:missing-package`.
 */
export interface Relaxation {
	ruleId: string;
	package: string;
	requiredBy: string;
	original: string;
	effective: string;
	evidence: string;
}

/** Counters from one solve. */
export interface SolveStats {
	metadataRequests: number;
	/** Versions chosen by the search, plus one per relaxation retry. This matches what the meter counts. */
	decisions: number;
	/** Conflicts the search hit and learned from. */
	backtracks: number;
	/** Times a learned conflict ruled a choice out before it was tried. */
	memoHits: number;
	/** The ten packages with the most choices, most first. */
	attempts: { name: string; attempts: number }[];
	/** The deepest chain of choices. */
	maxDepth: number;
	/** Candidate versions read from repositories. */
	candidatesLoaded: number;
	/** Wall time from the start of the solve to the result, across relaxation retries. */
	wallMs: number;
	/** Pool rounds: each one loads the names the round before reached. */
	rounds: number;
	/** Distinct names whose versions were loaded. */
	namesLoaded: number;
	/** Wall time summed over every name load, so it can exceed `wallMs`. */
	loadMs: number;
	/** Time summed over loads that waited for a fetch slot. */
	queueMs: number;
	/** Most fetches in flight at once. */
	peakInFlight: number;
}

/** A selected package that its registry marks abandoned. */
export interface AbandonedPackage {
	name: string;
	version: string;
	replacement: string | undefined;
}

/** The outcome of a successful solve. */
export interface SolveResult {
	packages: Candidate[];
	packagesDev: Candidate[];
	aliases: LockAlias[];
	decisions: Decision[];
	relaxations: Relaxation[];
	/** True when a relaxation was applied, so a declared constraint was widened or dropped. */
	derived: boolean;
	abandoned: AbandonedPackage[];
	/** Names taken from the lock without asking a repository. */
	reused: string[];
	stats: SolveStats;
	minimumStability: string;
	stabilityFlags: Record<string, number>;
	preferStable: boolean;
	preferLowest: boolean;
	/** Extensions the target lacks that some package requires, sorted. Each has a `relax:extension` entry. */
	missingExtensions: string[];
	/** Required names no repository offers that were dropped, sorted. Each has a `relax:missing-package` entry. */
	missingPackages: string[];
	/** One line per relaxation, in the order of `relaxations`. Empty when nothing was relaxed. */
	warnings: string[];
}

// RootPackage::DEFAULT_PRETTY_VERSION in composer 2.9 (src/Composer/Package/RootPackage.php line 22)
const ROOT_DEFAULT_VERSION = '1.0.0+no-version-set';

const STABILITY_LEVEL: Record<Stability, number> = {
	stable: 0,
	RC: 5,
	beta: 10,
	alpha: 15,
	dev: 20
};

const PLATFORM =
	/^(?:php(?:-64bit|-ipv6|-zts|-debug)?|hhvm|(?:ext|lib)-[a-z0-9](?:[_.-]?[a-z0-9]+)*|composer(?:-(?:plugin|runtime))?-api)$/i;

/** Whether a name is a platform pseudo-package such as `php` or `ext-json`. */
export function isPlatformName(name: string): boolean {
	return PLATFORM.test(name);
}

/** Whether a package may provide or replace the name when the target lacks it, as polyfills do. */
export function isProvidablePlatformName(name: string): boolean {
	return /^(?:ext|lib)-/i.test(name);
}

function normalizeStability(value: string): Stability {
	const lower = value.toLowerCase();
	if (lower === 'rc') return 'RC';
	if (lower === 'dev' || lower === 'alpha' || lower === 'beta' || lower === 'stable')
		return lower;
	throw new BuildsmithError('UnsupportedFeature', `Unknown stability "${value}"`, {
		stage: 'resolve',
		remedy: 'Use dev, alpha, beta, RC or stable.'
	});
}

/** The stability name Composer writes for `minimum-stability`. */
export function minimumStabilityOf(value: string | undefined): string {
	return normalizeStability(value ?? 'stable');
}

const AND_SPLIT = /(?<!^|as|[=>< ,]) *(?<!-)[, ](?!-) *(?!,|as|$)/;

/**
 * Stability flags Composer infers from root requirements: an explicit `@dev` style flag, or a
 * requirement written as a single unstable version. Port of `RootPackageLoader::extractStabilityFlags`.
 */
export function extractStabilityFlags(
	require: Record<string, string>,
	requireDev: Record<string, string>,
	minimumStability: string
): Record<string, number> {
	const flags: Record<string, number> = {};
	const minimum = STABILITY_LEVEL[normalizeStability(minimumStability)];
	for (const [reqName, reqVersion] of Object.entries({ ...require, ...requireDev })) {
		const name = reqName.toLowerCase();
		const constraints: string[] = [];
		for (const or of reqVersion.trim().split(/\s*\|\|?\s*/))
			constraints.push(...or.split(AND_SPLIT));

		let matched = false;
		for (const constraint of constraints) {
			const match = /^[^@]*?@(dev|alpha|beta|RC|stable)$/i.exec(constraint);
			matched = match !== null;
			if (!match) continue;
			const level = STABILITY_LEVEL[normalizeStability(match[1] as string)];
			if ((flags[name] ?? -1) > level) continue;
			flags[name] = level;
		}
		if (matched) continue;

		for (const constraint of constraints) {
			const version = constraint.replace(/^([^,\s@]+) as .+$/, '$1');
			if (!/^[^,\s@]+$/.test(version)) continue;
			const stability = stabilityOf(version);
			if (stability === 'stable') continue;
			const level = STABILITY_LEVEL[stability];
			if ((flags[name] ?? -1) > level || minimum > level) continue;
			flags[name] = level;
		}
	}
	return flags;
}

function stringMap(value: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return out;
	for (const [key, entry] of Object.entries(value))
		if (typeof entry === 'string') out[key] = entry;
	return out;
}

/** A candidate for a package that a composer.lock already holds, so a lock can act as a repository. */
export function candidateOfLocked(pkg: LockedPackage): Candidate {
	const raw = pkg.raw;
	const abandoned = raw.abandoned;
	return {
		...pkg,
		conflict: stringMap(raw.conflict),
		replace: stringMap(raw.replace),
		provide: stringMap(raw.provide),
		...(typeof raw.time === 'string' ? { time: raw.time } : {}),
		...(typeof abandoned === 'boolean' || typeof abandoned === 'string' ? { abandoned } : {})
	};
}

interface RootAlias {
	fromNorm: string;
	alias: string;
	aliasNorm: string;
	from: string;
}

interface Info {
	norm: string;
	stability: Stability;
	sortVersion: string;
	versions: string[];
	unreadable?: string;
}

interface Rule {
	ruleId: string;
	original: string;
}

/** The packages this attempt can choose from. */
interface Pool {
	/** Versions fetched for a name, whether usable or not. */
	lists: Map<string, Candidate[]>;
	/** Candidates that provide or replace a name other than their own. */
	providers: Map<string, Candidate[]>;
	/** Candidates the requirements reach and the target can run, by their own name. */
	used: Map<string, Candidate[]>;
	chains: Map<Candidate, string[]>;
	/** Names answered from the lock alone, without asking a repository. */
	partial: Set<string>;
}

interface Variable {
	v: number;
	name: string;
	cands: Candidate[];
}

type Cause =
	| { kind: 'root'; name: string; text: string; constraint: Constraint }
	| { kind: 'dep'; by: Candidate; name: string; text: string; constraint: Constraint }
	| { kind: 'conflict'; by: Candidate | undefined; name: string; text: string }
	| { kind: 'owner'; name: string };

interface Encoded {
	search: Search<Cause>;
	vars: Variable[];
	byName: Map<string, Variable>;
	/** Which versions of which packages meet a requirement. */
	allowed(name: string, text: string, constraint: Constraint): [Variable, Mask][];
}

function unsatisfiable(explanation: string, failing?: string): BuildsmithError {
	const first = explanation.split('\n')[0] as string;
	return new BuildsmithError('Unsatisfiable', `Cannot solve the requirements. ${first}`, {
		stage: 'resolve',
		remedy: 'Loosen the named constraint, add a repository that has a matching version, or change the platform.',
		detail: { explanation, ...(failing ? { failing } : {}) }
	});
}

/** Switches of one relaxation retry. Each step only adds to the one before. */
interface Relax {
	/** Leave a missing extension nobody provides unmet and record it. */
	extensions: boolean;
	/** Drop a required name that no repository offers. */
	missing: boolean;
	gates: boolean;
	stable: ReadonlySet<string>;
	dropUnparsable: boolean;
	/** Root require-dev links this attempt left out. */
	dropped: readonly Relaxation[];
}

const NO_RELAX: Relax = {
	extensions: false,
	missing: false,
	gates: false,
	stable: new Set(),
	dropUnparsable: false,
	dropped: []
};

interface Shared {
	loads: Map<string, Promise<Candidate[]>>;
	stats: SolveStats;
	attempts: Map<string, number>;
	started: number;
	/** Set when a plain attempt met an extension the target lacks and nobody provides. */
	sawMissingExtension: boolean;
	/** Set when a plain attempt met a required name that no repository offers. */
	sawMissingPackage: boolean;
	slots: number;
	inFlight: number;
	waiters: (() => void)[];
}

function snapshotOf(shared: Shared): SolveStats {
	return {
		...shared.stats,
		attempts: [...shared.attempts]
			.map(([name, attempts]) => ({ name, attempts }))
			.sort((a, b) => b.attempts - a.attempts || (a.name < b.name ? -1 : 1))
			.slice(0, 10),
		wallMs: Date.now() - shared.started
	};
}

// the counters say where the search spent its budget, so the two errors a search ends in carry them
function withStats(error: unknown, shared: Shared, force = false): unknown {
	if (!(error instanceof BuildsmithError)) return error;
	if (error.code !== 'BudgetExhausted' && error.code !== 'Unsatisfiable') return error;
	if (!force && error.detail?.stats !== undefined) return error;
	return new BuildsmithError(error.code, error.message, {
		...(error.stage ? { stage: error.stage } : {}),
		...(error.remedy ? { remedy: error.remedy } : {}),
		retrySafe: error.retrySafe,
		detail: { ...error.detail, stats: snapshotOf(shared) }
	});
}

function newShared(concurrency: number): Shared {
	return {
		loads: new Map(),
		stats: {
			metadataRequests: 0,
			decisions: 0,
			backtracks: 0,
			memoHits: 0,
			attempts: [],
			maxDepth: 0,
			candidatesLoaded: 0,
			wallMs: 0,
			rounds: 0,
			namesLoaded: 0,
			loadMs: 0,
			queueMs: 0,
			peakInFlight: 0
		},
		attempts: new Map(),
		started: Date.now(),
		sawMissingExtension: false,
		sawMissingPackage: false,
		slots: Math.max(1, concurrency),
		inFlight: 0,
		waiters: []
	};
}

interface GateAdjust {
	/** `post` marks a core gate: the search accepts any version, and the result reports what was exceeded. */
	requires: Map<string, { effective: string; ruleId: string; reason: string; post?: boolean }>;
	dropConflicts: Map<string, { ruleId: string; reason: string; post?: boolean }>;
	unparsable: Map<string, string>;
}

const EMPTY_ADJUST: GateAdjust = {
	requires: new Map(),
	dropConflicts: new Map(),
	unparsable: new Map()
};

const CORE_GATE = /^drupal\/core(?:-.+)?$/;

function isPhpName(name: string): boolean {
	return name === 'php' || name === 'php-64bit';
}

const label = (c: Candidate): string => `${c.name} ${c.version}`;

function warningOf(r: Relaxation): string {
	if (r.ruleId === 'relax:extension' || r.ruleId === 'relax:missing-package') {
		return `${r.ruleId}: ${r.evidence}`;
	}
	const by = r.requiredBy === '' ? 'root' : r.requiredBy;
	return `${r.ruleId}: ${by} ${r.package}: ${r.original} became ${r.effective} (${r.evidence})`;
}

const RULE_RANK = (ruleId: string): number => {
	if (!ruleId.startsWith('relax:')) return 0;
	if (ruleId.endsWith('extension')) return 1;
	if (/core-gate|php-gate|core-conflict/.test(ruleId)) return 2;
	if (ruleId.endsWith('stability')) return 3;
	if (ruleId.endsWith('dev-link')) return 4;
	if (ruleId.endsWith('missing-package')) return 6;
	return 5;
};

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

class Solver {
	readonly stats: SolveStats;
	readonly #relax: Relax;
	readonly #shared: Shared;
	readonly #adjusts = new WeakMap<Candidate, GateAdjust>();
	readonly #request: SolveRequest;
	readonly #meter: BudgetMeter;
	readonly #signal: AbortSignal | undefined;
	readonly #minimum: string;
	readonly #flags: Record<string, number>;
	readonly #platform: Record<string, string>;
	readonly #rootAliases = new Map<string, RootAlias[]>();
	readonly #locked = new Map<string, Candidate>();
	readonly #lockProviders = new Set<string>();
	readonly #update: Set<string> | undefined;
	readonly #parsed = new Map<string, Constraint | undefined>();
	readonly #infos = new WeakMap<Candidate, Info>();
	readonly #platformReasons = new WeakMap<Candidate, string | null>();
	readonly #root: Candidate;

	constructor(request: SolveRequest, relax: Relax, shared: Shared) {
		this.#request = request;
		this.#relax = relax;
		this.#shared = shared;
		this.stats = shared.stats;
		this.#meter = request.meter;
		this.#signal = request.signal;
		this.#minimum = minimumStabilityOf(request.minimumStability);
		this.#flags =
			request.stabilityFlags ??
			extractStabilityFlags(request.require, request.requireDev ?? {}, this.#minimum);
		this.#platform = { ...request.platform };
		this.#root = {
			name: '',
			version: request.rootVersion ?? ROOT_DEFAULT_VERSION,
			type: 'project',
			require: {},
			autoload: {},
			bin: [],
			extra: {},
			raw: {},
			conflict: {},
			replace: request.rootReplace ?? {},
			provide: request.rootProvide ?? {}
		};
		this.#collectRootAliases();
		this.#loadLock();
		this.#update = this.#expandUpdate();
	}

	#collectRootAliases(): void {
		const all = { ...this.#request.require, ...(this.#request.requireDev ?? {}) };
		for (const [name, text] of Object.entries(all)) {
			for (const m of text.matchAll(/([^,\s|#]+)(?:#\S+)? +as +([^,\s|]+)/g)) {
				const from = m[1] as string;
				const alias = m[2] as string;
				try {
					push(this.#rootAliases, name, {
						from,
						alias,
						fromNorm: normalizeVersion(from),
						aliasNorm: normalizeVersion(alias)
					});
				} catch {
					throw this.#unreadable(`${name} ${text}`, text);
				}
			}
		}
	}

	#loadLock(): void {
		const lock = this.#request.locked;
		if (!lock) return;
		for (const pkg of [...lock.packages, ...lock.packagesDev]) {
			const cand = candidateOfLocked(pkg);
			this.#locked.set(pkg.name, cand);
			for (const n of [...Object.keys(cand.provide), ...Object.keys(cand.replace)])
				this.#lockProviders.add(n);
		}
	}

	#expandUpdate(): Set<string> | undefined {
		const { update, locked } = this.#request;
		if (!update || !locked) return undefined;
		const names = [...this.#locked.keys()];
		const out = new Set<string>();
		for (const pattern of update) {
			const re = new RegExp(
				`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`,
				'i'
			);
			for (const name of names) if (re.test(name)) out.add(name);
		}
		const mode = this.#request.updateWithDependencies;
		if (!mode) return out;
		const roots = new Set([
			...Object.keys(this.#request.require),
			...Object.keys(this.#request.requireDev ?? {})
		]);
		const queue = [...out];
		while (queue.length > 0) {
			const name = queue.pop() as string;
			const pkg = this.#locked.get(name);
			if (!pkg) continue;
			for (const dep of Object.keys(pkg.require)) {
				if (isPlatformName(dep) || out.has(dep) || !this.#locked.has(dep)) continue;
				if (mode !== 'all' && roots.has(dep)) continue;
				out.add(dep);
				queue.push(dep);
			}
		}
		return out;
	}

	// #region constraints and versions

	/** The edits this attempt makes to the links of `c`. Empty outside relaxation retries. */
	#gateAdjust(c: Candidate): GateAdjust {
		if (!this.#relax.gates && !this.#relax.dropUnparsable) return EMPTY_ADJUST;
		const cached = this.#adjusts.get(c);
		if (cached) return cached;
		const adjust: GateAdjust = {
			requires: new Map(),
			dropConflicts: new Map(),
			unparsable: new Map()
		};
		for (const kind of ['require', 'conflict', 'provide', 'replace'] as const) {
			for (const [n, raw] of Object.entries(c[kind])) {
				const text = this.#selfVersion(c, raw);
				const parsed = this.#tryParse(text);
				if (!parsed) {
					if (this.#relax.dropUnparsable) {
						adjust.unparsable.set(
							`${kind}:${n}`,
							`${raw} is not a readable constraint`
						);
					}
					continue;
				}
				if (!this.#relax.gates) continue;
				const isPhp = n === 'php';
				if (!isPhp && !CORE_GATE.test(n)) continue;
				if (!isPhp) {
					// core links accept any version while searching; the result names the ones the selection exceeds
					if (kind === 'require') {
						adjust.requires.set(n, {
							effective: '*',
							ruleId: 'relax:core-gate',
							reason: '',
							post: true
						});
					} else if (kind === 'conflict') {
						adjust.dropConflicts.set(n, {
							ruleId: 'relax:core-conflict',
							reason: '',
							post: true
						});
					}
					continue;
				}
				const target = this.#platform.php;
				if (target === undefined) continue;
				const version = normalizeVersion(target);
				const family = `~${version.split('.').slice(0, 2).join('.')}.0`;
				if (kind === 'require' && !this.#platformMeets('php', parsed, target)) {
					adjust.requires.set(n, {
						effective: `${text} || ${family}`,
						ruleId: 'relax:php-gate',
						reason: `the target is php ${target}, below the declared lower bound`
					});
				}
			}
		}
		this.#adjusts.set(c, adjust);
		return adjust;
	}

	/** `self.version` in a link of `c` means exactly the version of `c`. */
	#selfVersion(c: Candidate, raw: string): string {
		return raw === 'self.version' ? `==${this.#info(c).norm}` : raw;
	}

	#unreadable(where: string, text: string): BuildsmithError {
		return new BuildsmithError(
			'UnsupportedFeature',
			`${where} uses a constraint Buildsmith cannot read: ${text}`,
			{
				stage: 'resolve',
				remedy: 'Write the constraint in Composer syntax, or resolve it by hand.',
				detail: { where, constraint: text }
			}
		);
	}

	#tryParse(text: string): Constraint | undefined {
		if (this.#parsed.has(text)) return this.#parsed.get(text);
		let parsed: Constraint | undefined;
		try {
			parsed = parseConstraint(text);
		} catch {
			parsed = undefined;
		}
		this.#parsed.set(text, parsed);
		return parsed;
	}

	#parse(text: string, where: string): Constraint {
		const parsed = this.#tryParse(text);
		if (!parsed) throw this.#unreadable(where, text);
		return parsed;
	}

	#info(c: Candidate): Info {
		const cached = this.#infos.get(c);
		if (cached) return cached;
		let info: Info;
		try {
			const norm = normalizeVersion(c.version);
			const aliases: string[] = [];
			if (isBranch(norm)) {
				const map = c.extra['branch-alias'];
				const alias =
					typeof map === 'object' && map !== null
						? (map as Record<string, unknown>)[c.version]
						: undefined;
				if (typeof alias === 'string') {
					try {
						const aliasNorm = normalizeVersion(alias);
						if (aliasNorm.endsWith('-dev')) aliases.push(aliasNorm);
					} catch {
						// an unreadable branch alias is left out; the branch itself still matches
					}
				}
			}
			for (const a of this.#rootAliases.get(c.name) ?? []) {
				if (a.fromNorm === norm) aliases.push(a.aliasNorm);
			}
			info = {
				norm,
				stability: stabilityOf(norm),
				sortVersion: aliases[0] ?? norm,
				versions: [norm, ...aliases]
			};
		} catch {
			info = {
				norm: c.version,
				stability: 'dev',
				sortVersion: c.version,
				versions: [],
				unreadable: `version ${c.version} is not a readable Composer version`
			};
		}
		this.#infos.set(c, info);
		return info;
	}

	#baseStabilityLevel(c: Candidate): number {
		return this.#flags[c.name] ?? STABILITY_LEVEL[this.#minimum as Stability];
	}

	#stabilityOk(c: Candidate, info: Info): boolean {
		return (
			STABILITY_LEVEL[info.stability] <= this.#baseStabilityLevel(c) ||
			this.#relax.stable.has(c.name)
		);
	}

	/** Whether a provide or replace link of `c` meets a requirement on the linked name. */
	#linkMatches(c: Candidate, text: string, req: Constraint, name: string): boolean {
		if (isPlatformName(name)) {
			if (text.trim() === '*') return true;
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${label(c)} provides ${name} as ${text}, and only a * provider constraint is decided for platform names`,
				{
					stage: 'resolve',
					remedy: 'Declare the extension on the target, or use a provider that declares *.'
				}
			);
		}
		const own = text === 'self.version' ? c.version : text;
		const link = this.#tryParse(own);
		if (!link) return false;
		if (!/[\s|,<>=~^*!]/.test(own)) {
			try {
				return req.satisfiedBy(normalizeVersion(own));
			} catch {
				// not a single version, so it is a range
			}
		}
		return (
			link.satisfiedBy(req.lowerBound().version) || req.satisfiedBy(link.lowerBound().version)
		);
	}

	/** Whether `c` provides `name` in a way that meets `req`. */
	#provides(c: Candidate, name: string, req: Constraint): boolean {
		if (c.name === name) return this.#info(c).versions.some((v) => req.satisfiedBy(v));
		const link = c.provide[name] ?? c.replace[name];
		return link !== undefined && this.#linkMatches(c, link, req, name);
	}

	/** Whether the target lacks `name` and a package may provide it instead. */
	#dynamicPlatform(name: string): boolean {
		return isProvidablePlatformName(name) && this.#platform[name] === undefined;
	}

	/** A platform name the target answers itself, so no package takes part. */
	#staticPlatform(name: string): boolean {
		return isPlatformName(name) && !this.#dynamicPlatform(name);
	}

	/** Extension and library names `c` requires that the target lacks, which a provider may fill. */
	#missingProvidable(c: Candidate): string[] {
		return Object.keys(c.require).filter((n) => this.#dynamicPlatform(n));
	}

	/** Why the target cannot run `c`, or an unreadable link, or undefined when it can. */
	#platformReason(c: Candidate): string | undefined {
		const cached = this.#platformReasons.get(c);
		if (cached !== undefined) return cached ?? undefined;
		const reason = this.#computePlatformReason(c);
		this.#platformReasons.set(c, reason ?? null);
		return reason;
	}

	#computePlatformReason(c: Candidate): string | undefined {
		const kinds = [
			['requires', c.require],
			['conflicts with', c.conflict],
			['provides', c.provide],
			['replaces', c.replace]
		] as const;
		for (const [verb, links] of kinds) {
			for (const [name, raw] of Object.entries(links)) {
				const text = this.#selfVersion(c, raw);
				const parsed = this.#tryParse(text);
				if (!parsed) {
					if (this.#relax.dropUnparsable) continue;
					return `${verb} ${name} ${raw}, which is not a readable constraint`;
				}
				if (!isPlatformName(name) || name === 'hhvm') continue;
				const have = this.#platform[name];
				if (verb === 'requires') {
					if (have === undefined) {
						if (isProvidablePlatformName(name)) continue;
						return `requires ${name} ${raw}, which the target lacks`;
					}
					if (!this.#platformMeets(name, parsed, have)) {
						if (this.#relax.gates && name === 'php') continue;
						return `requires ${name} ${raw} but the target provides ${name} ${have}`;
					}
				} else if (verb === 'conflicts with') {
					// anachron runs old PHP on the target, so a conflict on the php version never excludes it
					if (
						have !== undefined &&
						!isPhpName(name) &&
						parsed.satisfiedBy(this.#platformVersion(name, have))
					) {
						return `conflicts with ${name} ${raw}, which the target provides as ${have}`;
					}
				}
			}
		}
		return undefined;
	}

	/**
	 * Whether the target meets a platform requirement. For `php` only the lower bound counts: the
	 * interpreter runs older PHP code, so `^7.1` and `<8` pass on 8.5.12 and `>=8.6` does not.
	 */
	#platformMeets(name: string, constraint: Constraint, have: string): boolean {
		const version = this.#platformVersion(name, have);
		if (!isPhpName(name)) return constraint.satisfiedBy(version);
		const lower = constraint.lowerBound();
		const order = phpVersionCompare(version, lower.version);
		return lower.inclusive ? order >= 0 : order > 0;
	}

	#platformVersion(name: string, version: string): string {
		try {
			return normalizeVersion(version);
		} catch (cause) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`Platform ${name} has the unreadable version "${version}"`,
				{ stage: 'resolve', remedy: 'Give the platform a numeric version.', cause }
			);
		}
	}

	/** Whether the core gates of `c` accept a core the root asks for. True when the root names none. */
	#fitsRootCore(c: Candidate, cores: readonly Candidate[]): boolean {
		if (cores.length === 0) return true;
		for (const [n, raw] of Object.entries(c.require)) {
			if (!CORE_GATE.test(n)) continue;
			const gate = this.#tryParse(this.#selfVersion(c, raw));
			if (gate && !cores.some((core) => this.#provides(core, core.name, gate))) return false;
		}
		return true;
	}

	/** Versions of the core package the root requirements accept, for ranking relaxed choices. */
	#rootCores(pool: Pool): Candidate[] {
		if (!this.#relax.gates) return [];
		const out: Candidate[] = [];
		for (const name of ['drupal/core', 'drupal/core-recommended']) {
			const text = this.#request.require[name];
			const constraint = text === undefined ? undefined : this.#tryParse(text);
			if (!constraint) continue;
			for (const c of pool.used.get(name) ?? [])
				if (this.#provides(c, name, constraint)) out.push(c);
		}
		return out;
	}

	// preference order: the locked version, maintained, fits the root's core, stability, version
	#compare(name: string, a: Candidate, b: Candidate, cores: readonly Candidate[]): number {
		const head = this.#locked.get(name);
		if (head && (a === head) !== (b === head)) return a === head ? -1 : 1;
		const abandonedA = a.abandoned ? 1 : 0;
		const abandonedB = b.abandoned ? 1 : 0;
		if (abandonedA !== abandonedB) return abandonedA - abandonedB;
		if (cores.length > 0 && !CORE_GATE.test(name)) {
			const fitsA = this.#fitsRootCore(a, cores);
			if (fitsA !== this.#fitsRootCore(b, cores)) return fitsA ? -1 : 1;
		}
		const infoA = this.#info(a);
		const infoB = this.#info(b);
		const stableFirst = this.#request.preferStable || this.#relax.stable.has(name);
		if (stableFirst && infoA.stability !== infoB.stability) {
			return STABILITY_LEVEL[infoA.stability] - STABILITY_LEVEL[infoB.stability];
		}
		let order = 0;
		try {
			order = compareNormalized(infoA.sortVersion, infoB.sortVersion);
		} catch {
			order = 0;
		}
		return this.#request.preferLowest ? order : -order;
	}

	#newer(a: Candidate, b: Candidate): boolean {
		try {
			return compareNormalized(this.#info(a).sortVersion, this.#info(b).sortVersion) > 0;
		} catch {
			return false;
		}
	}

	// #endregion

	// #region pool

	async #limited<T>(fn: () => Promise<T>): Promise<T> {
		const shared = this.#shared;
		const queued = Date.now();
		// a finished fetch hands its slot to the next waiter, so the cap is never exceeded in between
		if (shared.slots > 0) shared.slots--;
		else await new Promise<void>((resolve) => shared.waiters.push(resolve));
		shared.stats.queueMs += Date.now() - queued;
		shared.inFlight++;
		shared.stats.peakInFlight = Math.max(shared.stats.peakInFlight, shared.inFlight);
		try {
			return await fn();
		} finally {
			shared.inFlight--;
			const next = shared.waiters.shift();
			if (next) next();
			else shared.slots++;
		}
	}

	#load(name: string): Promise<Candidate[]> {
		let pending = this.#shared.loads.get(name);
		if (!pending) {
			this.stats.namesLoaded++;
			pending = this.#limited(() => this.#fetch(name));
			// the walk awaits this later; an early rejection must not count as unhandled
			pending.catch(() => undefined);
			this.#shared.loads.set(name, pending);
		}
		return pending;
	}

	async #fetch(name: string): Promise<Candidate[]> {
		const merged: Candidate[] = [];
		const seen = new Set<string>();
		const started = Date.now();
		try {
			for (const repo of this.#request.repositories) {
				this.#signal?.throwIfAborted();
				this.#meter.checkDeadline();
				this.stats.metadataRequests++;
				const list = await repo.versions(name, this.#signal);
				if (list === null) continue;
				for (const c of list) {
					if (seen.has(c.version)) continue;
					seen.add(c.version);
					merged.push(c);
					this.stats.candidatesLoaded++;
				}
				if (repo.canonical !== false) break;
			}
		} finally {
			this.stats.loadMs += Date.now() - started;
		}
		return merged;
	}

	#pinned(name: string): boolean {
		return this.#update !== undefined && this.#locked.has(name) && !this.#update.has(name);
	}

	/** Whether the lock alone answers `name` without asking a repository. */
	#fromLock(name: string, wants: ReadonlyMap<string, Constraint>): Candidate[] | undefined {
		if (this.#update?.has(name)) return undefined;
		const head = this.#locked.get(name);
		if (!head) return this.#lockProviders.has(name) ? [] : undefined;
		return [...wants.values()].every((c) => this.#provides(head, name, c)) ? [head] : undefined;
	}

	async #list(
		name: string,
		wants: ReadonlyMap<string, Constraint>,
		partial: Set<string>,
		complete: boolean
	): Promise<Candidate[]> {
		if (isPlatformName(name)) return [];
		const head = this.#update?.has(name) ? undefined : this.#locked.get(name);
		if (head && this.#pinned(name)) return [head];
		if (!complete && this.#locked.size > 0) {
			const kept = this.#fromLock(name, wants);
			if (kept) {
				partial.add(name);
				return kept;
			}
		}
		partial.delete(name);
		const repo = await this.#load(name);
		return head ? [head, ...repo.filter((c) => c.version !== head.version)] : repo;
	}

	/** Loads everything the root links can reach. `complete` ignores the lock shortcut. */
	async #walk(links: [string, string][], complete: boolean): Promise<Pool> {
		const pool: Pool = {
			lists: new Map(),
			providers: new Map(),
			used: new Map(),
			chains: new Map(),
			partial: new Set()
		};
		const wants = new Map<string, Map<string, Constraint>>();
		const chains = new Map<string, string[]>();
		let frontier = new Set<string>();
		const expanded = new Set<Candidate>();
		const asked = new Set<string>();

		const want = (name: string, text: string, chain: string[]) => {
			let texts = wants.get(name);
			if (!texts) wants.set(name, (texts = new Map()));
			if (texts.has(text)) return;
			texts.set(text, this.#parse(text, chain.at(-1) ?? 'the root package'));
			chains.set(`${name}\0${text}`, chain);
			frontier.add(name);
			// start the request now, so the next round finds it done
			if (!isPlatformName(name) && (complete || this.#locked.size === 0)) {
				void this.#load(name).catch(() => undefined);
			}
		};

		const index = (c: Candidate) => {
			for (const name of new Set([...Object.keys(c.provide), ...Object.keys(c.replace)])) {
				if (name === c.name || this.#staticPlatform(name)) continue;
				const list = pool.providers.get(name);
				if (list?.includes(c)) continue;
				push(pool.providers, name, c);
				if (wants.has(name)) frontier.add(name);
			}
		};

		const expand = (c: Candidate, chain: string[]) => {
			expanded.add(c);
			push(pool.used, c.name, c);
			pool.chains.set(c, chain);
			const adjust = this.#gateAdjust(c);
			for (const [n, raw] of Object.entries(c.require)) {
				if (this.#staticPlatform(n) || adjust.unparsable.has(`require:${n}`)) continue;
				const text = adjust.requires.get(n)?.effective ?? this.#selfVersion(c, raw);
				const shown = raw === 'self.version' ? `self.version (${c.version})` : text;
				want(n, text, [...chain, `${label(c)} requires ${n} ${shown}`]);
			}
		};

		// how far each name has been matched, so a new constraint is not rechecked against the old ones
		const matched = new Map<string, { texts: number; seen: Set<Candidate> }>();
		const reach = (name: string) => {
			const texts = wants.get(name);
			if (!texts) return;
			let done = matched.get(name);
			if (!done) matched.set(name, (done = { texts: 0, seen: new Set() }));
			const all = [...texts];
			const fresh = all.slice(done.texts);
			done.texts = all.length;
			const offered = [
				...(pool.lists.get(name) ?? []),
				...(pool.providers.get(name) ?? []).filter((c) => c.name !== name)
			];
			for (const c of offered) {
				const known = done.seen.has(c);
				done.seen.add(c);
				if (expanded.has(c)) continue;
				const info = this.#info(c);
				if (info.unreadable !== undefined || !this.#stabilityOk(c, info)) continue;
				if (this.#platformReason(c) !== undefined) continue;
				for (const [text, constraint] of known ? fresh : all) {
					if (!this.#provides(c, name, constraint)) continue;
					expand(c, chains.get(`${name}\0${text}`) as string[]);
					break;
				}
			}
		};

		const fill = async (names: string[]) => {
			const lists = await Promise.all(
				names.map((n) => this.#list(n, wants.get(n) ?? new Map(), pool.partial, complete))
			);
			names.forEach((name, i) => {
				const list = lists[i] as Candidate[];
				pool.lists.set(name, list);
				for (const c of list) index(c);
			});
		};

		const { require, requireDev, dev } = this.#request;
		for (const [name, raw] of links) {
			if (this.#staticPlatform(name)) continue;
			const text = this.#selfVersion(this.#root, raw);
			want(name, text, [this.#rootLink(name, raw)]);
		}
		// a require-dev link a retry left out must not pull its packages into the pool
		void require;
		void requireDev;
		void dev;

		for (;;) {
			while (frontier.size > 0) {
				this.#signal?.throwIfAborted();
				this.stats.rounds++;
				const names = [...frontier];
				frontier = new Set();
				await fill(names);
				for (const name of names) reach(name);
			}
			// names nothing in the pool satisfies: ask the repositories who provides them
			const virtual = [...wants.keys()].filter(
				(n) =>
					!asked.has(n) &&
					!pool.providers.has(n) &&
					(pool.lists.get(n)?.length ?? 0) === 0
			);
			const answers: Promise<string[]>[] = [];
			for (const name of virtual) {
				asked.add(name);
				if (pool.partial.has(name)) continue;
				for (const repo of this.#request.repositories) {
					if (!repo.providers) continue;
					this.stats.metadataRequests++;
					answers.push(this.#limited(() => repo.providers!(name, this.#signal)));
				}
			}
			const found = new Set((await Promise.all(answers)).flat());
			if (found.size === 0) return pool;
			await fill([...found]);
		}
	}

	// #endregion

	// #region encoding

	#rootLink(name: string, raw: string): string {
		const version =
			this.#request.rootVersion ??
			`${ROOT_DEFAULT_VERSION}, the default for a root package without a version`;
		return `root requires ${name} ${raw === 'self.version' ? `self.version (${version})` : raw}`;
	}

	/** Whether the root package itself provides or replaces what is asked for. */
	#rootMeets(name: string, constraint: Constraint): boolean {
		return this.#provides(this.#root, name, constraint);
	}

	/** A required name that no repository has and no package provides. */
	#missing(pool: Pool, name: string): boolean {
		return (
			!isPlatformName(name) &&
			(pool.lists.get(name)?.length ?? 0) === 0 &&
			!pool.providers.has(name) &&
			!pool.partial.has(name)
		);
	}

	#extensionsOk(c: Candidate, pool: Pool): boolean {
		for (const n of this.#missingProvidable(c)) {
			if (pool.providers.has(n)) continue;
			this.#shared.sawMissingExtension = true;
			if (!this.#relax.extensions) return false;
		}
		return true;
	}

	#encode(pool: Pool, links: [string, string][]): Encoded {
		const search = new Search<Cause>();
		const vars: Variable[] = [];
		const byName = new Map<string, Variable>();
		const position = new Map<Candidate, number>();
		const cores = this.#rootCores(pool);
		for (const [name, used] of pool.used) {
			const cands = used.filter((c) => this.#extensionsOk(c, pool));
			if (cands.length === 0) continue;
			cands.sort((a, b) => this.#compare(name, a, b, cores));
			const variable = { v: search.addVar(cands.length), name, cands };
			vars.push(variable);
			byName.set(name, variable);
			cands.forEach((c, i) => position.set(c, i));
		}

		const cache = new Map<string, [Variable, Mask][]>();
		const allowed = (name: string, text: string, constraint: Constraint) => {
			const key = `${name}\0${text}`;
			const hit = cache.get(key);
			if (hit) return hit;
			const masks = new Map<Variable, Mask>();
			const offer = (c: Candidate) => {
				const variable = byName.get(c.name);
				const i = position.get(c);
				if (!variable || i === undefined || !this.#provides(c, name, constraint)) return;
				let mask = masks.get(variable);
				if (!mask) masks.set(variable, (mask = emptyMask(variable.cands.length)));
				setBit(mask, i);
			};
			for (const c of byName.get(name)?.cands ?? []) offer(c);
			for (const c of pool.providers.get(name) ?? []) if (c.name !== name) offer(c);
			const out = [...masks];
			cache.set(key, out);
			return out;
		};

		const unmet = (targets: [Variable, Mask][]): Term[] =>
			targets.map(([x, mask]) => ({ v: x.v, mask: complement(mask, x.cands.length) }));

		for (const [name, raw] of links) {
			const text = this.#selfVersion(this.#root, raw);
			if (
				isPlatformName(name) &&
				!(this.#dynamicPlatform(name) && pool.providers.has(name))
			) {
				continue;
			}
			const constraint = this.#parse(text, `the root package requirement ${name}`);
			if (this.#rootMeets(name, constraint)) continue;
			if (this.#missing(pool, name)) {
				this.#shared.sawMissingPackage = true;
				if (this.#relax.missing) continue;
			}
			search.add(unmet(allowed(name, text, constraint)), {
				kind: 'root',
				name,
				text,
				constraint
			});
		}

		for (const variable of vars) {
			const requires = new Map<
				string,
				{ mask: Mask; by: Candidate; name: string; text: string; constraint: Constraint }
			>();
			const conflicts = new Map<
				string,
				{ mask: Mask; by: Candidate; name: string; text: string; constraint: Constraint }
			>();
			const note = (
				group: typeof requires,
				c: Candidate,
				i: number,
				name: string,
				text: string
			) => {
				const key = `${name}\0${text}`;
				let entry = group.get(key);
				if (!entry) {
					const constraint = this.#parse(text, `${label(c)} link ${name}`);
					entry = {
						mask: emptyMask(variable.cands.length),
						by: c,
						name,
						text,
						constraint
					};
					group.set(key, entry);
				}
				setBit(entry.mask, i);
			};
			variable.cands.forEach((c, i) => {
				const adjust = this.#gateAdjust(c);
				for (const [n, raw] of Object.entries(c.require)) {
					if (this.#staticPlatform(n) || adjust.unparsable.has(`require:${n}`)) continue;
					if (this.#dynamicPlatform(n) && !pool.providers.has(n)) continue;
					if (this.#missing(pool, n)) {
						this.#shared.sawMissingPackage = true;
						if (this.#relax.missing) continue;
					}
					const text = adjust.requires.get(n)?.effective ?? this.#selfVersion(c, raw);
					note(requires, c, i, n, text);
				}
				for (const [n, raw] of Object.entries(c.conflict)) {
					if (isPlatformName(n) || adjust.dropConflicts.has(n)) continue;
					if (adjust.unparsable.has(`conflict:${n}`)) continue;
					note(conflicts, c, i, n, this.#selfVersion(c, raw));
				}
			});
			for (const r of requires.values()) {
				if (this.#rootMeets(r.name, r.constraint)) continue;
				const terms = [
					{ v: variable.v, mask: r.mask },
					...unmet(allowed(r.name, r.text, r.constraint))
				];
				search.add(terms, {
					kind: 'dep',
					by: r.by,
					name: r.name,
					text: r.text,
					constraint: r.constraint
				});
			}
			for (const r of conflicts.values()) {
				for (const [other, mask] of allowed(r.name, r.text, r.constraint)) {
					if (other === variable) continue;
					search.add(
						[
							{ v: variable.v, mask: r.mask },
							{ v: other.v, mask }
						],
						{ kind: 'conflict', by: r.by, name: r.name, text: r.text }
					);
				}
			}
		}

		this.#encodeOwners(search, vars, byName);
		for (const [name, raw] of Object.entries(this.#request.rootConflict ?? {})) {
			if (isPlatformName(name)) continue;
			const text = this.#selfVersion(this.#root, raw);
			const constraint = this.#parse(text, `root conflict ${name}`);
			for (const [other, mask] of allowed(name, text, constraint)) {
				search.add([{ v: other.v, mask }], {
					kind: 'conflict',
					by: undefined,
					name,
					text
				});
			}
		}
		return { search, vars, byName, allowed };
	}

	// only one selected package may be, or replace, a given name
	#encodeOwners(search: Search<Cause>, vars: Variable[], byName: Map<string, Variable>): void {
		const owners = new Map<string, Map<Variable, Mask>>();
		for (const variable of vars) {
			variable.cands.forEach((c, i) => {
				for (const n of Object.keys(c.replace)) {
					if (n === c.name || isPlatformName(n)) continue;
					let map = owners.get(n);
					if (!map) owners.set(n, (map = new Map()));
					let mask = map.get(variable);
					if (!mask) map.set(variable, (mask = emptyMask(variable.cands.length)));
					setBit(mask, i);
				}
			});
		}
		const rootReplaced = Object.keys(this.#request.rootReplace ?? {});
		const names = new Set([...owners.keys(), ...rootReplaced]);
		for (const name of names) {
			const list = [...(owners.get(name) ?? [])];
			const real = byName.get(name);
			if (real) {
				const mask = emptyMask(real.cands.length);
				for (let i = 0; i < real.cands.length; i++) setBit(mask, i);
				list.push([real, mask]);
			}
			const cause: Cause = { kind: 'owner', name };
			if (rootReplaced.includes(name)) {
				for (const [x, mask] of list) search.add([{ v: x.v, mask }], cause);
				continue;
			}
			for (let a = 0; a < list.length; a++) {
				for (let b = a + 1; b < list.length; b++) {
					const [x, mx] = list[a] as [Variable, Mask];
					const [y, my] = list[b] as [Variable, Mask];
					search.add(
						[
							{ v: x.v, mask: mx },
							{ v: y.v, mask: my }
						],
						cause
					);
				}
			}
		}
	}

	// #endregion

	// #region search

	// among versions of a relaxed core name, try first the one that keeps the most declared gates
	#chooser(encoded: Encoded) {
		return (v: number, domain: Mask, current: (u: number) => Mask): number => {
			const variable = encoded.vars[v] as Variable;
			const offered = variable.cands.map((_, i) => i).filter((i) => hasBit(domain, i));
			if (!this.#relax.gates || !CORE_GATE.test(variable.name)) return offered[0] as number;
			const declared: Constraint[] = [];
			for (const other of encoded.vars) {
				const mask = current(other.v);
				if (hasBit(mask, other.cands.length)) continue;
				const left = other.cands.filter((_, i) => hasBit(mask, i));
				if (left.length !== 1) continue;
				const only = left[0] as Candidate;
				const raw = only.require[variable.name];
				const parsed =
					raw === undefined ? undefined : this.#tryParse(this.#selfVersion(only, raw));
				if (parsed) declared.push(parsed);
			}
			let best = offered[0] as number;
			let kept = -1;
			for (const i of offered) {
				const c = variable.cands[i] as Candidate;
				const n = declared.filter((d) => this.#provides(c, variable.name, d)).length;
				if (n > kept) {
					kept = n;
					best = i;
				}
			}
			return best;
		};
	}

	#run(encoded: Encoded) {
		const { search, vars } = encoded;
		const result = search.solve({
			decision: (v) => {
				this.#meter.spend('decisions');
				this.#meter.checkDeadline();
				this.#signal?.throwIfAborted();
				this.stats.decisions++;
				const name = (vars[v] as Variable).name;
				this.#shared.attempts.set(name, (this.#shared.attempts.get(name) ?? 0) + 1);
			},
			conflict: () => {
				this.stats.backtracks++;
				this.#meter.checkDeadline();
				this.#signal?.throwIfAborted();
			},
			choose: this.#chooser(encoded)
		});
		this.stats.memoHits += search.learnedUses;
		this.stats.maxDepth = Math.max(this.stats.maxDepth, search.maxLevel - 1);
		return result;
	}

	// #endregion

	// #region failures

	#causesOf(conflict: Nogood<Cause>): Cause[] {
		const out: Cause[] = [];
		const seen = new Set<Nogood<Cause>>();
		const queue = [conflict];
		while (queue.length > 0) {
			const nogood = queue.shift() as Nogood<Cause>;
			if (seen.has(nogood)) continue;
			seen.add(nogood);
			if (nogood.cause.from) queue.push(...nogood.cause.from);
			else out.push(nogood.cause.input);
		}
		return out;
	}

	/** Names the requirement the failure turns on and explains why nothing meets it. */
	#explain(pool: Pool, encoded: Encoded, conflict: Nogood<Cause>): BuildsmithError {
		const causes = this.#causesOf(conflict);
		type Link = Extract<Cause, { kind: 'root' | 'dep' }>;
		const links = causes.filter((c): c is Link => c.kind === 'root' || c.kind === 'dep');
		const chainOf = (c: Link): string[] => {
			if (c.kind === 'root') {
				const raw = this.#request.require[c.name] ?? this.#request.requireDev?.[c.name];
				return [this.#rootLink(c.name, raw ?? c.text)];
			}
			const raw = c.by.require[c.name];
			const shown = raw === 'self.version' ? `self.version (${c.by.version})` : c.text;
			return [...(pool.chains.get(c.by) ?? []), `${label(c.by)} requires ${c.name} ${shown}`];
		};
		const deepest = (list: Link[]) =>
			[...list].sort((a, b) => chainOf(b).length - chainOf(a).length)[0];
		const empty = links.filter(
			(c) => encoded.allowed(c.name, c.text, c.constraint).length === 0
		);
		let primary = deepest(empty);
		if (!primary) {
			const texts = new Map<string, Set<string>>();
			for (const c of links) {
				let set = texts.get(c.name);
				if (!set) texts.set(c.name, (set = new Set()));
				set.add(c.text);
			}
			const contested = links.filter((c) => (texts.get(c.name) as Set<string>).size > 1);
			primary = deepest(contested.length > 0 ? contested : links);
		}
		if (!primary) {
			const other = causes[0];
			const name = other?.name ?? '';
			return unsatisfiable(
				`Every version of ${name} conflicts with something the root package needs.`,
				name
			);
		}
		const name = primary.name;
		const reqs = [primary, ...links.filter((c) => c !== primary && c.name === name)];
		const lines = [
			this.#explainEmpty(
				pool,
				name,
				reqs.map((r) => ({ ...r, chain: chainOf(r) }))
			)
		];
		const rootText = this.#request.require[name] ?? this.#request.requireDev?.[name];
		if (rootText !== undefined) {
			const text = this.#selfVersion(this.#root, rootText);
			const picked = encoded.allowed(
				name,
				text,
				this.#parse(text, `root requirement ${name}`)
			)[0];
			const only = picked?.[0].cands.find((_, i) => hasBit(picked[1], i));
			for (const r of reqs) {
				if (r.kind !== 'dep' || !only || this.#provides(only, name, r.constraint)) continue;
				lines.push(
					`${label(r.by)} requires ${name} ${r.text}, but ${label(only)} is already selected.`
				);
				break;
			}
		}
		for (const c of causes) {
			if (c.kind === 'conflict') {
				lines.push(
					`${c.by ? label(c.by) : 'The root package'} conflicts with ${c.name} ${c.text}.`
				);
				break;
			}
		}
		for (const c of causes) {
			if (c.kind === 'owner') {
				lines.push(`Only one selected package may provide the name ${c.name}.`);
				break;
			}
		}
		return unsatisfiable(lines.join('\n'), name);
	}

	#classify(pool: Pool, name: string, c: Candidate, unsat: readonly Constraint[]): string {
		const info = this.#info(c);
		if (info.unreadable) return info.unreadable;
		if (!this.#stabilityOk(c, info)) {
			return `is ${info.stability}, below the allowed stability ${this.#flags[c.name] === undefined ? this.#minimum : 'set for this package'}`;
		}
		const platform = this.#platformReason(c);
		if (platform) return platform;
		for (const n of this.#missingProvidable(c)) {
			if (!pool.providers.has(n)) {
				return `requires ${n} ${c.require[n]}, which the target lacks and no known package provides`;
			}
		}
		return unsat.every((r) => this.#provides(c, name, r))
			? 'was ruled out by other requirements'
			: 'does not match';
	}

	#explainEmpty(
		pool: Pool,
		name: string,
		unsat: readonly { text: string; constraint: Constraint; chain: string[] }[]
	): string {
		const lines: string[] = [];
		const first = unsat[0] as { chain: string[] };
		lines.push(`${first.chain.join('; ')}.`);
		for (const r of unsat.slice(1, 4)) lines.push(`Also: ${r.chain.join('; ')}.`);
		const head = this.#locked.get(name);
		const known = new Map<string, Candidate>();
		if (head) known.set(head.version, head);
		for (const c of pool.lists.get(name) ?? [])
			if (!known.has(c.version)) known.set(c.version, c);
		for (const c of pool.providers.get(name) ?? []) known.set(label(c), c);
		const wanted = [...new Set(unsat.map((r) => r.text))].join(' and ');
		if (known.size === 0) {
			lines.push(
				isPlatformName(name)
					? `${name} is not on the target, and no known package provides or replaces it.`
					: `${name} has no version in any repository, and no selected or known package provides or replaces it.`
			);
			return lines.join('\n');
		}
		if (this.#pinned(name)) {
			lines.push(
				`${name} is locked at ${head?.version} and is not in the update list. Add it to the update list to let it move.`
			);
		}
		const all = [...known.values()];
		const constraints = unsat.map((r) => r.constraint);
		const matches = (c: Candidate) => constraints.every((r) => this.#provides(c, name, r));
		const usable = all.filter(matches);
		const others = all.filter((c) => !matches(c));
		const show = (c: Candidate) => {
			const who = c.name === name ? c.version : `${label(c)} (provides ${name})`;
			const reason = this.#classify(pool, name, c, constraints);
			const missed = unsat.find((r) => !this.#provides(c, name, r.constraint));
			return `  ${who}: ${reason === 'does not match' && missed ? `does not match ${missed.text}` : reason}`;
		};
		const listed = (list: Candidate[], cap: number) => {
			for (const c of list.slice(0, cap)) lines.push(show(c));
			if (list.length > cap) lines.push(`  and ${list.length - cap} more`);
		};
		if (usable.length > 0) {
			lines.push(
				`Versions of ${name} that match ${wanted} but cannot be used on this target:`
			);
			listed(usable, 5);
			if (others.length > 0) {
				lines.push(`Other versions of ${name} do not match ${wanted}:`);
				listed(others, 3);
			}
		} else {
			lines.push(`No version of ${name} matches ${wanted} on this target:`);
			listed(others, 3);
		}
		return lines.join('\n');
	}

	// #endregion

	// #region result

	/** Core links and conflicts of the selected packages that the selected core falls outside of. */
	#exceededGates(
		providerOf: (n: string) => Candidate | undefined,
		sels: readonly Candidate[]
	): Relaxation[] {
		if (!this.#relax.gates) return [];
		const out: Relaxation[] = [];
		for (const c of sels) {
			for (const [n, raw] of Object.entries(c.require)) {
				if (!CORE_GATE.test(n)) continue;
				const have = providerOf(n);
				const text = this.#selfVersion(c, raw);
				const parsed = this.#tryParse(text);
				if (!have || !parsed) continue;
				const norm = this.#info(have).norm;
				if (isBranch(norm) || parsed.satisfiedBy(norm)) continue;
				out.push({
					ruleId: 'relax:core-gate',
					package: n,
					requiredBy: label(c),
					original: text,
					effective: `${text} || ~${norm.split('.').slice(0, 2).join('.')}.0`,
					evidence: `the selected ${n} ${have.version} is outside the declared gate`
				});
			}
			for (const [n, raw] of Object.entries(c.conflict)) {
				if (!CORE_GATE.test(n)) continue;
				const have = providerOf(n);
				const parsed = this.#tryParse(this.#selfVersion(c, raw));
				if (!have || !parsed) continue;
				if (parsed.satisfiedBy(this.#info(have).norm)) {
					out.push({
						ruleId: 'relax:core-conflict',
						package: n,
						requiredBy: label(c),
						original: raw,
						effective: '(removed)',
						evidence: `the conflict matches the selected ${n} ${have.version}`
					});
				}
			}
		}
		return out;
	}

	#missingNote(pool: Pool, name: string, text: string, by: Candidate | undefined): Relaxation {
		return {
			ruleId: 'relax:missing-package',
			package: name,
			requiredBy: by ? label(by) : 'root',
			original: text,
			effective: '(dropped)',
			evidence: `${name} ${text} is required by ${by ? label(by) : 'the root package'} but no repository offers it`
		};
	}

	#extensionNote(name: string, text: string, by: Candidate | undefined): Relaxation {
		return {
			ruleId: 'relax:extension',
			package: name,
			requiredBy: by ? label(by) : 'root',
			original: text,
			effective: '(unmet)',
			evidence: `${name} is not provided by the target, required by ${by ? label(by) : 'the root package'}`
		};
	}

	/** The relaxations one selected package needed. */
	#notes(pool: Pool, c: Candidate): Relaxation[] {
		const adjust = this.#gateAdjust(c);
		const out: Relaxation[] = [];
		const note = (
			ruleId: string,
			n: string,
			original: string,
			effective: string,
			why: string
		) =>
			out.push({
				ruleId,
				package: n,
				requiredBy: label(c),
				original,
				effective,
				evidence: why
			});
		for (const [n, raw] of Object.entries(c.conflict)) {
			const dropped = adjust.dropConflicts.get(n);
			if (dropped !== undefined) {
				if (!dropped.post) note(dropped.ruleId, n, raw, '(removed)', dropped.reason);
				continue;
			}
			const bad = adjust.unparsable.get(`conflict:${n}`);
			if (bad !== undefined) note('relax:unparsable', n, raw, '(link dropped)', bad);
		}
		for (const [n, raw] of Object.entries(c.require)) {
			const bad = adjust.unparsable.get(`require:${n}`);
			if (bad !== undefined) {
				note('relax:unparsable', n, raw, '(link dropped)', bad);
				continue;
			}
			const gate = adjust.requires.get(n);
			if (this.#dynamicPlatform(n) && !pool.providers.has(n)) {
				out.push(this.#extensionNote(n, raw, c));
				continue;
			}
			if (gate && !gate.post) {
				note(gate.ruleId, n, this.#selfVersion(c, raw), gate.effective, gate.reason);
			}
			if (this.#relax.missing && this.#missing(pool, n)) {
				out.push(this.#missingNote(pool, n, this.#selfVersion(c, raw), c));
			}
		}
		return out;
	}

	#result(
		pool: Pool,
		encoded: Encoded,
		model: Int32Array,
		links: [string, string][],
		rootNotes: Relaxation[]
	): SolveResult {
		const chosen = new Map<string, Candidate>();
		for (const x of encoded.vars) {
			const i = model[x.v] as number;
			if (i >= 0) chosen.set(x.name, x.cands[i] as Candidate);
		}
		const satisfiers = (name: string, constraint: Constraint): Candidate[] => {
			const offered = [
				chosen.get(name),
				...(pool.providers.get(name) ?? []).filter(
					(c) => c.name !== name && chosen.get(c.name) === c
				)
			];
			return offered.filter(
				(c): c is Candidate => c !== undefined && this.#provides(c, name, constraint)
			);
		};

		interface Selected {
			cand: Candidate;
			chain: string[];
			byRoot: boolean;
			rules: { name: string; rule: Rule }[];
		}
		const selected = new Map<string, Selected>();
		const platformBy = new Map<string, Set<string>>();
		const queue: {
			name: string;
			text: string;
			chain: string[];
			byRoot: boolean;
			rule?: Rule;
		}[] = [];
		const enqueue = (
			name: string,
			text: string,
			chain: string[],
			byRoot: boolean,
			rule?: Rule
		) => {
			queue.push({ name, text, chain, byRoot, ...(rule ? { rule } : {}) });
		};
		for (const [name, raw] of links) {
			if (this.#staticPlatform(name)) continue;
			enqueue(name, this.#selfVersion(this.#root, raw), [this.#rootLink(name, raw)], true);
		}
		for (let head = 0; head < queue.length; head++) {
			const req = queue[head] as (typeof queue)[number];
			const constraint = this.#parse(req.text, req.chain.at(-1) as string);
			if (this.#rootMeets(req.name, constraint)) continue;
			for (const c of satisfiers(req.name, constraint)) {
				if (isPlatformName(req.name)) {
					let names = platformBy.get(c.name);
					if (!names) platformBy.set(c.name, (names = new Set()));
					names.add(req.name);
				}
				const have = selected.get(c.name);
				if (have) {
					if (req.rule) have.rules.push({ name: req.name, rule: req.rule });
					continue;
				}
				selected.set(c.name, {
					cand: c,
					chain: req.chain,
					byRoot: req.byRoot,
					rules: req.rule ? [{ name: req.name, rule: req.rule }] : []
				});
				const adjust = this.#gateAdjust(c);
				for (const [n, raw] of Object.entries(c.require)) {
					if (this.#staticPlatform(n) || adjust.unparsable.has(`require:${n}`)) continue;
					if (this.#dynamicPlatform(n) && !pool.providers.has(n)) continue;
					const declared = this.#selfVersion(c, raw);
					const gate = adjust.requires.get(n);
					const text = gate?.effective ?? declared;
					const shown = raw === 'self.version' ? `self.version (${c.version})` : text;
					enqueue(
						n,
						text,
						[...req.chain, `${label(c)} requires ${n} ${shown}`],
						false,
						gate ? { ruleId: gate.ruleId, original: declared } : undefined
					);
				}
			}
		}

		const sels = [...selected.values()];
		const cands = sels.map((s) => s.cand);
		const providing = (n: string): Candidate[] =>
			cands.filter(
				(c) => c.name === n || c.provide[n] !== undefined || c.replace[n] !== undefined
			);

		const nonDev = new Set<string>();
		const tracked = (n: string) => !this.#staticPlatform(n);
		const walk: Candidate[] = [];
		for (const name of Object.keys(this.#request.require))
			if (tracked(name)) walk.push(...providing(name));
		while (walk.length > 0) {
			const c = walk.pop() as Candidate;
			if (nonDev.has(c.name)) continue;
			nonDev.add(c.name);
			for (const dep of Object.keys(c.require))
				if (tracked(dep)) walk.push(...providing(dep));
		}

		const byName = (a: Candidate, b: Candidate) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

		const aliases: LockAlias[] = [];
		for (const [name, list] of this.#rootAliases) {
			const sel = selected.get(name);
			if (!sel) continue;
			const norm = this.#info(sel.cand).norm;
			for (const a of list) {
				if (a.fromNorm === norm) {
					aliases.push({
						package: name,
						version: norm,
						alias: a.alias,
						aliasNormalized: a.aliasNorm
					});
				}
			}
		}

		const names = Object.keys(STABILITY_LEVEL) as Stability[];
		const unstable: Relaxation[] = sels
			.filter(
				(s) =>
					this.#relax.stable.has(s.cand.name) &&
					STABILITY_LEVEL[this.#info(s.cand).stability] > this.#baseStabilityLevel(s.cand)
			)
			.map((s) => ({
				ruleId: 'relax:stability',
				package: s.cand.name,
				requiredBy: (s.chain.at(-1) ?? 'root').split(' requires ')[0] as string,
				original: `stability ${names.find((n) => STABILITY_LEVEL[n] === this.#baseStabilityLevel(s.cand))}`,
				effective: `${this.#info(s.cand).stability} ${s.cand.version}`,
				evidence: 'no version at the allowed stability fits'
			}));

		const rootMissing = this.#relax.missing
			? links
					.filter(([name]) => this.#missing(pool, name))
					.map(([name, raw]) =>
						this.#missingNote(pool, name, this.#selfVersion(this.#root, raw), undefined)
					)
			: [];
		const relaxations = [
			...rootNotes,
			...rootMissing,
			...cands.flatMap((c) => this.#notes(pool, c)),
			...this.#exceededGates((n) => providing(n)[0], cands),
			...unstable,
			...this.#relax.dropped
		]
			.map((r, i) => [r, i] as const)
			.sort((a, b) => RULE_RANK(a[0].ruleId) - RULE_RANK(b[0].ruleId) || a[1] - b[1])
			.map(([r]) => r);

		const reasonOf = (s: Selected): DecisionReason => {
			const c = s.cand;
			const info = this.#info(c);
			if (
				s.rules.some(
					(r) => !this.#provides(c, r.name, this.#parse(r.rule.original, r.name))
				)
			)
				return 'relaxed';
			if (
				this.#request.preferStable &&
				info.stability === 'stable' &&
				(encoded.byName.get(c.name)?.cands ?? []).some(
					(o) => o !== c && this.#info(o).stability !== 'stable' && this.#newer(o, c)
				)
			) {
				return 'preferred-stable';
			}
			if (this.#locked.get(c.name) === c) return 'locked';
			return s.byRoot ? 'root' : 'required';
		};

		// preferred-stable also covers a minimum stability that let newer unstable versions into the pool
		const unstableNewer = (c: Candidate) =>
			this.#request.preferStable &&
			this.#info(c).stability === 'stable' &&
			(pool.lists.get(c.name) ?? []).some(
				(o) =>
					o !== c &&
					this.#info(o).stability !== 'stable' &&
					this.#stabilityOk(o, this.#info(o)) &&
					this.#newer(o, c)
			);

		return {
			packages: cands.filter((c) => nonDev.has(c.name)).sort(byName),
			packagesDev: cands.filter((c) => !nonDev.has(c.name)).sort(byName),
			aliases,
			decisions: sels.map((s) => {
				const platform = platformBy.get(s.cand.name);
				const why = reasonOf(s);
				return {
					name: s.cand.name,
					version: s.cand.version,
					why: why !== 'relaxed' && unstableNewer(s.cand) ? 'preferred-stable' : why,
					chain: s.chain,
					...(platform ? { satisfiesPlatform: [...platform] } : {})
				};
			}),
			relaxations,
			derived: relaxations.length > 0,
			abandoned: cands
				.filter((c) => c.abandoned)
				.map((c) => ({
					name: c.name,
					version: c.version,
					replacement: typeof c.abandoned === 'string' ? c.abandoned : undefined
				})),
			reused: cands.filter((c) => this.#locked.get(c.name) === c).map((c) => c.name),
			stats: snapshotOf(this.#shared),
			minimumStability: this.#minimum,
			stabilityFlags: this.#flags,
			preferStable: this.#request.preferStable ?? false,
			preferLowest: this.#request.preferLowest ?? false,
			missingPackages: [
				...new Set(
					relaxations
						.filter((r) => r.ruleId === 'relax:missing-package')
						.map((r) => r.package)
				)
			].sort(),
			missingExtensions: [
				...new Set(
					relaxations.filter((r) => r.ruleId === 'relax:extension').map((r) => r.package)
				)
			].sort(),
			warnings: relaxations.map(warningOf)
		};
	}

	// #endregion

	/** Root platform links the target answers. Returns the ones a retry left unmet. */
	#checkRootPlatform(links: [string, string][], pool: Pool): Relaxation[] {
		const out: Relaxation[] = [];
		for (const [name, raw] of links) {
			if (!isPlatformName(name) || name === 'hhvm') continue;
			if (this.#dynamicPlatform(name) && pool.providers.has(name)) continue;
			const text = this.#selfVersion(this.#root, raw);
			const have = this.#platform[name];
			const constraint = this.#parse(text, `root requirement ${name}`);
			if (have === undefined) {
				if (isProvidablePlatformName(name)) {
					this.#shared.sawMissingExtension = true;
					if (this.#relax.extensions) {
						out.push(this.#extensionNote(name, text, undefined));
						continue;
					}
				}
				throw unsatisfiable(`root requires ${name} ${text}, which the target lacks.`);
			}
			if (!this.#platformMeets(name, constraint, have)) {
				throw unsatisfiable(
					`root requires ${name} ${text} but the target provides ${name} ${have}.`
				);
			}
		}
		for (const [name, raw] of Object.entries(this.#request.rootConflict ?? {})) {
			if (!isPlatformName(name)) continue;
			const text = this.#selfVersion(this.#root, raw);
			const have = this.#platform[name];
			if (
				have !== undefined &&
				this.#parse(text, `root conflict ${name}`).satisfiedBy(
					this.#platformVersion(name, have)
				)
			) {
				throw unsatisfiable(
					`root conflicts with ${name} ${text}, and the target provides ${name} ${have}.`
				);
			}
		}
		return out;
	}

	async run(): Promise<SolveResult> {
		try {
			return await this.#solve();
		} catch (error) {
			throw withStats(error, this.#shared);
		}
	}

	async #solve(): Promise<SolveResult> {
		const req = this.#request;
		const links: [string, string][] = [
			...Object.entries(req.require),
			...(req.dev ? Object.entries(req.requireDev ?? {}) : [])
		];
		for (let complete = false; ; complete = true) {
			const pool = await this.#walk(links, complete);
			const rootNotes = this.#checkRootPlatform(links, pool);
			const encoded = this.#encode(pool, links);
			const result = this.#run(encoded);
			if (result.model) {
				return this.#result(pool, encoded, result.model, links, rootNotes);
			}
			// the lock shortcut left versions out, so try again with every one before giving up
			if (!complete && pool.partial.size > 0) continue;
			throw this.#explain(pool, encoded, result.conflict);
		}
	}
}

/**
 * Chooses a package set for the root requirements from the repositories, preferring locked
 * versions that still fit and then the newest ones.
 *
 * The plain solve runs first. Only when it fails does the solver retry with escalating, recorded
 * relaxations, in this order: extensions the target lacks, core and php gates, stability for the
 * failing package, require-dev links, unparsable links, and last of all required names that no
 * repository offers. Each retry adds one to `stats.decisions` and spends one `decisions` unit, and
 * so does each version the search chooses. Metadata is fetched once across retries. A relaxed
 * result has `derived: true`, and every relaxation is in `relaxations` and `warnings`. An
 * unreadable root link is never relaxed.
 *
 * @throws {BuildsmithError} `Unsatisfiable` with `detail.explanation` when no set fits,
 * `UnsupportedFeature` for an unreadable root link or platform version, and `BudgetExhausted`
 * when the decision budget runs out.
 */
export async function solve(request: SolveRequest): Promise<SolveResult> {
	return solveRelaxing(request);
}

type Attempt =
	{ result: SolveResult; fail?: undefined } | { result?: undefined; fail: BuildsmithError };

// the plain solve first, then each relaxation step adds to the one before and stops at the first success
async function solveRelaxing(request: SolveRequest): Promise<SolveResult> {
	const shared = newShared(request.meter.budget.maxConcurrentFetches);
	let first = true;
	const attempt = async (relax: Relax, req: SolveRequest = request): Promise<Attempt> => {
		try {
			if (!first) {
				request.meter.spend('decisions');
				shared.stats.decisions++;
			}
			first = false;
			return { result: await new Solver(req, relax, shared).run() };
		} catch (error) {
			if (error instanceof BuildsmithError && error.code === 'Unsatisfiable')
				return { fail: error };
			throw withStats(error, shared);
		}
	};
	const explain = (e: BuildsmithError) =>
		(e.detail?.explanation as string | undefined) ?? e.message;

	let relax: Relax = NO_RELAX;
	const plain = await attempt(relax);
	if (plain.result) return plain.result;
	const tried: string[] = [];

	if (shared.sawMissingExtension) {
		relax = { ...relax, extensions: true };
		tried.push('missing extensions');
		const unmet = await attempt(relax);
		if (unmet.result) return unmet.result;
	}

	relax = { ...relax, gates: true };
	tried.push('core and php gates');
	let current = await attempt(relax);
	if (current.result) return current.result;

	const stable = new Set<string>();
	const widenStability = async (from: Attempt): Promise<Attempt> => {
		let out = from;
		for (let i = 0; i < 32 && out.fail; i++) {
			const name = out.fail.detail?.failing as string | undefined;
			if (!name || stable.has(name)) break;
			stable.add(name);
			relax = { ...relax, stable: new Set(stable) };
			tried.push(`stability of ${name}`);
			out = await attempt(relax);
		}
		return out;
	};
	current = await widenStability(current);
	if (current.result) return current.result;

	const dev = Object.entries(request.requireDev ?? {});
	if (request.dev && dev.length > 0) {
		const dropped = (list: [string, string][]): Relaxation[] =>
			list.map(([name, text]) => ({
				ruleId: 'relax:dev-link',
				package: name,
				requiredBy: 'root',
				original: text,
				effective: '(dropped)',
				evidence: 'the require-dev link alone made the request unsolvable'
			}));
		const without = (list: [string, string][]): SolveRequest => ({
			...request,
			requireDev: Object.fromEntries(dev.filter((d) => !list.includes(d)))
		});
		tried.push('require-dev links');
		const all = await attempt({ ...relax, dropped: dropped(dev) }, without(dev));
		if (all.result) {
			let drop = [...dev];
			if (dev.length <= 12) {
				for (const entry of dev) {
					const rest = drop.filter((d) => d !== entry);
					const keep = await attempt({ ...relax, dropped: dropped(rest) }, without(rest));
					if (keep.result) drop = rest;
				}
			}
			const final = await attempt({ ...relax, dropped: dropped(drop) }, without(drop));
			if (final.result) return final.result;
		}
	}

	relax = { ...relax, dropUnparsable: true };
	tried.push('unparsable links');
	current = await widenStability(await attempt(relax));
	if (current.result) return current.result;

	if (shared.sawMissingPackage) {
		relax = { ...relax, missing: true };
		tried.push('missing packages');
		current = await widenStability(await attempt(relax));
		if (current.result) return current.result;
	}

	const text = `${explain(plain.fail)}\nRelaxation steps tried and still unsolvable: ${tried.join(', ')}.`;
	throw new BuildsmithError('Unsatisfiable', plain.fail.message, {
		stage: 'resolve',
		remedy: plain.fail.remedy as string,
		detail: {
			...plain.fail.detail,
			explanation: text,
			relaxSteps: tried,
			stats: snapshotOf(shared)
		}
	});
}
