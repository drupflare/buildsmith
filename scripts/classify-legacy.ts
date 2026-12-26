import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
	compositeRepository,
	contentHash,
	describeSkips,
	guardedFetch,
	installLock,
	lockedPackages,
	mergeIncludes,
	parseLock,
	readMergePlugin,
	repositoriesWithWarnings,
	solve,
	type Candidate,
	type ParsedLock,
	type Repository,
	type RepositoryEntry,
	type SkippedRepository,
	type SolveRequest,
	type SolveResult,
	type SolveStats,
	type SolverRepository,
	type VcsWarning
} from '../src/composer';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import { BuildsmithError, isBuildsmithError } from '../src/core/errors';
import type { Policy } from '../src/core/types';
import { fetchTree } from '../src/git/fetch';
import { publicHttpsRemote } from '../src/git/transport/http';
import { createMemoryHost } from '../src/hosts/memory';
import { makePlan, resolveMake } from '../src/make';
import { readBytes } from '../src/storage/cas';
import { Vfs } from '../src/storage/vfs';

type Json = Record<string, unknown>;

/**
 * The platform a Drupflare site provides: the Worker's `DEFAULT_PLATFORM` (native extensions,
 * the iconv polyfill and the stand-ins it installs at boot) plus gd, which tinyimg supplies.
 * composer-plugin-api is the version Buildsmith's installer reads.
 */
export const TARGET_PLATFORM: Record<string, string> = {
	php: '8.5.12',
	'composer-runtime-api': '2.2.2',
	'composer-plugin-api': '2.6.0',
	'ext-core': '8.5.12',
	'ext-date': '8.5.12',
	'ext-lexbor': '8.5.12',
	'ext-pcre': '8.5.12',
	'ext-zlib': '8.5.12',
	'ext-cfwpark': '8.5.12',
	'ext-ctype': '8.5.12',
	'ext-uri': '8.5.12',
	'ext-json': '8.5.12',
	'ext-filter': '8.5.12',
	'ext-gd': '8.5.12',
	'ext-hash': '8.5.12',
	'ext-spl': '8.5.12',
	'ext-mbstring': '8.5.12',
	'ext-zend-opcache': '8.5.12',
	'ext-session': '8.5.12',
	'ext-standard': '8.5.12',
	'ext-pdo': '8.5.12',
	'ext-pib': '8.5.12',
	'ext-random': '8.5.12',
	'ext-reflection': '8.5.12',
	'ext-libxml': '8.5.12',
	'ext-simplexml': '8.5.12',
	'ext-tokenizer': '8.5.12',
	'ext-dom': '8.5.12',
	'ext-vrzno': '8.5.12',
	'ext-xml': '8.5.12',
	'ext-yaml': '8.5.12',
	'ext-iconv': '8.5.12',
	'ext-curl': '8.5.12',
	'ext-openssl': '8.5.12',
	'ext-zip': '8.5.12',
	'ext-exif': '8.5.12',
	'ext-fileinfo': '8.5.12',
	'ext-xmlwriter': '8.5.12',
	'ext-sodium': '8.5.12',
	'ext-mysqli': '8.5.12'
};

/** Repositories whose versions count as Packagist for the non-Packagist tally. */
const PACKAGIST_URLS = new Set(['https://repo.packagist.org', 'https://packages.drupal.org/8']);

/** A class from the composer solve or lock replay, or a fetch or make refusal. */
export type Verdict =
	| 'solved'
	| 'solved-from-lock'
	| 'unsolvable'
	| 'unsupported'
	| 'refused'
	| 'budget-exhausted'
	| 'network-error'
	| 'unpinned'
	| 'planned';

/**
 * Inputs for one composer classification. `buildRepositories` returns the repositories the solve
 * reads and the ones the reader skipped by type. It may throw for a refused repository.
 */
export interface ComposerInput {
	id: string;
	composerJson: Json;
	/** The composer.lock text, when the fixture has one. */
	lockText?: string;
	platform: Readonly<Record<string, string>>;
	/** Builds the repositories a composer.json names. Called again with the merged file when a merge-plugin include adds some. */
	buildRepositories: (composerJson: Json) => {
		repositories: RepositoryEntry[];
		skipped: SkippedRepository[];
		readonly warnings?: readonly VcsWarning[];
	};
	meter: BudgetMeter;
	/** Reads the JSON files of the solved packages, for the merge-plugin includes. Omit to skip merging. */
	readIncludes?: (lock: ParsedLock) => Promise<Map<string, string>>;
	/** Adds a second solve with `require-dev`. Default false. */
	requireDev?: boolean;
}

/** One merge-plugin round: the includes read, the merged file and what each re-solve found. */
export interface MergeRecord {
	passes: number;
	merged: string[];
	solves: SolveCounters[];
	/** Set when reading the includes failed; the row's verdict is that failure. */
	error?: string;
}

/** The solver counters the table shows, with the three packages tried most. */
export interface SolveCounters {
	decisions: number;
	backtracks: number;
	metadataRequests: number;
	wallMs: number;
	attempts: { name: string; attempts: number }[];
}

/** The result of replaying a composer.lock as a plan. Nothing is downloaded. */
export interface LockResult {
	class: Verdict;
	packages?: number;
	dists?: number;
	/** Count of dist archives per host. */
	hosts?: Record<string, number>;
	skipped?: number;
	contentHashMatches?: boolean;
	message?: string;
}

/** One solve of `require` or of `require` plus `require-dev`. */
export interface SolveOutcome {
	class: Verdict;
	packages?: number;
	/** Selected dev packages, from the solve's `packagesDev`. */
	devPackages?: number;
	/** Selected packages whose repository is not Packagist or packages.drupal.org. */
	fromOtherRepositories?: number;
	/** One line per relaxation the solver applied, starting with its rule id. */
	relaxations?: string[];
	stats?: SolveCounters;
	/** Extensions the target lacks that a selected package requires. */
	missingExtensions?: string[];
	/** The version the root `drupal/core` resolved to, when the solve selected it. */
	coreVersion?: string;
	explanation?: string;
	message?: string;
}

/**
 * One composer classification. The top-level solve is `require` only. `class` is `solved-from-lock`
 * when a lock replays, and `solveClass` keeps the solve's own verdict then.
 */
export interface ComposerResult extends SolveOutcome {
	id: string;
	kind: 'composer';
	solveClass?: Verdict;
	/** Repositories the reader skipped by type. The solve still ran without them. */
	skipped: SkippedRepository[];
	/** vcs reader warnings: JSON repairs and reads skipped. Read after the solves. */
	vcsWarnings?: readonly VcsWarning[];
	/** The second solve, with `require-dev` included. Present only with `requireDev`. */
	requireDev?: SolveOutcome;
	/** The merge-plugin rounds, when the composer.json includes files. */
	merge?: MergeRecord;
	lock?: LockResult;
}

/** Inputs for one make classification. `read` takes a root-relative path or an https URL. */
export interface MakeInput {
	id: string;
	entry: string;
	read(path: string): Promise<string>;
}

/** One make classification: the plan's counts, or the first refusal. */
export interface MakeResult {
	id: string;
	kind: 'make';
	class: Verdict;
	files?: string[];
	projects?: number;
	libraries?: number;
	patches?: number;
	unpinned?: string[];
	unresolved?: string[];
	gitOutsideRegistry?: string[];
	/** Counts of the reader's and plan's warnings by action. */
	warnings?: Record<'repaired' | 'skipped' | 'kept', number>;
	message?: string;
}

/** Maps a thrown error to a verdict. A plain Error is a bug and is rethrown by the callers. */
function verdictOf(error: unknown): { class: Verdict; message: string } {
	if (!isBuildsmithError(error)) throw error;
	const message = error.message;
	switch (error.code) {
		case 'UnsupportedFeature':
			return { class: 'unsupported', message };
		case 'PolicyDenied':
			return { class: 'refused', message };
		case 'BudgetExhausted':
			return { class: 'budget-exhausted', message };
		case 'NetworkFailure':
		case 'AuthRequired':
			return { class: 'network-error', message };
		default:
			return { class: 'refused', message };
	}
}

/** Wraps a repository to record which repository first offered each name and version. */
function recording(repo: Repository, seen: Map<string, string>): SolverRepository {
	const hook = (repo as SolverRepository).providers;
	return {
		name: repo.name,
		async versions(name, signal) {
			const list = await repo.versions(name, signal);
			for (const c of list ?? []) {
				const key = `${c.name} ${c.version}`;
				if (!seen.has(key)) seen.set(key, repo.name);
			}
			return list;
		},
		...(hook
			? { providers: (name: string, signal?: AbortSignal) => hook.call(repo, name, signal) }
			: {})
	};
}

function replayLock(lockText: string, composerJson: Json): LockResult {
	let lock: ReturnType<typeof parseLock>;
	try {
		lock = parseLock(lockText);
	} catch (error) {
		const verdict = verdictOf(error);
		return { class: verdict.class, message: verdict.message };
	}
	const hosts: Record<string, number> = {};
	let dists = 0;
	for (const pkg of lockedPackages(lock)) {
		if (!pkg.dist) continue;
		dists++;
		const host = new URL(pkg.dist.url).host;
		hosts[host] = (hosts[host] ?? 0) + 1;
	}
	return {
		class: 'solved-from-lock',
		packages: lockedPackages(lock).length,
		dists,
		hosts,
		skipped: describeSkips(lock).length,
		contentHashMatches: lock.contentHash === contentHash(composerJson)
	};
}

function countersOf(stats: SolveStats): SolveCounters {
	const { decisions, backtracks, metadataRequests, wallMs, attempts } = stats;
	return { decisions, backtracks, metadataRequests, wallMs, attempts: attempts.slice(0, 3) };
}

/** The counters a budget stop carries in its error. An unsolvable set carries none. */
function statsOf(error: unknown): SolveCounters | undefined {
	const raw = isBuildsmithError(error) ? error.detail?.stats : undefined;
	return raw ? countersOf(raw as SolveStats) : undefined;
}

/** The root fields of composer.json the solver reads: replace, provide and version. */
function rootOf(
	cj: Json
): Partial<Pick<SolveRequest, 'rootReplace' | 'rootProvide' | 'rootVersion'>> {
	return {
		...(cj.replace ? { rootReplace: cj.replace as Record<string, string> } : {}),
		...(cj.provide ? { rootProvide: cj.provide as Record<string, string> } : {}),
		...(typeof cj.version === 'string' ? { rootVersion: cj.version } : {})
	};
}

/** One solve over the built repositories, with or without `require-dev`. */
async function solveSet(
	input: ComposerInput,
	cj: Json,
	repository: Repository,
	seen: Map<string, string>,
	dev: boolean,
	capture: { solved?: SolveResult } = {}
): Promise<SolveOutcome> {
	const { meter } = input;
	try {
		const solved = await solve({
			require: (cj.require as Record<string, string> | undefined) ?? {},
			...(dev
				? { requireDev: (cj['require-dev'] as Record<string, string> | undefined) ?? {} }
				: {}),
			dev,
			repositories: [repository],
			platform: input.platform,
			minimumStability: cj['minimum-stability'] as string | undefined,
			...rootOf(cj),
			meter
		});
		capture.solved = solved;
		let other = 0;
		for (const pkg of [...solved.packages, ...solved.packagesDev]) {
			const source = seen.get(`${pkg.name} ${pkg.version}`) ?? '';
			if (!PACKAGIST_URLS.has(source)) other++;
		}
		const core = solved.packages.find((pkg) => pkg.name === 'drupal/core')?.version;
		return {
			class: 'solved',
			packages: solved.packages.length,
			devPackages: solved.packagesDev.length,
			fromOtherRepositories: other,
			...(solved.warnings.length > 0 ? { relaxations: solved.warnings } : {}),
			...(core ? { coreVersion: core } : {}),
			stats: countersOf(solved.stats),
			missingExtensions: solved.missingExtensions
		};
	} catch (error) {
		if (isBuildsmithError(error, 'Unsatisfiable')) {
			const explanation = String(error.detail?.explanation ?? error.message);
			const stats = statsOf(error);
			return {
				class: 'unsolvable',
				explanation,
				message: error.message,
				...(stats ? { stats } : {})
			};
		}
		const stats = statsOf(error);
		return { ...verdictOf(error), ...(stats ? { stats } : {}) };
	}
}

/**
 * Classifies one composer.json, and its composer.lock when given, from the declared inputs. The
 * solve runs against `platform` with the project's own minimum-stability: `require` alone, then
 * again over the merged file when merge-plugin includes add to it, and with `require-dev` only
 * when `requireDev` is set. A skipped repository is reported and the solve goes on without it. Throws
 * only for a bug; every refusal, budget stop and unsolvable set comes back as a verdict.
 */
export async function classifyComposer(input: ComposerInput): Promise<ComposerResult> {
	const withLock = (r: ComposerResult): ComposerResult => {
		if (input.lockText === undefined) return r;
		const lock = replayLock(input.lockText, input.composerJson);
		return {
			...r,
			solveClass: r.class,
			lock,
			...(lock.class === 'solved-from-lock' ? { class: 'solved-from-lock' as Verdict } : {})
		};
	};
	let first: Attempt;
	try {
		first = await attemptOf(input, input.composerJson, false);
	} catch (error) {
		return withLock({ id: input.id, kind: 'composer', skipped: [], ...verdictOf(error) });
	}

	let root = input.composerJson;
	let current = first;
	let merge: MergeRecord | undefined;
	if (input.readIncludes && first.solved && readMergePlugin(root) !== undefined) {
		merge = { passes: 0, merged: [], solves: first.outcome.stats ? [first.outcome.stats] : [] };
		for (let pass = 1; pass <= MERGE_PASSES; pass++) {
			let next: ReturnType<typeof mergeIncludes>;
			try {
				const files = await input.readIncludes(lockOf(current.solved!, input.platform));
				next = mergeIncludes(input.composerJson, files);
			} catch (error) {
				merge.error = error instanceof Error ? error.message : String(error);
				current = { ...current, outcome: verdictOf(error), solved: undefined };
				break;
			}
			merge.passes = pass;
			merge.merged = next.merged;
			if (JSON.stringify(next.composerJson) === JSON.stringify(root)) break;
			root = next.composerJson;
			try {
				current = await attemptOf(input, root, false);
			} catch (error) {
				current = { ...current, outcome: verdictOf(error), solved: undefined };
				break;
			}
			if (current.outcome.stats) merge.solves.push(current.outcome.stats);
			if (!current.solved) break;
		}
	}

	const requireDev = input.requireDev
		? await solveSet(input, root, current.repository, current.seen, true)
		: undefined;
	return withLock({
		id: input.id,
		kind: 'composer',
		...current.outcome,
		skipped: current.built.skipped,
		vcsWarnings: current.built.warnings ?? [],
		...(requireDev ? { requireDev } : {}),
		...(merge ? { merge } : {})
	});
}

const MERGE_PASSES = 3;

/** One build of the repositories and one solve over them, with the solved set when it succeeded. */
interface Attempt {
	outcome: SolveOutcome;
	solved?: SolveResult;
	built: Built;
	repository: Repository;
	seen: Map<string, string>;
}

/** Builds the repositories for `cj` and solves `require` (plus `require-dev` when `dev`) over them. */
async function attemptOf(input: ComposerInput, cj: Json, dev: boolean): Promise<Attempt> {
	const built = input.buildRepositories(cj);
	const seen = new Map<string, string>();
	const repository = compositeRepository(
		built.repositories.map((entry) => ({
			...entry,
			repository: recording(entry.repository, seen)
		}))
	);
	const capture: { solved?: SolveResult } = {};
	const outcome = await solveSet(input, cj, repository, seen, dev, capture);
	return { outcome, solved: capture.solved, built, repository, seen };
}

/** The lock a solved set makes, so its packages can be installed to read their files. */
function lockOf(solved: SolveResult, platform: Readonly<Record<string, string>>): ParsedLock {
	return {
		contentHash: '',
		minimumStability: solved.minimumStability,
		preferStable: true,
		platform: { ...platform },
		platformDev: {},
		stabilityFlags: {},
		packages: solved.packages,
		packagesDev: solved.packagesDev,
		aliases: solved.aliases
	};
}

/** The JSON files of an install of `lock`, by tree path. Packages are downloaded; nothing is written. */
async function jsonFilesOf(
	host: ReturnType<typeof createMemoryHost>,
	meter: BudgetMeter,
	composerJson: Json,
	lock: ParsedLock
): Promise<Map<string, string>> {
	const policy: Policy = {
		lock: 'frozen',
		objective: 'latency',
		compression: { mode: 'auto' },
		trustScope: 'classify',
		budget: meter.budget
	};
	const install = await installLock({ lock, composerJson, host, meter, policy });
	const vfs = new Vfs(install.manifest, host.blobs);
	const files = new Map<string, string>();
	for (const path of vfs.list('')) {
		if (!path.endsWith('.json')) continue;
		const text = await vfs.readText(path);
		if (text !== null) files.set(path, text);
	}
	return files;
}

/**
 * Plans one make entry without downloading anything: resolves the includes, then counts the
 * projects, libraries and patches the plan holds, and how many lines the reader repaired, skipped
 * or kept. Throws only for a bug; a refused make file comes back as `refused` with the first message.
 */
export async function classifyMake(input: MakeInput): Promise<MakeResult> {
	try {
		const resolved = await resolveMake(input.entry, { read: input.read });
		const plan = makePlan(resolved);
		let patches = 0;
		for (const list of plan.patches.values()) patches += list.length;
		const warnings = { repaired: 0, skipped: 0, kept: 0 };
		for (const w of plan.warnings) warnings[w.action]++;
		const entriesOf = [...plan.projects, ...plan.libraries];
		return {
			id: input.id,
			kind: 'make',
			class: 'planned',
			files: resolved.files,
			projects: plan.projects.length,
			libraries: plan.libraries.length,
			patches,
			unpinned: plan.unpinned,
			unresolved: plan.unresolved,
			gitOutsideRegistry: entriesOf.filter((e) => e.download === 'git').map((e) => e.name),
			warnings
		};
	} catch (error) {
		return { id: input.id, kind: 'make', ...verdictOf(error) };
	}
}

type Built = ReturnType<ComposerInput['buildRepositories']>;

/** One repository as a record holds it: its scope, and whether it answered the providers hook. */
interface RecordedRepo {
	name: string;
	canonical?: boolean;
	only?: readonly string[];
	exclude?: readonly string[];
	providers: boolean;
}

/** The build of one fixture, kept beside its composer.json. */
interface RecordedMeta {
	inputDigest?: string;
	repos: RecordedRepo[];
	skipped: SkippedRepository[];
	vcsWarnings: readonly VcsWarning[];
}

/** The file one recorded answer lives in: `vendor/name` becomes `vendor__name`. */
function recordFile(name: string, providers: boolean): string {
	return `${name.replaceAll('/', '__')}${providers ? '.providers' : ''}.json`;
}

function readRecord<T>(path: string): T | undefined {
	return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : undefined;
}

/**
 * Writes every answer of the built repositories under `dir/<index>`, and returns the same build.
 * Call `finish` after the solves, so meta.json holds the vcs warnings the reader has by then.
 */
export function recordRepositories(
	built: Built,
	dir: string,
	inputDigest?: string
): { built: Built; finish(): void } {
	const repos: RecordedRepo[] = [];
	const repositories = built.repositories.map((entry, index) => {
		const sub = join(dir, String(index));
		mkdirSync(sub, { recursive: true });
		const repo = entry.repository as SolverRepository;
		const hook = repo.providers;
		repos.push({
			name: repo.name,
			...(entry.canonical !== undefined ? { canonical: entry.canonical } : {}),
			...(entry.only ? { only: entry.only } : {}),
			...(entry.exclude ? { exclude: entry.exclude } : {}),
			providers: hook !== undefined
		});
		const recorded: SolverRepository = {
			name: repo.name,
			async versions(name, signal) {
				const list = await repo.versions(name, signal);
				writeFileSync(join(sub, recordFile(name, false)), JSON.stringify(list));
				return list;
			},
			...(hook
				? {
						async providers(name: string, signal?: AbortSignal) {
							const list = await hook.call(repo, name, signal);
							writeFileSync(join(sub, recordFile(name, true)), JSON.stringify(list));
							return list;
						}
					}
				: {})
		};
		return { ...entry, repository: recorded };
	});
	return {
		built: {
			repositories,
			skipped: built.skipped,
			get warnings() {
				return built.warnings;
			}
		},
		finish() {
			const meta: RecordedMeta = {
				inputDigest,
				repos,
				skipped: built.skipped,
				vcsWarnings: built.warnings ?? []
			};
			writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, '\t') + '\n');
		}
	};
}

/**
 * Rebuilds the repositories from a record directory with no network. A version list that was not
 * recorded is null, and a providers answer that was not recorded is empty.
 */
export function replayRepositories(dir: string): Built {
	const meta = readRecord<RecordedMeta>(join(dir, 'meta.json'));
	if (!meta) throw new Error(`no meta.json in ${dir}`);
	const repositories = meta.repos.map((r, index) => {
		const sub = join(dir, String(index));
		const repository: SolverRepository = {
			name: r.name,
			async versions(name) {
				return readRecord<Candidate[]>(join(sub, recordFile(name, false))) ?? null;
			},
			...(r.providers
				? {
						async providers(name: string) {
							return readRecord<string[]>(join(sub, recordFile(name, true))) ?? [];
						}
					}
				: {})
		};
		return {
			repository,
			...(r.canonical !== undefined ? { canonical: r.canonical } : {}),
			...(r.only ? { only: r.only } : {}),
			...(r.exclude ? { exclude: r.exclude } : {})
		};
	});
	return { repositories, skipped: meta.skipped, warnings: meta.vcsWarnings };
}

/** Classifies a composer fixture from its record directory with no network, on the live meter. */
export async function replayComposer(
	dir: string,
	id: string,
	meter = new BudgetMeter(defaultBudget('latency'))
): Promise<ComposerResult> {
	const composerJson = JSON.parse(readFileSync(join(dir, 'composer.json'), 'utf8')) as Json;
	const lockPath = join(dir, 'composer.lock');
	return classifyComposer({
		id,
		composerJson,
		...(existsSync(lockPath) ? { lockText: readFileSync(lockPath, 'utf8') } : {}),
		platform: TARGET_PLATFORM,
		buildRepositories: () => replayRepositories(dir),
		meter
	});
}

// #region pipeline

const CORPUS = '/Users/gamer/gmitch215/drupflare/worker/config/corpus.yml';
const COMPOSER_FIXTURES = [
	'webcms',
	'open_social',
	'localgov_microsites',
	'essex',
	'migration_example',
	'fflch'
];
const MAKE_FIXTURES = ['panopoly', 'commerce_kickstart', 'dkan7', 'govcms7'];
const MAKE_NAME =
	/^(drupal-org[^/]*\.make(\.ya?ml)?|build-[^/]*\.make(\.ya?ml)?|[^/]*\.make(\.ya?ml)?|composer\.libraries\.json)$/;

interface CorpusRepo {
	id: string;
	repo: string;
	sha: string;
	root?: string;
	/** Where the pin came from, for the table. Set on fallback pins. */
	pinSource?: string;
}

/**
 * Pins missing from worker/config/corpus.yml. The repository and commit come from the GitHub API
 * (repos/govCMS/GovCMS7 and branches/7.x-3.x, read 2026-12-18); the roadmap gives the same short SHA.
 */
const FALLBACK_PINS: CorpusRepo[] = [
	{
		id: 'govcms7',
		repo: 'https://github.com/govCMS/GovCMS7',
		sha: '684d062df72c85d8248b1026ed527f9a1d2a5a72',
		pinSource:
			'fallback: GitHub API repos/govCMS/GovCMS7 (archived, default 7.x-3.x) and branches/7.x-3.x tip, read 2026-12-18'
	}
];

function sha256(parts: Uint8Array[]): string {
	const hash = createHash('sha256');
	for (const part of parts) hash.update(part);
	return `sha256:${hash.digest('hex')}`;
}

interface NetCounter {
	requests: number;
	bytes: number;
}

/** Counts the requests and response bytes that really reach the network, beside the meter's own counts. */
function countingFetch(counter: NetCounter): typeof fetch {
	return (async (input, init) => {
		counter.requests++;
		const response = await fetch(input, init);
		if (!response.body) return response;
		const body = response.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					counter.bytes += chunk.byteLength;
					controller.enqueue(chunk);
				}
			})
		);
		return new Response(body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers
		});
	}) as typeof fetch;
}

/** The counters one fixture's job carries from its first request to its verdict. */
interface Job {
	host: ReturnType<typeof createMemoryHost>;
	meter: BudgetMeter;
	net: NetCounter;
	started: number;
	requireDev: boolean;
}

function meterOf(meter: BudgetMeter, net: NetCounter, started: number): Record<string, number> {
	return {
		requests: meter.used.requests,
		meterTransferBytes: meter.used.transfer,
		httpRequests: net.requests,
		httpBytes: net.bytes,
		decisions: meter.used.decisions,
		expandedBytes: meter.used.expanded,
		peakMemoryBytes: meter.peakMemory,
		wallMs: Date.now() - started
	};
}

async function runComposer(repo: CorpusRepo, job: Job, recordDir?: string): Promise<Json> {
	const { host, meter, net, started } = job;
	const prefix = repo.root ? `${repo.root}/` : '';
	const paths = [`${prefix}composer.json`, `${prefix}composer.lock`];
	const fetched = await fetchTree({ remote: repo.repo, ref: repo.sha, host, meter, paths });
	const text = async (path: string): Promise<Uint8Array | undefined> => {
		const entry = fetched.manifest.entries.find((e) => e.path === path);
		return entry?.digest
			? ((await readBytes(host.blobs, entry.digest)) ?? undefined)
			: undefined;
	};
	const composerBytes = await text(`${prefix}composer.json`);
	const lockBytes = await text(`${prefix}composer.lock`);
	const meta = {
		source: 'fetch-tree',
		inputDigest: sha256([composerBytes ?? new Uint8Array(), lockBytes ?? new Uint8Array()]),
		inputs: { composerJson: composerBytes !== undefined, composerLock: lockBytes !== undefined }
	};
	if (composerBytes === undefined) {
		return {
			id: repo.id,
			kind: 'composer',
			class: 'unsupported',
			message: 'no composer.json at the pinned commit',
			...meta,
			meter: meterOf(meter, net, started)
		};
	}
	const composerJson = JSON.parse(new TextDecoder().decode(composerBytes)) as Json;
	const dir = recordDir ? join(recordDir, repo.id) : undefined;
	const finishers: Array<() => void> = [];
	if (dir) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'composer.json'), composerBytes);
		if (lockBytes) writeFileSync(join(dir, 'composer.lock'), lockBytes);
	}
	const result = await classifyComposer({
		id: repo.id,
		composerJson,
		...(lockBytes ? { lockText: new TextDecoder().decode(lockBytes) } : {}),
		platform: TARGET_PLATFORM,
		buildRepositories: (cj) => {
			const built = repositoriesWithWarnings(cj, { host, meter });
			if (!dir || cj !== composerJson) return built;
			const rec = recordRepositories(built, dir, meta.inputDigest);
			finishers.push(rec.finish);
			return rec.built;
		},
		readIncludes: (lock) => jsonFilesOf(host, meter, composerJson, lock),
		requireDev: job.requireDev,
		meter
	});
	for (const finish of finishers) finish();
	return { ...result, ...meta, fetch: fetched.stats, meter: meterOf(meter, net, started) };
}

async function runMake(repo: CorpusRepo, job: Job): Promise<Json> {
	const { host, meter, net, started } = job;
	const fetched = await fetchTree({ remote: repo.repo, ref: repo.sha, host, meter });
	const matched = fetched.manifest.entries.filter(
		(e) => !e.path.includes('/') && MAKE_NAME.test(e.path)
	);
	const names = matched.map((e) => e.path);
	const entry =
		['drupal-org.make', 'drupal-org.make.yml'].find((name) => names.includes(name)) ??
		names.find((name) => /\.make(\.ya?ml)?$/.test(name));
	const meta = { files: names, fetch: fetched.stats };
	if (entry === undefined) {
		return {
			id: repo.id,
			kind: 'make',
			class: 'refused',
			message: 'no make entry at the root',
			...meta,
			meter: meterOf(meter, net, started)
		};
	}
	const read = async (path: string): Promise<string> => {
		if (/^https?:\/\//.test(path)) {
			const doc = await guardedFetch(host, path, {
				meter,
				allowRemote: publicHttpsRemote,
				maxBytes: 4 << 20,
				accept: 'text/plain'
			});
			if (!doc) throw new BuildsmithError('NetworkFailure', `no make file at ${path}`);
			return new TextDecoder().decode(doc.bytes);
		}
		const found = fetched.manifest.entries.find((e) => e.path === path);
		const bytes = found?.digest ? await readBytes(host.blobs, found.digest) : null;
		if (!bytes) throw new BuildsmithError('NetworkFailure', `no ${path} in the tree`);
		return new TextDecoder().decode(bytes);
	};
	const result = await classifyMake({ id: repo.id, entry, read });
	return {
		...result,
		...meta,
		inputDigest: sha256(matched.map((e) => new TextEncoder().encode(e.path))),
		meter: meterOf(meter, net, started)
	};
}

/** Rule ids from relaxation lines, with a count per id, e.g. `relax:stability x2`. */
function ruleCell(lines: string[] | undefined): string {
	if (!lines || lines.length === 0) return '-';
	const counts = new Map<string, number>();
	for (const line of lines) {
		const id = /^(relax:[\w-]+)/.exec(line)?.[1] ?? line.split(':')[0] ?? line;
		counts.set(id, (counts.get(id) ?? 0) + 1);
	}
	return [...counts].map(([id, n]) => (n > 1 ? `${id} x${n}` : id)).join(', ');
}

/** Solver counters as one cell: decisions, backtracks, wall ms, metadata requests, then the top attempts. */
function formatStats(stats: SolveCounters | undefined): string {
	if (!stats) return '-';
	const top = stats.attempts.map((a) => `${a.name} ${a.attempts}`).join('; ') || '-';
	return `${stats.decisions} / ${stats.backtracks} / ${stats.wallMs} / ${stats.metadataRequests} / ${top}`;
}

export function markdown(rows: Json[]): string {
	const head = [
		'fixture',
		'kind',
		'pin',
		'class',
		'solve verdict',
		'solve counts',
		'solve stats (decisions / backtracks / wall ms / metadata requests / top attempts)',
		'core resolved to',
		'require-dev verdict',
		'require-dev counts',
		'relaxations (rule ids)',
		'skipped repositories',
		'vcs warnings repaired / skipped',
		'missing extensions',
		'make warnings repaired / skipped / kept',
		'lock packages / dists / skipped / hash matches',
		'meter requests',
		'http requests',
		'http bytes',
		'wall ms',
		'note'
	];
	const lines = [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`];
	for (const row of rows) {
		const meter = (row.meter ?? {}) as Record<string, number>;
		const lock = row.lock as Record<string, unknown> | undefined;
		const dev = row.requireDev as Record<string, unknown> | undefined;
		const counts =
			row.kind === 'composer'
				? `packages ${row.packages ?? '-'}, dev ${row.devPackages ?? '-'}, other repos ${row.fromOtherRepositories ?? '-'}`
				: `projects ${row.projects ?? '-'}, libraries ${row.libraries ?? '-'}, patches ${row.patches ?? '-'}, unpinned ${(row.unpinned as unknown[] | undefined)?.length ?? '-'}, git ${(row.gitOutsideRegistry as unknown[] | undefined)?.length ?? '-'}`;
		const devCounts = dev
			? `packages ${dev.packages ?? '-'}, dev ${dev.devPackages ?? '-'}, other repos ${dev.fromOtherRepositories ?? '-'}`
			: '-';
		const relax =
			row.kind === 'composer'
				? `${ruleCell(row.relaxations as string[] | undefined)}${dev ? `; dev: ${ruleCell(dev.relaxations as string[] | undefined)}` : ''}`
				: '-';
		const skipped = (row.skipped as Array<Record<string, string>> | undefined) ?? [];
		const skippedCell =
			skipped.length === 0 ? '-' : skipped.map((s) => `${s.type} ${s.url ?? '-'}`).join('; ');
		const w = row.warnings as Record<string, number> | undefined;
		const statsCell = formatStats(row.stats as SolveCounters | undefined);
		const coreCell = String(row.coreVersion ?? '-');
		const vcs = row.vcsWarnings as { action: string }[] | undefined;
		const vcsCell = vcs
			? `${vcs.filter((x) => x.action === 'repaired').length} / ${vcs.filter((x) => x.action === 'skipped').length}`
			: '-';
		const missing = row.missingExtensions as string[] | undefined;
		const missingCell = missing && missing.length > 0 ? missing.join(', ') : '-';
		const warnCell = w ? `${w.repaired} / ${w.skipped} / ${w.kept}` : '-';
		const lockCell = lock
			? `${lock.packages ?? '-'} / ${lock.dists ?? '-'} / ${lock.skipped ?? '-'} / ${lock.contentHashMatches ?? '-'}`
			: '-';
		const note = String(row.message ?? row.explanation ?? '')
			.replace(/\|/g, '/')
			.replace(/\n/g, ' ')
			.slice(0, 200);
		const cells = [
			row.id,
			row.kind,
			row.pin ?? '-',
			row.class,
			row.solveClass ?? row.class,
			counts,
			statsCell,
			coreCell,
			dev ? dev.class : '-',
			devCounts,
			relax,
			skippedCell,
			vcsCell,
			missingCell,
			warnCell,
			lockCell,
			meter.requests ?? '-',
			meter.httpRequests ?? '-',
			meter.httpBytes ?? '-',
			meter.wallMs ?? '-',
			note
		];
		lines.push(`| ${cells.join(' | ')} |`);
	}
	return lines.join('\n') + '\n';
}

async function main(): Promise<void> {
	const outIndex = process.argv.indexOf('--out');
	const out = outIndex >= 0 ? process.argv[outIndex + 1] : undefined;
	if (!out) throw new Error('usage: bun scripts/classify-legacy.ts --out <dir>');
	const recordIndex = process.argv.indexOf('--record');
	const recordDir = recordIndex >= 0 ? process.argv[recordIndex + 1] : undefined;
	const replayIndex = process.argv.indexOf('--replay');
	const replayDir = replayIndex >= 0 ? process.argv[replayIndex + 1] : undefined;
	const corpusIndex = process.argv.indexOf('--corpus');
	const corpusPath = corpusIndex >= 0 ? process.argv[corpusIndex + 1] : CORPUS;
	const requireDev = process.argv.includes('--require-dev');
	const onlyIndex = process.argv.indexOf('--only');
	const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : undefined;
	mkdirSync(out, { recursive: true });
	const corpus = replayDir
		? { repos: [] as CorpusRepo[] }
		: (parseYaml(readFileSync(corpusPath ?? CORPUS, 'utf8')) as { repos: CorpusRepo[] });
	const byId = new Map<string, CorpusRepo & { pin: string }>();
	for (const r of corpus.repos) byId.set(r.id, { ...r, pin: 'corpus' });
	for (const r of FALLBACK_PINS) {
		if (!byId.has(r.id)) byId.set(r.id, { ...r, pin: 'fallback' });
	}
	const ids = [...COMPOSER_FIXTURES, ...MAKE_FIXTURES].filter((id) => !only || id === only);
	const slots: Array<Json | undefined> = ids.map(() => undefined);
	const flush = () => {
		const rows = slots.filter((row): row is Json => row !== undefined);
		writeFileSync(join(out, 'classification.json'), JSON.stringify(rows, null, '\t') + '\n');
		writeFileSync(join(out, 'classification.md'), markdown(rows));
	};
	flush();
	await Promise.all(
		ids.map(async (id, index) => {
			slots[index] = await fixtureRow(id, byId, { replayDir, recordDir, requireDev });
			flush();
		})
	);
}

/** One fixture's row, or undefined when there is nothing to report for it. */
async function fixtureRow(
	id: string,
	byId: Map<string, CorpusRepo & { pin: string }>,
	mode: { replayDir?: string; recordDir?: string; requireDev: boolean }
): Promise<Json | undefined> {
	if (mode.replayDir) {
		if (MAKE_FIXTURES.includes(id)) {
			console.error(`replay: ${id} is a make fixture and is not recorded`);
			return undefined;
		}
		const dir = join(mode.replayDir, id);
		if (!existsSync(join(dir, 'meta.json'))) {
			console.error(`replay: no record for ${id} in ${mode.replayDir}`);
			return undefined;
		}
		const meter = new BudgetMeter(defaultBudget('latency'));
		const started = Date.now();
		const result = await replayComposer(dir, id, meter);
		const inputDigest = readRecord<RecordedMeta>(join(dir, 'meta.json'))?.inputDigest;
		return {
			...result,
			pin: 'recorded',
			inputDigest,
			meter: meterOf(meter, { requests: 0, bytes: 0 }, started)
		};
	}
	const repo = byId.get(id);
	if (!repo) {
		return {
			id,
			kind: MAKE_FIXTURES.includes(id) ? 'make' : 'composer',
			class: 'unpinned',
			message: 'no pin in worker/config/corpus.yml and no fallback pin'
		};
	}
	const net: NetCounter = { requests: 0, bytes: 0 };
	const started = Date.now();
	const meter = new BudgetMeter(defaultBudget('latency'));
	const host = createMemoryHost({ fetch: countingFetch(net) });
	const job: Job = { host, meter, net, started, requireDev: mode.requireDev };
	const pinned = { pin: repo.pin, ...(repo.pinSource ? { pinSource: repo.pinSource } : {}) };
	try {
		const row = MAKE_FIXTURES.includes(id)
			? await runMake(repo, job)
			: await runComposer(repo, job, mode.recordDir);
		return { ...row, ...pinned };
	} catch (error) {
		return {
			id,
			kind: MAKE_FIXTURES.includes(id) ? 'make' : 'composer',
			...pinned,
			...verdictOf(error),
			meter: meterOf(meter, net, started)
		};
	}
}

if (import.meta.main) await main();

// #endregion pipeline
