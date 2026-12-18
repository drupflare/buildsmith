/**
 * Composer dependency solver for an unlocked or partly locked request.
 *
 * Selection is greedy with unit propagation: a name whose only remaining candidate is one version
 * gets that version without a decision. Real choices branch in preference order, and a failure
 * returns the set of decisions it depends on so the search jumps back over unrelated decisions.
 * Learned failure combinations are remembered so they are not tried twice.
 * @module
 */
import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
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
 * `relax:core-gate`, `relax:php-gate`, `relax:core-conflict`, `relax:stability`, `relax:dev-link`
 * and `relax:unparsable`.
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
	/** Candidates tried at a branch, plus one per relaxation retry. This matches what the meter counts. */
	decisions: number;
	backtracks: number;
	memoHits: number;
	/** The ten packages with the most candidate attempts, most first. */
	attempts: { name: string; attempts: number }[];
	/** The deepest chain of branch decisions. */
	maxDepth: number;
	/** Candidate versions read from repositories. */
	candidatesLoaded: number;
	/** Wall time from the start of the solve to the result, across relaxation retries. */
	wallMs: number;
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

function pseudoCandidate(
	name: string,
	version: string,
	replace: Record<string, string>,
	provide: Record<string, string>
): Candidate {
	return {
		name,
		version,
		type: 'project',
		require: {},
		autoload: {},
		bin: [],
		extra: {},
		raw: {},
		conflict: {},
		replace,
		provide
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

interface Req {
	name: string;
	constraint: Constraint;
	text: string;
	/** The requiring package, or '' for the root. */
	byName: string;
	chain: string[];
	rule?: { ruleId: string; original: string };
}

interface Sel {
	cand: Candidate;
	why: DecisionReason;
	chain: string[];
	because: ReadonlySet<string>;
	decided: boolean;
	order: number;
	fromLock: boolean;
}

interface Entry {
	pkg: string;
	cand: Candidate;
}

interface ConflictDecl {
	owner: string;
	constraint: Constraint;
	text: string;
}

interface Clash {
	by: string;
	kind: 'selected' | 'owner' | 'conflict';
	culprits: ReadonlySet<string>;
}

interface Domain {
	list: Candidate[];
	culprits: Set<string>;
	extendable: boolean;
}

interface Fail {
	/** The name whose requirement could not be met, when the failure is one empty domain. */
	name?: string;
	culprits: Set<string>;
	explain: () => string;
	tried: string[];
}

type Outcome = { state: State; fail?: undefined } | { state?: undefined; fail: Fail };

const EMPTY: ReadonlySet<string> = new Set();

class State {
	selected = new Map<string, Sel>();
	reqs = new Map<string, Req[]>();
	provided = new Map<string, Entry[]>();
	owners = new Map<string, string>();
	conflicts = new Map<string, ConflictDecl[]>();
	pending = new Set<string>();
	relaxed: Relaxation[] = [];
	order = 0;

	clone(): State {
		const next = new State();
		next.selected = new Map(this.selected);
		next.reqs = new Map(this.reqs);
		next.provided = new Map(this.provided);
		next.owners = new Map(this.owners);
		next.conflicts = new Map(this.conflicts);
		next.pending = new Set(this.pending);
		next.relaxed = this.relaxed;
		next.order = this.order;
		return next;
	}
}

const label = (c: Candidate): string => `${c.name} ${c.version}`;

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

function newShared(): Shared {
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
			wallMs: 0
		},
		attempts: new Map(),
		started: Date.now(),
		sawMissingExtension: false,
		sawMissingPackage: false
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
	readonly #update: Set<string> | undefined;
	readonly #parsed = new Map<string, Constraint | undefined>();
	readonly #infos = new WeakMap<Candidate, Info>();
	readonly #platformReasons = new WeakMap<Candidate, string | null>();
	readonly #loads: Map<string, Promise<Candidate[]>>;
	readonly #consumed = new Set<string>();
	readonly #repoLists = new Map<string, Candidate[]>();
	readonly #providerIndex = new Map<string, Candidate[]>();
	readonly #discovered = new Set<string>();
	readonly #staticCache = new Map<string, Candidate[]>();
	#providerTotal = 0;
	readonly #nogoods = new Map<string, [string, string][][]>();
	#nogoodCount = 0;
	#slots: number;
	readonly #waiters: (() => void)[] = [];

	constructor(request: SolveRequest, relax: Relax = NO_RELAX, shared?: Shared) {
		this.#request = request;
		this.#relax = relax;
		const own = shared ?? newShared();
		this.#shared = own;
		this.stats = own.stats;
		this.#loads = own.loads;
		this.#meter = request.meter;
		this.#signal = request.signal;
		this.#minimum = minimumStabilityOf(request.minimumStability);
		this.#flags =
			request.stabilityFlags ??
			extractStabilityFlags(request.require, request.requireDev ?? {}, this.#minimum);
		this.#platform = { ...request.platform };
		this.#slots = Math.max(1, request.meter.budget.maxConcurrentFetches);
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
					const entry = {
						from,
						alias,
						fromNorm: normalizeVersion(from),
						aliasNorm: normalizeVersion(alias)
					};
					this.#rootAliases.set(name, [...(this.#rootAliases.get(name) ?? []), entry]);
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
			this.#indexProviders(cand);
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

	#stabilityOk(c: Candidate, info: Info): boolean {
		const level = this.#flags[c.name] ?? STABILITY_LEVEL[this.#minimum as Stability];
		return STABILITY_LEVEL[info.stability] <= level || this.#relax.stable.has(c.name);
	}

	#baseStabilityLevel(c: Candidate): number {
		return this.#flags[c.name] ?? STABILITY_LEVEL[this.#minimum as Stability];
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
		if (!link) {
			return false;
		}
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

	/** Whether a known package, or a repository hook, could provide the missing `name`. */
	#canBeProvided(name: string): boolean {
		return (
			this.#providerIndex.has(name) ||
			(this.#request.repositories as readonly SolverRepository[]).some((r) => r.providers)
		);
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

	// #endregion

	// #region repositories

	async #limited<T>(fn: () => Promise<T>): Promise<T> {
		if (this.#slots <= 0) await new Promise<void>((resolve) => this.#waiters.push(resolve));
		this.#slots--;
		try {
			return await fn();
		} finally {
			this.#slots++;
			this.#waiters.shift()?.();
		}
	}

	#load(name: string): Promise<Candidate[]> {
		let pending = this.#loads.get(name);
		if (!pending) {
			pending = this.#limited(() => this.#fetch(name));
			this.#loads.set(name, pending);
		}
		return pending;
	}

	async #fetch(name: string): Promise<Candidate[]> {
		const merged: Candidate[] = [];
		const seen = new Set<string>();
		for (const repo of this.#request.repositories as readonly SolverRepository[]) {
			this.#signal?.throwIfAborted();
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
		return merged;
	}

	#indexProviders(c: Candidate): void {
		for (const name of new Set([...Object.keys(c.provide), ...Object.keys(c.replace)])) {
			if (name === c.name || (isPlatformName(name) && !this.#dynamicPlatform(name))) continue;
			this.#providerTotal++;
			const list = this.#providerIndex.get(name) ?? [];
			list.push(c);
			this.#providerIndex.set(name, list);
		}
	}

	/** Versions of a name from the repositories, indexed for provide and replace on first use. */
	async #repoList(name: string): Promise<Candidate[]> {
		const list = await this.#load(name);
		if (!this.#consumed.has(name)) {
			this.#consumed.add(name);
			this.#repoLists.set(name, list);
			for (const c of list) this.#indexProviders(c);
		}
		return list;
	}

	#prefetch(name: string): void {
		if (isPlatformName(name) || this.#loads.has(name) || this.#locked.has(name)) return;
		if (this.#locked.size > 0 && this.#providerIndex.has(name)) return;
		void this.#load(name).catch(() => undefined);
	}

	async #discoverProviders(name: string): Promise<void> {
		if (this.#discovered.has(name)) return;
		this.#discovered.add(name);
		for (const repo of this.#request.repositories as readonly SolverRepository[]) {
			if (!repo.providers) continue;
			this.stats.metadataRequests++;
			for (const provider of await repo.providers(name, this.#signal))
				await this.#repoList(provider);
		}
	}

	async #isVirtual(name: string): Promise<boolean> {
		if (isPlatformName(name)) return true;
		return !this.#locked.has(name) && (await this.#repoList(name)).length === 0;
	}

	// #endregion

	// #region domains

	#satisfied(state: State, req: Req): boolean {
		for (const e of state.provided.get(req.name) ?? []) {
			if (this.#provides(e.cand, req.name, req.constraint)) return true;
		}
		return false;
	}

	#staticOk(c: Candidate, name: string, unsat: readonly Req[]): boolean {
		const info = this.#info(c);
		if (info.unreadable !== undefined || !this.#stabilityOk(c, info)) return false;
		for (const r of unsat) if (!this.#provides(c, name, r.constraint)) return false;
		if (this.#platformReason(c) !== undefined) return false;
		for (const n of this.#missingProvidable(c)) {
			if (this.#canBeProvided(n)) continue;
			this.#shared.sawMissingExtension = true;
			if (!this.#relax.extensions) return false;
		}
		return true;
	}

	#staticFilter(
		name: string,
		unsat: readonly Req[],
		pool: Candidate[],
		mode: string
	): Candidate[] {
		const providers = this.#providerIndex.get(name)?.length ?? 0;
		const texts = [...new Set(unsat.map((r) => r.text))].sort().join('\0');
		const key = `${name}\0${mode}\0${providers}\0${this.#providerTotal}\0${texts}`;
		const hit = this.#staticCache.get(key);
		if (hit) return hit;
		const out = pool.filter((c) => this.#staticOk(c, name, unsat));
		out.sort((a, b) => this.#compare(name, a, b));
		this.#staticCache.set(key, out);
		return out;
	}

	#compare(name: string, a: Candidate, b: Candidate): number {
		const realA = a.name === name ? 0 : 1;
		const realB = b.name === name ? 0 : 1;
		if (realA !== realB) return realA - realB;
		if (realA === 1 && a.name !== b.name) return a.name < b.name ? -1 : 1;
		const abandonedA = a.abandoned ? 1 : 0;
		const abandonedB = b.abandoned ? 1 : 0;
		if (abandonedA !== abandonedB) return abandonedA - abandonedB;
		const infoA = this.#info(a);
		const infoB = this.#info(b);
		const stableFirst = this.#request.preferStable || this.#relax.stable.has(a.name);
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

	#ownerCulprits(state: State, owner: string): ReadonlySet<string> {
		return owner === '' ? EMPTY : (state.selected.get(owner)?.because ?? EMPTY);
	}

	#reqCulprits(state: State, req: Req): ReadonlySet<string> {
		return this.#ownerCulprits(state, req.byName);
	}

	/** The reason `c` cannot join the current selection, or undefined. */
	#clash(state: State, c: Candidate): Clash | undefined {
		const same = state.selected.get(c.name);
		if (same) return { by: label(same.cand), kind: 'selected', culprits: same.because };
		for (const n of [c.name, ...Object.keys(c.replace)]) {
			const owner = state.owners.get(n);
			if (owner !== undefined && owner !== c.name) {
				return {
					by: owner || 'the root package',
					kind: 'owner',
					culprits: this.#ownerCulprits(state, owner)
				};
			}
		}
		const adjust = this.#gateAdjust(c);
		for (const [n, text] of Object.entries(c.conflict)) {
			if (isPlatformName(n) || adjust.dropConflicts.has(n)) continue;
			const constraint = this.#tryParse(this.#selfVersion(c, text));
			if (!constraint) continue;
			for (const e of state.provided.get(n) ?? []) {
				if (e.pkg !== c.name && this.#provides(e.cand, n, constraint)) {
					return {
						by: e.pkg || 'the root package',
						kind: 'conflict',
						culprits: this.#ownerCulprits(state, e.pkg)
					};
				}
			}
		}
		for (const n of new Set([c.name, ...Object.keys(c.provide), ...Object.keys(c.replace)])) {
			for (const decl of state.conflicts.get(n) ?? []) {
				if (this.#provides(c, n, decl.constraint)) {
					return {
						by: decl.owner || 'the root package',
						kind: 'conflict',
						culprits: this.#ownerCulprits(state, decl.owner)
					};
				}
			}
		}
		return undefined;
	}

	#refine(
		state: State,
		name: string,
		unsat: readonly Req[],
		real: Candidate[],
		mode: string,
		providers = true
	): Domain {
		const pool = providers
			? [...real, ...(this.#providerIndex.get(name) ?? []).filter((c) => c.name !== name)]
			: real;
		const filtered = this.#staticFilter(name, unsat, pool, mode);
		const culprits = new Set<string>();
		for (const r of state.reqs.get(name) ?? [])
			for (const n of this.#reqCulprits(state, r)) culprits.add(n);
		const list: Candidate[] = [];
		for (const c of filtered) {
			const clash = this.#clash(state, c);
			if (clash) for (const n of clash.culprits) culprits.add(n);
			else list.push(c);
		}
		if (this.#relax.gates && CORE_GATE.test(name)) this.#preferDeclaredGates(state, name, list);
		return { list, culprits, extendable: false };
	}

	/** Among versions of a relaxed core name, try first the ones that keep the most declared gates. */
	#preferDeclaredGates(state: State, name: string, list: Candidate[]): void {
		const declared: Constraint[] = [];
		for (const r of state.reqs.get(name) ?? []) {
			const original = r.rule ? this.#tryParse(r.rule.original) : undefined;
			if (original) declared.push(original);
		}
		if (declared.length === 0 || list.length < 2) return;
		const kept = (c: Candidate) => declared.filter((d) => this.#provides(c, name, d)).length;
		const score = new Map(list.map((c) => [c, kept(c)] as const));
		list.sort((a, b) => (score.get(b) as number) - (score.get(a) as number));
	}

	#pinned(name: string): boolean {
		return this.#update !== undefined && this.#locked.has(name) && !this.#update.has(name);
	}

	async #domain(state: State, name: string, unsat: readonly Req[]): Promise<Domain> {
		if (isPlatformName(name)) {
			await this.#discoverProviders(name);
			return this.#refine(state, name, unsat, [], 'platform');
		}
		const head = this.#update?.has(name) ? undefined : this.#locked.get(name);
		if (head && this.#pinned(name)) return this.#refine(state, name, unsat, [head], 'pin');
		if (head) {
			const first = this.#refine(state, name, unsat, [head], 'head');
			if (first.list.length > 0) return { ...first, extendable: true };
		}
		if (!head && this.#locked.size > 0 && !this.#update?.has(name)) {
			const first = this.#refine(state, name, unsat, [], 'providers');
			if (first.list.length > 0) return { ...first, extendable: true };
		}
		const repo = await this.#repoList(name);
		await this.#discoverProviders(name);
		return this.#refine(state, name, unsat, repo, 'repo');
	}

	async #extend(state: State, name: string, unsat: readonly Req[]): Promise<Candidate[]> {
		const head = this.#update?.has(name) ? undefined : this.#locked.get(name);
		const repo = (await this.#repoList(name)).filter((c) => c.version !== head?.version);
		await this.#discoverProviders(name);
		return this.#refine(state, name, unsat, repo, 'rest', false).list;
	}

	// #endregion

	// #region selection

	#addReq(
		state: State,
		name: string,
		text: string,
		byName: string,
		chain: string[],
		rule?: Req['rule']
	): void {
		const constraint = this.#parse(text, `${byName || 'the root package'} requirement ${name}`);
		const req: Req = { name, constraint, text, byName, chain, ...(rule ? { rule } : {}) };
		state.reqs.set(name, [...(state.reqs.get(name) ?? []), req]);
		state.pending.add(name);
		this.#prefetch(name);
	}

	#register(state: State, c: Candidate): void {
		const names = new Set([c.name, ...Object.keys(c.provide), ...Object.keys(c.replace)]);
		for (const n of names) {
			if (n !== c.name && isPlatformName(n) && !this.#dynamicPlatform(n)) continue;
			state.provided.set(n, [...(state.provided.get(n) ?? []), { pkg: c.name, cand: c }]);
		}
		for (const n of [c.name, ...Object.keys(c.replace)]) {
			if (!isPlatformName(n)) state.owners.set(n, c.name);
		}
	}

	#select(
		state: State,
		c: Candidate,
		reqs: readonly Req[],
		because: ReadonlySet<string>,
		decided: boolean,
		list: readonly Candidate[]
	): void {
		const first = reqs[0] as Req;
		const info = this.#info(c);
		const fromLock = this.#locked.get(c.name) === c;
		let why: DecisionReason = first.byName === '' ? 'root' : 'required';
		if (fromLock) why = 'locked';
		if (
			this.#request.preferStable &&
			info.stability === 'stable' &&
			list.some((o) => o !== c && this.#info(o).stability !== 'stable' && this.#newer(o, c))
		) {
			why = 'preferred-stable';
		}
		if (
			reqs.some(
				(r) => r.rule && !this.#provides(c, r.name, this.#parse(r.rule.original, r.name))
			)
		) {
			why = 'relaxed';
		}
		const set = new Set(because);
		if (decided) set.add(c.name);
		const sel: Sel = {
			cand: c,
			why,
			chain: first.chain,
			because: set,
			decided,
			order: state.order++,
			fromLock
		};
		state.selected.set(c.name, sel);
		this.#register(state, c);

		const adjust = this.#gateAdjust(c);
		const note = (
			ruleId: string,
			n: string,
			original: string,
			effective: string,
			why: string
		) => {
			state.relaxed = [
				...state.relaxed,
				{ ruleId, package: n, requiredBy: label(c), original, effective, evidence: why }
			];
		};
		for (const [n, raw] of Object.entries(c.conflict)) {
			const dropped = adjust.dropConflicts.get(n);
			if (dropped !== undefined) {
				if (!dropped.post) note(dropped.ruleId, n, raw, '(removed)', dropped.reason);
				continue;
			}
			if (isPlatformName(n)) continue;
			const bad = adjust.unparsable.get(`conflict:${n}`);
			if (bad !== undefined) {
				note('relax:unparsable', n, raw, '(link dropped)', bad);
				continue;
			}
			const text = this.#selfVersion(c, raw);
			state.conflicts.set(n, [
				...(state.conflicts.get(n) ?? []),
				{ owner: c.name, constraint: this.#parse(text, `${label(c)} conflict ${n}`), text }
			]);
		}

		for (const [n, raw] of Object.entries(c.require)) {
			const bad = adjust.unparsable.get(`require:${n}`);
			if (bad !== undefined) {
				note('relax:unparsable', n, raw, '(link dropped)', bad);
				continue;
			}
			const gate = adjust.requires.get(n);
			const dynamic = this.#dynamicPlatform(n);
			if (dynamic && this.#relax.extensions && !this.#canBeProvided(n)) {
				note(
					'relax:extension',
					n,
					raw,
					'(unmet)',
					`${n} is not provided by the target, required by ${label(c)}`
				);
				continue;
			}
			if (isPlatformName(n) && !dynamic) {
				if (gate && !gate.post) note(gate.ruleId, n, raw, gate.effective, gate.reason);
				continue;
			}
			let text = this.#selfVersion(c, raw);
			let rule: Req['rule'];
			if (gate) {
				if (!gate.post) note(gate.ruleId, n, text, gate.effective, gate.reason);
				rule = { ruleId: gate.ruleId, original: text };
				text = gate.effective;
			}
			this.#addReq(
				state,
				n,
				text,
				c.name,
				[
					...first.chain,
					`${label(c)} requires ${n} ${raw === 'self.version' ? `self.version (${c.version})` : text}`
				],
				rule
			);
		}
	}

	// #endregion

	// #region search

	async #propagate(state: State): Promise<{ fail?: Fail; open: [string, number][] }> {
		for (;;) {
			this.#signal?.throwIfAborted();
			const open: [string, number][] = [];
			const stalled: [string, Domain][] = [];
			let progressed = false;
			for (const name of [...state.pending]) {
				const reqs = state.reqs.get(name) as Req[];
				const unsat = reqs.filter((r) => !this.#satisfied(state, r));
				if (unsat.length === 0) {
					state.pending.delete(name);
					continue;
				}
				const dom = await this.#domain(state, name, unsat);
				if (dom.list.length === 0) {
					// a virtual name with no known provider cannot be met later; failing now keeps the
					// blame on the requirer instead of on every decision made since
					const virtual = await this.#isVirtual(name);
					if (virtual && this.#providerIndex.has(name)) {
						stalled.push([name, dom]);
						continue;
					}
					if (virtual && !isPlatformName(name)) {
						this.#shared.sawMissingPackage = true;
						if (this.#relax.missing) {
							this.#dropMissing(state, name, unsat);
							progressed = true;
							continue;
						}
					}
					return { fail: this.#failEmpty(state, name, unsat, dom), open };
				}
				if (dom.list.length === 1 && !dom.extendable) {
					this.#select(
						state,
						dom.list[0] as Candidate,
						unsat,
						dom.culprits,
						false,
						dom.list
					);
					progressed = true;
					continue;
				}
				open.push([name, dom.list.length + (dom.extendable ? 1 : 0)]);
			}
			if (progressed) continue;
			if (open.length === 0 && stalled.length > 0) {
				const [name, dom] = stalled[0] as [string, Domain];
				return {
					fail: this.#failEmpty(state, name, state.reqs.get(name) as Req[], dom),
					open
				};
			}
			return { open };
		}
	}

	/** Drops every unmet requirement on a name no repository offers, recording each. */
	#dropMissing(state: State, name: string, unsat: readonly Req[]): void {
		const dropped = new Set(unsat);
		for (const r of unsat) {
			const by =
				r.byName === ''
					? 'the root package'
					: state.selected.get(r.byName)
						? label((state.selected.get(r.byName) as Sel).cand)
						: r.byName;
			state.relaxed = [
				...state.relaxed,
				{
					ruleId: 'relax:missing-package',
					package: name,
					requiredBy: r.byName === '' ? 'root' : by,
					original: r.text,
					effective: '(dropped)',
					evidence: `${name} ${r.text} is required by ${by} but no repository offers it`
				}
			];
		}
		state.reqs.set(
			name,
			(state.reqs.get(name) as Req[]).filter((r) => !dropped.has(r))
		);
		state.pending.delete(name);
	}

	async #search(state: State, depth: number): Promise<Outcome> {
		const { fail, open } = await this.#propagate(state);
		if (fail) return { fail };
		if (open.length === 0) return { state };
		let best = open[0] as [string, number];
		for (const entry of open) if (entry[1] < best[1]) best = entry;
		const name = best[0];
		const reqs = state.reqs.get(name) as Req[];
		const unsat = reqs.filter((r) => !this.#satisfied(state, r));
		const dom = await this.#domain(state, name, unsat);
		return this.#decide(state, name, unsat, dom, depth);
	}

	async #decide(
		state: State,
		name: string,
		unsat: readonly Req[],
		dom: Domain,
		depth: number
	): Promise<Outcome> {
		if (depth > this.stats.maxDepth) this.stats.maxDepth = depth;
		const tried: string[] = [];
		const culprits = new Set<string>();
		let last: Fail | undefined;

		const run = async (list: Candidate[]): Promise<Outcome | undefined> => {
			for (const c of list) {
				const dead = this.#deadOnArrival(state, c);
				if (dead) {
					for (const n of dead.culprits) if (n !== c.name) culprits.add(n);
					last = {
						name: c.name,
						culprits: new Set(dead.culprits),
						explain: () => dead.why,
						tried: []
					};
					continue;
				}
				this.#meter.spend('decisions');
				this.#meter.checkDeadline();
				this.#signal?.throwIfAborted();
				this.stats.decisions++;
				this.#shared.attempts.set(c.name, (this.#shared.attempts.get(c.name) ?? 0) + 1);
				tried.push(c.version);
				const hit = this.#memoHit(state, c);
				if (hit) {
					this.stats.memoHits++;
					for (const n of hit) if (n !== c.name) culprits.add(n);
					continue;
				}
				const child = state.clone();
				this.#select(child, c, unsat, dom.culprits, true, list);
				const out = await this.#search(child, depth + 1);
				if (out.state) return out;
				if (!out.fail.culprits.has(c.name)) return out;
				this.stats.backtracks++;
				this.#learn(child, out.fail.culprits);
				for (const n of out.fail.culprits) if (n !== c.name) culprits.add(n);
				last = out.fail;
			}
			return undefined;
		};

		let out = await run(dom.list);
		if (out) return out;
		if (dom.extendable) {
			out = await run(await this.#extend(state, name, unsat));
			if (out) return out;
		}
		for (const n of dom.culprits) culprits.add(n);
		const previous = last;
		return {
			fail: {
				...(previous?.name ? { name: previous.name } : {}),
				culprits,
				explain:
					previous?.explain ??
					(() =>
						`Every version of ${name} conflicts with an earlier choice or a remembered failure.`),
				tried: [...(previous?.tried ?? []), `${name}: ${tried.join(', ')}`]
			}
		};
	}

	/** A candidate that needs a different version of a package already selected is not worth a branch. */
	#deadOnArrival(
		state: State,
		c: Candidate
	): { culprits: ReadonlySet<string>; why: string } | undefined {
		const adjust = this.#gateAdjust(c);
		for (const [n, raw] of Object.entries(c.require)) {
			const sel = state.selected.get(n);
			if (!sel || adjust.unparsable.has(`require:${n}`)) continue;
			const text = adjust.requires.get(n)?.effective ?? this.#selfVersion(c, raw);
			const constraint = this.#tryParse(text);
			if (constraint && !this.#provides(sel.cand, n, constraint)) {
				return {
					culprits: sel.because,
					why: `${label(c)} requires ${n} ${text}, but ${label(sel.cand)} is already selected.`
				};
			}
		}
		return undefined;
	}

	#memoHit(state: State, c: Candidate): string[] | undefined {
		const list = this.#nogoods.get(`${c.name}@${c.version}`);
		if (!list) return undefined;
		for (const ng of list) {
			const holds = ng.every(([n, v]) =>
				n === c.name ? v === c.version : state.selected.get(n)?.cand.version === v
			);
			if (holds) return ng.map(([n]) => n);
		}
		return undefined;
	}

	#learn(child: State, culprits: ReadonlySet<string>): void {
		if (culprits.size > 12 || this.#nogoodCount >= 5000) return;
		const ng: [string, string][] = [];
		for (const n of culprits) {
			const sel = child.selected.get(n);
			if (!sel || !sel.decided) return;
			ng.push([n, sel.cand.version]);
		}
		this.#nogoodCount++;
		for (const [n, v] of ng) {
			const key = `${n}@${v}`;
			this.#nogoods.set(key, [...(this.#nogoods.get(key) ?? []), ng]);
		}
	}

	// #endregion

	// #region failures

	#failEmpty(state: State, name: string, unsat: readonly Req[], dom: Domain): Fail {
		return {
			name,
			culprits: new Set(dom.culprits),
			explain: () => this.#explainEmpty(state, name, unsat),
			tried: []
		};
	}

	#classify(state: State, name: string, c: Candidate, unsat: readonly Req[]): string {
		const info = this.#info(c);
		if (info.unreadable) return info.unreadable;
		if (!this.#stabilityOk(c, info)) {
			return `is ${info.stability}, below the allowed stability ${this.#flags[c.name] === undefined ? this.#minimum : 'set for this package'}`;
		}
		for (const r of unsat) {
			if (!this.#provides(c, name, r.constraint)) return `does not match ${r.text}`;
		}
		const platform = this.#platformReason(c);
		if (platform) return platform;
		for (const n of this.#missingProvidable(c)) {
			if (!this.#canBeProvided(n)) {
				return `requires ${n} ${c.require[n]}, which the target lacks and no known package provides`;
			}
		}
		const clash = this.#clash(state, c);
		if (clash) {
			return clash.kind === 'selected'
				? `another version is already selected (${clash.by})`
				: clash.kind === 'owner'
					? `its name is owned by ${clash.by}`
					: `conflicts with ${clash.by}`;
		}
		return 'was not usable';
	}

	#explainEmpty(state: State, name: string, unsat: readonly Req[]): string {
		const lines: string[] = [];
		const first = unsat[0] as Req;
		lines.push(`${first.chain.join('; ')}.`);
		for (const r of unsat.slice(1, 4)) lines.push(`Also: ${r.chain.join('; ')}.`);
		const head = this.#locked.get(name);
		const pool = new Map<string, Candidate>();
		if (head) pool.set(head.version, head);
		for (const c of this.#repoLists.get(name) ?? [])
			if (!pool.has(c.version)) pool.set(c.version, c);
		for (const c of this.#providerIndex.get(name) ?? []) pool.set(`${c.name} ${c.version}`, c);
		const wanted = [...new Set(unsat.map((r) => r.text))].join(' and ');
		if (pool.size === 0) {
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
		const all = [...pool.values()];
		const matches = (c: Candidate) => unsat.every((r) => this.#provides(c, name, r.constraint));
		const usable = all.filter(matches);
		const others = all.filter((c) => !matches(c));
		const show = (c: Candidate) => {
			const who = c.name === name ? c.version : `${label(c)} (provides ${name})`;
			return `  ${who}: ${this.#classify(state, name, c, unsat)}`;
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

	/** Core links and conflicts of the selected packages that the selected core falls outside of. */
	#exceededGates(state: State, sels: readonly Sel[]): Relaxation[] {
		if (!this.#relax.gates) return [];
		const out: Relaxation[] = [];
		const providerOf = (n: string): Candidate | undefined => {
			for (const e of state.provided.get(n) ?? []) if (e.pkg !== '') return e.cand;
			return undefined;
		};
		for (const sel of sels) {
			const c = sel.cand;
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

	#snapshot(): SolveStats {
		return snapshotOf(this.#shared);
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
		const root = new State();
		const rootCand = pseudoCandidate(
			'',
			req.rootVersion ?? ROOT_DEFAULT_VERSION,
			req.rootReplace ?? {},
			req.rootProvide ?? {}
		);
		const rootNote =
			req.rootVersion === undefined
				? `${ROOT_DEFAULT_VERSION}, the default for a root package without a version`
				: req.rootVersion;
		const rootChain = (name: string, text: string) => [
			`root requires ${name} ${text === 'self.version' ? `self.version (${rootNote})` : text}`
		];
		this.#register(root, rootCand);
		for (const n of Object.keys(req.rootReplace ?? {})) root.owners.set(n, '');
		for (const [n, raw] of Object.entries(req.rootConflict ?? {})) {
			if (isPlatformName(n)) continue;
			const text = this.#selfVersion(rootCand, raw);
			root.conflicts.set(n, [
				...(root.conflicts.get(n) ?? []),
				{ owner: '', constraint: this.#parse(text, `root conflict ${n}`), text }
			]);
		}

		const links: [string, string][] = [
			...Object.entries(req.require),
			...(req.dev ? Object.entries(req.requireDev ?? {}) : [])
		];
		for (const [name, raw] of links) {
			const text = this.#selfVersion(rootCand, raw);
			if (
				isPlatformName(name) &&
				!(this.#dynamicPlatform(name) && this.#canBeProvided(name))
			) {
				this.#checkRootPlatform(name, text, root);
				continue;
			}
			this.#addReq(root, name, text, '', rootChain(name, raw));
		}
		for (const [name, raw] of Object.entries(req.rootConflict ?? {})) {
			if (!isPlatformName(name)) continue;
			const text = this.#selfVersion(rootCand, raw);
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

		for (const [name] of links) {
			if (!isPlatformName(name) && !this.#locked.has(name)) await this.#repoList(name);
		}

		const outcome = await this.#search(root, 0);
		if (!outcome.state) {
			const fail = outcome.fail;
			const tried = fail.tried.length > 0 ? `\nTried: ${fail.tried.join('; ')}` : '';
			throw unsatisfiable(fail.explain() + tried, fail.name);
		}
		return this.#result(outcome.state);
	}

	#checkRootPlatform(name: string, text: string, root: State): void {
		if (name === 'hhvm') return;
		const have = this.#platform[name];
		const constraint = this.#parse(text, `root requirement ${name}`);
		if (have === undefined) {
			if (isProvidablePlatformName(name)) {
				this.#shared.sawMissingExtension = true;
				if (this.#relax.extensions) {
					root.relaxed = [
						...root.relaxed,
						{
							ruleId: 'relax:extension',
							package: name,
							requiredBy: 'root',
							original: text,
							effective: '(unmet)',
							evidence: `${name} is not provided by the target, required by the root package`
						}
					];
					return;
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

	#result(state: State): SolveResult {
		const sels = [...state.selected.values()].sort((a, b) => a.order - b.order);

		const byName = (name: string): string[] =>
			(state.provided.get(name) ?? []).map((e) => e.pkg).filter((p) => p !== '');
		const nonDev = new Set<string>();
		const queue: string[] = [];
		const tracked = (name: string) => !isPlatformName(name) || this.#dynamicPlatform(name);
		for (const [name] of Object.entries(this.#request.require)) {
			if (tracked(name)) queue.push(...byName(name));
		}
		while (queue.length > 0) {
			const pkg = queue.pop() as string;
			if (nonDev.has(pkg)) continue;
			nonDev.add(pkg);
			const sel = state.selected.get(pkg) as Sel;
			for (const dep of Object.keys(sel.cand.require)) {
				if (tracked(dep)) queue.push(...byName(dep));
			}
		}

		const byOrder = (a: Candidate, b: Candidate) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
		const packages = sels
			.filter((s) => nonDev.has(s.cand.name))
			.map((s) => s.cand)
			.sort(byOrder);
		const packagesDev = sels
			.filter((s) => !nonDev.has(s.cand.name))
			.map((s) => s.cand)
			.sort(byOrder);

		const aliases: LockAlias[] = [];
		for (const [name, list] of this.#rootAliases) {
			const sel = state.selected.get(name);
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
				(sel) =>
					this.#relax.stable.has(sel.cand.name) &&
					STABILITY_LEVEL[this.#info(sel.cand).stability] >
						this.#baseStabilityLevel(sel.cand)
			)
			.map((sel) => ({
				ruleId: 'relax:stability',
				package: sel.cand.name,
				requiredBy: (sel.chain.at(-1) ?? 'root').split(' requires ')[0] as string,
				original: `stability ${names.find((n) => STABILITY_LEVEL[n] === this.#baseStabilityLevel(sel.cand))}`,
				effective: `${this.#info(sel.cand).stability} ${sel.cand.version}`,
				evidence: 'no version at the allowed stability fits'
			}));
		const relaxations = [
			...state.relaxed,
			...this.#exceededGates(state, sels),
			...unstable,
			...this.#relax.dropped
		]
			.map((r, i) => [r, i] as const)
			.sort((a, b) => RULE_RANK(a[0].ruleId) - RULE_RANK(b[0].ruleId) || a[1] - b[1])
			.map(([r]) => r);

		return {
			packages,
			packagesDev,
			aliases,
			decisions: sels.map((s) => {
				const satisfiesPlatform = [...state.reqs.keys()].filter(
					(n) =>
						isPlatformName(n) &&
						(state.provided.get(n) ?? []).some((e) => e.pkg === s.cand.name)
				);
				return {
					name: s.cand.name,
					version: s.cand.version,
					why: s.why,
					chain: s.chain,
					...(satisfiesPlatform.length > 0 ? { satisfiesPlatform } : {})
				};
			}),
			relaxations,
			derived: relaxations.length > 0,
			abandoned: sels
				.filter((s) => s.cand.abandoned)
				.map((s) => ({
					name: s.cand.name,
					version: s.cand.version,
					replacement: typeof s.cand.abandoned === 'string' ? s.cand.abandoned : undefined
				})),
			reused: sels.filter((s) => s.fromLock).map((s) => s.cand.name),
			stats: this.#snapshot(),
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
}

/**
 * Chooses a package set for the root requirements from the repositories, preferring locked
 * versions that still fit. Selection is greedy with propagation and a bounded, memoized backtrack.
 *
 * The plain solve runs first. Only when it fails does the solver retry with escalating, recorded
 * relaxations, in this order: extensions the target lacks, core and php gates, stability for the
 * failing package, require-dev links, unparsable links, and last of all required names that no
 * repository offers. Each retry adds one to `stats.decisions` and spends one `decisions` unit, and
 * so does each candidate tried at a branch. A relaxed result has `derived: true`, and every
 * relaxation is in `relaxations` and `warnings`. An unreadable root link is never relaxed.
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
	const shared = newShared();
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
		for (let i = 0; i < 8 && out.fail; i++) {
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
