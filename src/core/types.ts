import type { Framework } from '../frameworks/index';
import type { SerializedError, Stage } from './errors';
import type { Digest } from './hash';

export type { Digest } from './hash';

/** The platform and CMS a plan is built for. Never the machine that builds it. */
export interface Target {
	os: string;
	arch: string;
	abi?: string;
	runtime: { name: string; version: string; extensions?: Record<string, string> };
	cms?: { name: Framework; version: string };
	features?: readonly string[];
}

/** Hard limits for one job. A stage that would pass one fails with `BudgetExhausted` first. */
export interface Budget {
	maxMemoryBytes: number;
	maxTransferBytes: number;
	maxExpandedBytes: number;
	maxRequests: number;
	maxFiles: number;
	maxDecisions: number;
	maxConcurrentFetches: number;
	maxCpuMs?: number;
	deadlineMs?: number;
	maxCost?: { currency: 'USD'; amount: number };
}

/** Per-output compression choice. */
export interface CompressionPolicy {
	mode: 'auto' | 'none' | 'required';
	codecs?: readonly ('gzip' | 'deflate' | 'zstd' | 'br')[];
	maxExpandedBytes?: number;
	seekable?: boolean;
}

/** Every choice that changes a plan's result. It is part of the plan digest. */
export interface Policy {
	/** `frozen` replays a lock exactly, `prefer` uses it when usable, `refresh` re-resolves. */
	lock: 'frozen' | 'prefer' | 'refresh';
	objective: 'latency' | 'capacity' | 'economy';
	compression: CompressionPolicy;
	offline?: boolean;
	/** Script and operation names a runner may execute. Empty or absent means none. */
	execute?: readonly string[];
	/** How patches from any source (Composer, npm, Bun, Drush make) are handled. Default: apply all. */
	patches?: {
		mode: 'apply' | 'skip';
		/** What to do when a patch does not apply: stop the build, or record it and go on. */
		onFailure: 'exit' | 'tolerate';
		/** Package names whose patches are not applied, for a consumer that ships that package itself. */
		skipPackages?: readonly string[];
		/** Most patches for one package and in one build. Defaults are 32 and 500. */
		maxPerPackage?: number;
		maxTotal?: number;
	};
	trustScope: string;
	budget: Budget;
}

/** A byte range inside a blob. */
export interface ByteRange {
	offset: number;
	length: number;
}

/** Content-addressed bytes. Reads can ask for a range. */
export interface BlobStore {
	has(key: Digest): Promise<boolean>;
	get(key: Digest, range?: ByteRange): Promise<ReadableStream<Uint8Array> | null>;
	/** Stores the stream and returns its digest. A mismatch with `expected` fails and stores nothing. */
	putVerified(
		expected: Digest | undefined,
		input: ReadableStream<Uint8Array>,
		options?: { algorithm?: 'sha256' | 'sha1' }
	): Promise<Digest>;
	/** Removes a blob. A store that cannot delete leaves it out; callers then keep what they wrote. */
	delete?(key: Digest): Promise<void>;
	/** Stores bytes already in memory, for a store that can do it without a stream. */
	putSync?(bytes: Uint8Array, algorithm?: 'sha256' | 'sha1'): Digest;
	/**
	 * Stores a file that arrives as raw deflate without keeping it expanded. `expected` and `size`
	 * describe the expanded bytes; reads of the digest return those.
	 */
	putDeflated?(expected: Digest, size: number, deflated: Uint8Array): Promise<void>;
}

/** One file or link in a tree. */
export interface TreeEntry {
	path: string;
	/** Git file mode as an octal string: 100644, 100755, 120000 or 160000. */
	mode: '100644' | '100755' | '120000' | '160000';
	size: number;
	/** Digest of the content in a {@link BlobStore}. A gitlink has none. */
	digest?: Digest;
	/** Link target for mode 120000. */
	target?: string;
	/** Commit ID a gitlink (mode 160000) points at. */
	commit?: string;
}

/** A pinned, immutable list of entries sorted by path. */
export interface TreeManifest {
	entries: readonly TreeEntry[];
	/** Digest of the canonical manifest bytes. */
	digest: Digest;
}

/** Opaque reference to a tree a host holds. */
export interface TreeHandle {
	readonly digest: Digest;
}

/** Stores manifests and resolves them to entries and file bytes. */
export interface TreeStore {
	put(entries: readonly TreeEntry[]): Promise<TreeManifest>;
	get(digest: Digest): Promise<TreeManifest | null>;
}

/** A scoped, short-lived credential. Plans never hold one. */
export interface CredentialLease {
	scheme: 'bearer' | 'basic';
	/** Header value after the scheme name, or `user:password` for basic. */
	value: string;
	expiresAt?: number;
}

/** Supplies credentials by scope at the moment a request needs one. */
export interface CredentialProvider {
	lease(scope: {
		host: string;
		purpose: 'read' | 'write';
		repo?: string;
	}): Promise<CredentialLease | null>;
}

/** Persists task state between runs. Holds digests and states, never tokens. */
export interface CheckpointStore {
	load(job: string): Promise<Checkpoint | null>;
	save(job: string, checkpoint: Checkpoint): Promise<void>;
}

/** What a resumed job needs. */
export interface Checkpoint {
	planDigest: Digest;
	done: readonly string[];
	outputs: Record<string, Digest>;
	/** What finished tasks reported for the receipt, so a resumed run still reports it. */
	receipt?: Record<string, unknown>;
}

/** What a runner can do. */
export interface RuntimeCapability {
	language: string;
	version?: string;
	operations: readonly string[];
}

/** One bounded unit of application code to run. */
export interface ExecutionJob {
	operation: string;
	language: string;
	target: Target;
	scriptDigest: Digest;
	input: unknown;
	network?: { allow: readonly string[] };
	secrets?: readonly string[];
	/**
	 * `deadlineMs` is enforced by the host from outside a turn. Inside synchronous PHP the clock
	 * can be frozen, so a runner counts instructions or reads platform CPU time instead.
	 */
	limits: { memoryBytes: number; cpuMs?: number; deadlineMs: number };
	outputs: readonly string[];
	/** Report every file the job writes or removes under its tree, not only `outputs`. */
	keepWrites?: boolean;
	/**
	 * What a runner mounts. `assets` mounts everything except the test, docs and example directories
	 * the default rule names, so images and archives come along. `all` mounts every tree file. Unset,
	 * the default rule leaves out what a site does not execute.
	 */
	mount?: 'assets' | 'all';
	expectedExit?: number;
	/** Cursor from the previous `ExecutionResult` of this job, to continue after a checkpoint. */
	resume?: string;
	/**
	 * Called with what each slice of a sliced run printed, and awaited before the next one. A
	 * runner that runs the job in one piece does not call it.
	 */
	onSlice?: (output: { stdout: string; stderr: string }) => unknown;
}

/** What a runner reports back. */
export interface ExecutionResult {
	exitCode: number;
	/** False when the runner cut the job short and `cursor` says where to continue. */
	done: boolean;
	/** Opaque position for `ExecutionJob.resume`. Present only when `done` is false. */
	cursor?: string;
	outputs: Record<string, Digest>;
	/** With `keepWrites`: each path that differs from the tree, and null for a removed one. */
	writes?: Record<string, Digest | null>;
	stdout?: string;
	stderr?: string;
	wallMs: number;
	limits: { memoryBytes: number; cpuMs?: number };
}

/**
 * Runs application code on behalf of a plan. Core never starts one on its own. A long job runs as
 * a sequence of calls: each call ends at a cut, commits what it wrote, and returns a cursor, so no
 * single synchronous turn outlives the host's limit.
 */
export interface Runner {
	capabilities: readonly RuntimeCapability[];
	run(job: ExecutionJob, tree: TreeHandle, signal: AbortSignal): Promise<ExecutionResult>;
}

/** Everything the engine needs from where it runs. */
export interface Host {
	fetch: typeof fetch;
	blobs: BlobStore;
	trees: TreeStore;
	credentials: CredentialProvider;
	checkpoint?: CheckpointStore;
	runner?: Runner;
	codecs?: CodecRegistry;
	clock?: () => number;
	/** Unpacks zip archives somewhere else, such as Durable Object lanes. Absent, installs fetch and extract. */
	unpacker?: Unpacker;
	/** Solves composer.json somewhere else, such as a Durable Object of its own. Absent, solves here. */
	solver?: Solver;
}

/** A composer.json to solve. Plain data, so it can cross RPC. */
export interface SolveRequest {
	composerJson: Record<string, unknown>;
	/** Platform pseudo-packages the target provides, such as `php` and `ext-gd`. */
	platform: Record<string, string>;
	/** A composer.lock whose versions the solve keeps where it can. */
	lockText?: string;
	/** Path repositories the root composer.json names. */
	paths?: { url: string; composerJson: Record<string, unknown>; fallbackVersion?: string }[];
	/** Packages the caller added at `*`. Each is left out when it is what stops the solve. */
	optional?: { name: string; rule: string }[];
}

/** The lock a solve wrote, or why it failed. Errors are data so that RPC keeps their code. */
export type SolveReply =
	| {
			ok: true;
			lockText: string;
			/** The root composer.json, without the optional packages the solve left out. */
			composerJson: Record<string, unknown>;
			/** What the solver relaxed, and which optional packages it left out. */
			relaxations: Relaxation[];
			leftOut: Relaxation[];
			/** One line of counts and times, for the build log. */
			summary: string;
	  }
	| { ok: false; error: SerializedError };

/** Solves composer.json for the engine. A Durable Object stub with a `solve` method is one. */
export interface Solver {
	solve(request: SolveRequest): Promise<SolveReply>;
}

/** A zip archive to unpack. `name` is the package name; `dir` is where its files go in the tree. */
export interface UnpackJob {
	name: string;
	url: string;
	dir: string;
	/** The lock's sha1 of the archive, when it has one. */
	shasum?: string;
}

/** An archive an {@link Unpacker} has written to the blob store, as entries under its `dir`. */
export interface UnpackedArchive {
	/** The digest of the archive as downloaded. */
	digest: Digest;
	entries: TreeEntry[];
	/** Expanded bytes of the regular files. */
	bytes: number;
}

/**
 * What an {@link Unpacker} reports while it works, for one archive. `downloaded` is the running
 * byte count of that archive, `files` is the count stored since the last report, and `done` is set
 * once every part of the archive is stored.
 */
export interface UnpackUpdate {
	name: string;
	downloaded?: number;
	files?: number;
	done?: boolean;
}

/** Unpacks zip archives for `installLock`. Each job's result is keyed by its `name`. */
export interface Unpacker {
	unpack(
		jobs: readonly UnpackJob[],
		onProgress?: (update: UnpackUpdate) => unknown
	): Promise<Map<string, UnpackedArchive>>;
}

/** Optional compression codecs a host supplies beyond gzip and deflate. */
export interface CodecRegistry {
	compress(codec: 'zstd' | 'br', input: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>;
	decompress(codec: 'zstd' | 'br', input: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>;
}

// #region requests

/** Where source comes from. */
export type SourceSpec =
	| { kind: 'git'; remote: string; ref: string; paths?: readonly string[] }
	| { kind: 'archive'; url: string; integrity?: Digest; strip?: number }
	| { kind: 'tree'; digest: Digest };

export interface SourceRequest {
	kind: 'source';
	source: SourceSpec;
	target: Target;
}

export interface PackageRequest {
	kind: 'package';
	ecosystem: 'composer' | 'npm' | 'bun' | 'pip' | 'cargo' | 'ruby';
	/** Manifest bytes as the ecosystem reads them. */
	manifest: { path: string; digest: Digest };
	/** Lock bytes when one exists. */
	lock?: { path: string; digest: Digest };
	/** Tree in the store the packages are installed into. npm and bun only. Default an empty tree. */
	tree?: Digest;
	/** Installs dev dependencies as well. npm and bun only. Default false. */
	dev?: boolean;
	target: Target;
}

export interface ProvisionRequest {
	kind: 'provision';
	/** Required unless `input.project` is a stock project. */
	source?: SourceSpec;
	cms: NonNullable<Target['cms']>;
	profile?: string;
	target: Target;
	input?: Record<string, unknown>;
}

export interface EditRequest {
	kind: 'edit';
	base: { remote: string; commit: string };
	edits: readonly FileEdit[];
	/** The branch the commit goes on. */
	branch: string;
	author: { name: string; email: string };
	message?: string;
}

export interface ExportRequest {
	kind: 'export';
	format: 'dftb1';
	tree: Digest;
	input?: Record<string, unknown>;
}

/** The request union every `plan` and `inspect` call takes. */
export type Request =
	SourceRequest | PackageRequest | ProvisionRequest | EditRequest | ExportRequest;

/** One change to a pinned tree. */
export type FileEdit =
	| {
			op: 'write';
			path: string;
			content: string | Uint8Array;
			executable?: boolean;
			expectedBlob?: string;
	  }
	| { op: 'delete'; path: string; expectedBlob?: string }
	| { op: 'move'; from: string; to: string; expectedBlob?: string }
	| { op: 'chmod'; path: string; executable: boolean };

// #endregion

// #region plans and receipts

/** Version of the plan encoding. A change to the shape bumps it. */
export const PLAN_SCHEMA = 1;

/** One step in a plan. `id` is stable for the same inputs. */
export interface Task {
	id: string;
	stage: Stage;
	kind: string;
	needs: readonly string[];
	/** Digests or names this task reads. */
	inputs: readonly string[];
	/** Names this task produces. */
	outputs: readonly string[];
	/** Repeating a task with this key does the same work once. */
	idempotencyKey: string;
	estimate: { bytes: number; requests: number; memoryBytes: number; cpuMs?: number };
	params?: Record<string, unknown>;
}

/** A serializable, immutable description of the work. It holds no secret, closure or local path. */
export interface Plan {
	schema: typeof PLAN_SCHEMA;
	request: Request;
	target: Target;
	policy: Policy;
	/** Identities the request's mutable references were pinned to. */
	pins: Record<string, string>;
	tasks: readonly Task[];
	requires: readonly RuntimeCapability[];
	estimate: { bytes: number; requests: number; tasks: number };
	digest: Digest;
}

/** How a job ended. */
export type OutcomeKind =
	'complete' | 'blocked' | 'failed' | 'cancelled' | 'checkpointed' | 'conflict';

/** How far a result has been proven. Each level implies the ones before it. */
export type Assurance = 'prepared' | 'initialized' | 'verified' | 'deployed';

/** A requirement as asked and as applied, with what was relaxed. */
export interface Relaxation {
	subject: string;
	requested: string;
	effective: string;
	rule: string;
	evidence: string;
}

/** Where a package or file's integrity came from. */
export type Provenance =
	'publisher-digest' | 'lock-digest' | 'pinned-commit' | 'trust-on-first-use';

/** The record of what happened. */
export interface Receipt {
	plan: Digest;
	outcome: OutcomeKind;
	assurance?: Assurance;
	stage?: Stage;
	error?: SerializedError;
	constraints: { requested: Record<string, string>; effective: Record<string, string> };
	relaxations: readonly Relaxation[];
	selected: readonly { name: string; version: string; provenance: Provenance; digest?: Digest }[];
	tree?: Digest;
	bundle?: Digest;
	/** The commit an edit produced, in hex. */
	commit?: string;
	execution?: { operation: string; wallMs: number; exitCode: number }[];
	reuse: { tasksSkipped: number; bytesReused: number };
	timings: Record<string, number>;
	outputs: Record<string, 'present' | 'missing' | 'unverified'>;
	/** Steps still owed before the result is fully usable. */
	remaining: readonly string[];
}

/** A progress event. `seq` rises by one per event in a job. */
export interface BuildEvent {
	seq: number;
	task: string;
	stage: Stage;
	severity: 'debug' | 'info' | 'warn' | 'error';
	message: string;
	/** Fraction of the whole job, 0 to 1. Never lower than on an earlier event of the job. */
	progress?: number;
	/** Position inside the task, on `fetch` and `extract` events: 23 of 61 packages. */
	step?: { done: number; total: number };
	bytes?: number;
	files?: number;
	/** Progress inside one long stretch of a task. Events of one `key` replace each other on a consumer. */
	sub?: BuildSub;
}

/**
 * One bar inside a task: downloads, unpacking, PHP modules, or one library. `total` is set once it
 * is known.
 */
export interface BuildSub {
	key: 'download' | 'unpack' | 'modules' | 'outputs' | `library:${string}`;
	label: string;
	done: number;
	total?: number;
	unit: 'bytes' | 'files' | 'modules';
}

export interface PlanOptions {
	policy: Policy;
	signal?: AbortSignal;
}

export interface RunOptions {
	signal?: AbortSignal;
	/**
	 * Receives progress. A returned promise is awaited before each task starts, so that a write to
	 * a database or a stream is out before PHP blocks the thread; its rejection is ignored.
	 */
	onEvent?: (event: BuildEvent) => unknown;
	correlationId?: string;
	credentialScope?: string;
}

// #endregion
