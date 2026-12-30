import { canonicalDigest } from '../core/canonical';
import { BuildsmithError } from '../core/errors';
import { createEventSink } from '../core/events';
import { digestOf, parseDigest, type Digest } from '../core/hash';
import type {
	BlobStore,
	BuildEvent,
	ExecutionJob,
	ExecutionResult,
	Host,
	Runner,
	RuntimeCapability,
	TreeEntry,
	TreeHandle
} from '../core/types';
import { putBytes, readBytes } from '../storage/cas';
import { assetSkip, diffCarried, planMount, type MountPlan, type SkipRule } from './mount';

/** One file a slice wrote under a carry root. `bytes` is null when the slice removed it. */
export interface SliceChange {
	path: string;
	bytes: Uint8Array | null;
}

/** What one slice of PHP did. */
export interface SliceResult {
	exit: number;
	stdout: string;
	stderr: string;
	/** The interpreter's own position, passed back to `run` and `boot` untouched. */
	cursor?: string;
	/** True when the script finished. False means the slice was cut and `cursor` continues it. */
	done: boolean;
	/** Files changed since the previous slice. Reporting more than that is harmless. */
	changed: SliceChange[];
}

/** Reads files out of a finished or running session. */
export interface OutputSource {
	/** The bytes at a tree-relative path, or null when there is no file. */
	readFile(path: string): Promise<Uint8Array | null>;
	/** Every file and directory below a tree-relative directory, as tree-relative paths. */
	listFiles(dir: string): Promise<{ files: string[]; dirs: string[] }>;
}

/** One live interpreter. */
export interface PhpSession extends OutputSource {
	/**
	 * Runs the script, or the next slice of it. The first call starts the script; later calls
	 * continue it. `signal` aborts at the deadline, after which the session is not used again.
	 */
	run(
		entry: string,
		inputPath: string,
		options: { cursor?: string; sliceMs?: number; signal: AbortSignal }
	): Promise<SliceResult>;
	/**
	 * Calls `visit` for each file under the root that differs from the boot's mount: the new or
	 * changed ones with their bytes, the removed ones with null. One file is read at a time. Needs a
	 * plan with `keepWrites`.
	 */
	visitChanges?(visit: (change: SliceChange) => Promise<void>): Promise<void>;
	close(): Promise<void>;
}

/** A file written into the guest outside the tree: the entry script and the job input. */
export interface GuestFile {
	path: string;
	bytes: Uint8Array;
}

/** What an interpreter needs to boot one run. */
export interface BootPlan {
	tree: TreeHandle;
	/**
	 * Directories to create and files to write. A consumer with a pre-packed copy of the tree can
	 * look it up by `tree.digest` and ignore `mount.files`, but must still create every directory.
	 */
	mount: MountPlan;
	/** The bytes of a mounted tree file. */
	read(entry: TreeEntry): Promise<Uint8Array>;
	/** Files an earlier call carried, written after the mount so they win over tree files. Read like mounted files. */
	carried: TreeEntry[];
	/** Tree paths under a carry root that an earlier call removed. */
	removed: string[];
	/** The entry script and the input file. They sit outside every carry root. */
	runFiles: GuestFile[];
	memoryBytes: number;
	cpuMs?: number;
	network?: { allow: readonly string[] };
	/** The interpreter cursor of the call being resumed. */
	cursor?: string;
	/** Stamp the mounted files, so the session can report what the run writes. */
	keepWrites?: boolean;
}

/** Starts PHP. The consumer supplies it: a wasm build, a container, a test double. */
export interface PhpInterpreter {
	capabilities: readonly RuntimeCapability[];
	/**
	 * Boots a session. `prelude` is PHP source that must run before the entry script. It defines
	 * the CLI constants the interpreter lacks.
	 */
	boot(plan: BootPlan, prelude: string): Promise<PhpSession>;
}

/** Options for {@link createWasmRunner}. */
export interface WasmRunnerOptions {
	interpreter: PhpInterpreter;
	host: Pick<Host, 'blobs' | 'trees'>;
	/** Millisecond clock. The deadline is read from it between slices. */
	clock: () => number;
	/** Passed to the interpreter as the length of one slice. */
	sliceMs: number;
	/**
	 * Paths a run may write, tree-relative or absolute in the guest. Default: `sites/default/files`
	 * and `/tmp`, the roots production carries.
	 */
	carryRoots?: readonly string[];
	skip?: SkipRule;
	/** Guest directory for the entry script and input file. Default `/.buildsmith`. */
	runDir?: string;
	onEvent?: (event: BuildEvent) => void;
}

/** The roots production carries between slices. */
export const DEFAULT_CARRY_ROOTS: readonly string[] = ['sites/default/files', '/tmp'];

const encoder = new TextEncoder();
const MAX_CAPTURE = 1024 * 1024;
const EMPTY = new Uint8Array(0);

/**
 * PHP source that defines the CLI constants a non-CLI interpreter lacks, and `BUILDSMITH_INPUT`,
 * the path of the job input file. Each define is skipped when the constant exists, so the same
 * prelude runs under the CLI. `php://stderr` is assumed to open; when it does not, STDERR falls
 * back to an in-memory stream and what is written to it is lost.
 */
export function buildPrelude(inputPath: string): string {
	return [
		'<?php',
		`if (!defined('BUILDSMITH_INPUT')) define('BUILDSMITH_INPUT', ${JSON.stringify(inputPath)});`,
		"if (!defined('STDIN')) define('STDIN', fopen('php://stdin', 'r'));",
		"if (!defined('STDOUT')) define('STDOUT', fopen('php://output', 'w'));",
		"if (!defined('STDERR')) define('STDERR', @fopen('php://stderr', 'w') ?: fopen('php://memory', 'w+'));",
		''
	].join('\n');
}

/** The secret values of a job, by name. Throws `PolicyDenied` when a declared name has no value. */
export function secretValues(job: ExecutionJob): Record<string, string> {
	const names = job.secrets ?? [];
	const out: Record<string, string> = {};
	if (names.length === 0) return out;
	const input = job.input as { secrets?: Record<string, unknown> } | null;
	const given = input?.secrets;
	for (const name of names) {
		const value = given?.[name];
		if (typeof value !== 'string' || value === '') {
			throw new BuildsmithError(
				'PolicyDenied',
				`the job declares the secret ${name} and input.secrets has no value for it`,
				{ stage: 'execute', remedy: `put a non-empty string at input.secrets.${name}` }
			);
		}
		out[name] = value;
	}
	return out;
}

/**
 * Replaces every secret value in `text` with its name in brackets. The JSON-escaped form of each
 * value is replaced too, since a value that holds a quote or a backslash prints that way in JSON
 * and YAML output. The longest form goes first, so a value inside a longer secret is not split.
 */
export function redact(text: string, secrets: Record<string, string>): string {
	let out = text;
	const forms = Object.entries(secrets)
		.flatMap(([name, value]) => [
			{ form: value, name },
			{ form: JSON.stringify(value).slice(1, -1), name }
		])
		.filter(({ form }) => form !== '')
		.sort((a, b) => b.form.length - a.form.length);
	for (const { form, name } of forms) out = out.split(form).join(`[redacted:${name}]`);
	return out;
}

/** The job input as JSON bytes, which is the only place secret values are written. */
export function inputBytes(job: ExecutionJob): Uint8Array {
	const json = JSON.stringify(job.input ?? null);
	if (json === undefined) {
		throw new BuildsmithError('PolicyDenied', 'the job input is not JSON data', {
			stage: 'execute',
			remedy: 'pass plain objects, arrays, strings, numbers, booleans and null'
		});
	}
	return encoder.encode(json);
}

/** Keeps the last `MAX_CAPTURE` characters, which is where a failure message sits. */
export function capture(previous: string, next: string): string {
	const joined = previous + next;
	return joined.length > MAX_CAPTURE ? joined.slice(joined.length - MAX_CAPTURE) : joined;
}

/**
 * Hashes declared outputs into the blob store. A path ending in `/` names a directory: every file
 * under it is stored and keyed by its path, and every directory under it gets a key ending in `/`
 * whose digest is that of empty content. Returns the digests and the declared paths that do not
 * exist.
 */
export async function collectOutputs(
	blobs: BlobStore,
	declared: readonly string[],
	source: OutputSource
): Promise<{ outputs: Record<string, Digest>; missing: string[] }> {
	const outputs: Record<string, Digest> = {};
	const missing: string[] = [];
	const emptyDigest = digestOf('sha256', EMPTY);
	for (const path of declared) {
		if (path.endsWith('/')) {
			const listing = await source.listFiles(path.slice(0, -1));
			for (const dir of listing.dirs) outputs[`${dir.replace(/\/+$/, '')}/`] = emptyDigest;
			for (const file of listing.files) {
				const bytes = await source.readFile(file);
				if (bytes === null) continue;
				outputs[file] = await putBytes(blobs, bytes);
			}
			continue;
		}
		const bytes = await source.readFile(path);
		if (bytes === null) missing.push(path);
		else outputs[path] = await putBytes(blobs, bytes);
	}
	return { outputs, missing };
}

/** Throws `IntegrityMismatch` when a clean exit left a declared output unwritten. */
export function checkOutputs(
	job: ExecutionJob,
	exitCode: number,
	missing: readonly string[]
): void {
	if (missing.length > 0 && exitCode === (job.expectedExit ?? 0)) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`the job finished and did not write ${missing.join(', ')}`,
			{
				stage: 'execute',
				remedy: 'check the script writes every path it declares as an output'
			}
		);
	}
}

/** A carried file as the cursor keeps it: its stored digest and its size, so it can be mounted lazily. */
interface CarriedRecord {
	digest: Digest;
	size: number;
}

interface CursorState {
	v: 2;
	bind: Digest;
	slice: number;
	interp?: string;
	/** Each carried file that differs from the tree, and null for a removed tree file. */
	carried: Record<string, CarriedRecord | null>;
}

function parseCursor(text: string): CursorState {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		value = null;
	}
	const state = value as CursorState | null;
	if (
		state === null ||
		typeof state !== 'object' ||
		state.v !== 2 ||
		typeof state.bind !== 'string' ||
		!Number.isInteger(state.slice) ||
		typeof state.carried !== 'object' ||
		state.carried === null
	) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			'the resume cursor is not one this runner wrote',
			{
				stage: 'execute',
				remedy: 'resume with the cursor of the previous result, unchanged'
			}
		);
	}
	return state;
}

const TIMED_OUT = Symbol('timed out');

/**
 * A runner over an injected PHP interpreter. One `run` call boots once and loops slices until
 * the script finishes, the job's `deadlineMs` passes on the injected clock, or the signal aborts.
 * An early stop returns `done: false` and a cursor that holds the interpreter's position and the
 * digests of every file written under a carry root, so the next call boots, restores them and
 * continues. The deadline is also a timer, so a slice that never returns is abandoned and the
 * call returns the last committed state.
 *
 * Input JSON is written to a file and its path reaches PHP through `BUILDSMITH_INPUT`; nothing
 * goes through a shell. Secret values are read from `input.secrets` for each name in
 * `job.secrets` and are replaced in stdout, stderr, events and errors.
 */
export function createWasmRunner(options: WasmRunnerOptions): Runner {
	const { interpreter, host, clock, sliceMs } = options;
	const carryRoots = options.carryRoots ?? DEFAULT_CARRY_ROOTS;
	const runDir = (options.runDir ?? '/.buildsmith').replace(/\/+$/, '');
	const entryPath = `${runDir}/entry.php`;
	const inputPath = `${runDir}/input.json`;

	async function run(
		job: ExecutionJob,
		tree: TreeHandle,
		signal: AbortSignal
	): Promise<ExecutionResult> {
		const supported = interpreter.capabilities.some(
			(c) =>
				c.language === job.language &&
				(c.operations.includes(job.operation) || c.operations.includes('*'))
		);
		if (!supported) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`the interpreter does not run ${job.language} operation ${job.operation}`,
				{
					stage: 'execute',
					remedy: 'use an interpreter whose capabilities list the operation'
				}
			);
		}
		if (!(job.limits.deadlineMs > 0) || !(job.limits.memoryBytes > 0)) {
			throw new BuildsmithError('PolicyDenied', 'the job limits must be positive', {
				stage: 'execute',
				remedy: 'set limits.deadlineMs and limits.memoryBytes'
			});
		}
		const secrets = secretValues(job);
		const clean = (text: string) => redact(text, secrets);
		const sink = createEventSink(options.onEvent, { clock, minIntervalMs: 0 });
		const emit = (severity: BuildEvent['severity'], message: string, extra = {}) =>
			sink.emit({ task: job.operation, stage: 'execute', severity, message, ...extra });

		const manifest = await host.trees.get(tree.digest);
		if (manifest === null) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				`the tree ${tree.digest} is not in the store`,
				{
					stage: 'execute',
					remedy: 'store the tree before running a job against it'
				}
			);
		}
		const script = await readBytes(host.blobs, job.scriptDigest);
		if (script === null) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				'the entry script is not in the blob store',
				{
					stage: 'execute',
					remedy: 'store the script and pass its digest as scriptDigest'
				}
			);
		}
		const input = inputBytes(job);
		const { secrets: _omitted, ...publicInput } = (job.input ?? {}) as Record<string, unknown>;
		const bind = canonicalDigest({
			operation: job.operation,
			tree: tree.digest,
			script: job.scriptDigest,
			input: publicInput
		});
		const state: CursorState =
			job.resume === undefined
				? { v: 2, bind, slice: 0, carried: {} }
				: parseCursor(job.resume);
		if (state.bind !== bind) {
			throw new BuildsmithError(
				'Conflict',
				'the resume cursor belongs to a different tree, script or input',
				{ stage: 'execute', remedy: 'resume only the job that produced the cursor' }
			);
		}

		// a declared output must survive a cut too, wherever the job writes it
		const directories = job.outputs.filter((path) => path.endsWith('/'));
		const mount = planMount(manifest, {
			carryRoots: [...carryRoots, ...directories],
			skip:
				job.mount === 'all'
					? () => false
					: job.mount === 'assets'
						? assetSkip
						: options.skip
		});
		const kept = [...carryRoots, ...job.outputs.map((path) => path.replace(/\/+$/, ''))];
		const byPath = new Map(manifest.entries.map((e) => [e.path, e]));
		// the carried set as the run starts: tree files under a root, overlaid by the cursor
		const current = new Map<string, CarriedRecord>();
		for (const entry of mount.carried) {
			if (entry.digest) current.set(entry.path, { digest: entry.digest, size: entry.size });
		}
		const carried: TreeEntry[] = [];
		const removed: string[] = [];
		for (const [path, record] of Object.entries(state.carried)) {
			if (record === null) {
				removed.push(path);
				current.delete(path);
				continue;
			}
			carried.push({ path, mode: '100644', size: record.size, digest: record.digest });
			current.set(path, record);
		}

		const startedAt = clock();
		const deadlineAt = startedAt + job.limits.deadlineMs;
		const prelude = buildPrelude(inputPath);
		const plan: BootPlan = {
			tree,
			mount,
			read: async (entry) => {
				const bytes = entry.digest ? await readBytes(host.blobs, entry.digest) : null;
				if (bytes === null) {
					throw new BuildsmithError(
						'IntegrityMismatch',
						`the file ${entry.path} is not in the store`,
						{
							stage: 'execute'
						}
					);
				}
				return bytes;
			},
			carried,
			removed,
			runFiles: [
				{ path: entryPath, bytes: script },
				{ path: inputPath, bytes: input }
			],
			memoryBytes: job.limits.memoryBytes,
			cpuMs: job.limits.cpuMs,
			network: job.network,
			cursor: state.interp,
			keepWrites: job.keepWrites === true
		};
		emit(
			'info',
			`booting ${mount.files.length} files and ${mount.directories.length} directories`,
			{
				files: mount.files.length
			}
		);
		let session: PhpSession;
		try {
			session = await interpreter.boot(plan, prelude);
		} catch (error) {
			throw sessionFailure('boot', error, clean);
		}
		if (job.keepWrites && session.visitChanges === undefined) {
			void session.close().catch(() => undefined);
			throw new BuildsmithError(
				'UnsupportedFeature',
				'the interpreter cannot report the files a job writes',
				{
					stage: 'execute',
					remedy: 'use an interpreter with visitChanges, or drop keepWrites'
				}
			);
		}

		async function commit(changes: readonly SliceChange[]): Promise<void> {
			const before = new Map(
				[...current].map(([path, record]) => [path, record.digest] as const)
			);
			const after = new Map(before);
			const pendingBytes = new Map<string, Uint8Array>();
			for (const change of changes) {
				if (change.bytes === null) {
					after.delete(change.path);
					continue;
				}
				const previous =
					current.get(change.path)?.digest ?? byPath.get(change.path)?.digest;
				const algorithm = previous ? parseDigest(previous).algorithm : 'sha256';
				after.set(change.path, digestOf(algorithm, change.bytes));
				pendingBytes.set(change.path, change.bytes);
			}
			const diff = diffCarried(before, after, kept);
			for (const path of diff.changed) {
				const digest = after.get(path) as Digest;
				const bytes = pendingBytes.get(path) as Uint8Array;
				const stored = await putBytes(host.blobs, bytes, parseDigest(digest).algorithm);
				const record = { digest: stored, size: bytes.byteLength };
				const treeDigest = byPath.get(path)?.digest;
				if (stored === treeDigest) delete state.carried[path];
				else state.carried[path] = record;
				current.set(path, record);
			}
			for (const path of diff.removed) {
				if (byPath.has(path)) state.carried[path] = null;
				else delete state.carried[path];
				current.delete(path);
			}
		}

		// each visited file is stored as it arrives, and kept only as its digest
		async function keep(change: SliceChange): Promise<void> {
			const treeDigest = byPath.get(change.path)?.digest;
			if (change.bytes === null) {
				if (treeDigest === undefined) delete state.carried[change.path];
				else state.carried[change.path] = null;
				return;
			}
			const algorithm = treeDigest ? parseDigest(treeDigest).algorithm : 'sha256';
			// a file PHP only read hashes to its tree digest, and is not stored again
			if (digestOf(algorithm, change.bytes) === treeDigest) {
				delete state.carried[change.path];
				return;
			}
			const stored = await putBytes(host.blobs, change.bytes, algorithm);
			state.carried[change.path] = { digest: stored, size: change.bytes.byteLength };
		}

		const controller = new AbortController();
		const slices = AbortSignal.any([signal, controller.signal]);
		let stdout = '';
		let stderr = '';
		let last: SliceResult | undefined;
		let stopped: 'deadline' | 'abort' | undefined;
		// a slice cut off by the timer may have written files past the committed position
		let discarded = false;
		try {
			for (;;) {
				const remaining = Math.max(deadlineAt - clock(), 1);
				let timer: ReturnType<typeof setTimeout> | undefined;
				const race = new Promise<typeof TIMED_OUT>((resolve) => {
					timer = setTimeout(() => resolve(TIMED_OUT), remaining);
					slices.addEventListener('abort', () => resolve(TIMED_OUT), { once: true });
				});
				const pending = session
					.run(entryPath, inputPath, { cursor: state.interp, sliceMs, signal: slices })
					.catch((error: unknown) => ({ failed: error }));
				const outcome = await Promise.race([pending, race]);
				clearTimeout(timer);
				if (outcome === TIMED_OUT) {
					discarded = true;
					controller.abort();
					stopped = signal.aborted ? 'abort' : 'deadline';
					emit(
						'warn',
						`a slice outlasted the ${stopped}; it is discarded and the call stops`
					);
					break;
				}
				if ('failed' in outcome) throw sessionFailure('slice', outcome.failed, clean);
				last = outcome;
				state.slice++;
				state.interp = outcome.cursor;
				stdout = capture(stdout, clean(outcome.stdout));
				stderr = capture(stderr, clean(outcome.stderr));
				await commit(outcome.changed);
				await job.onSlice?.({
					stdout: clean(outcome.stdout),
					stderr: clean(outcome.stderr)
				});
				emit('debug', `slice ${state.slice} ${outcome.done ? 'finished' : 'cut'}`, {
					files: outcome.changed.length
				});
				if (outcome.done) break;
				if (signal.aborted) {
					stopped = 'abort';
					break;
				}
				if (clock() >= deadlineAt) {
					stopped = 'deadline';
					break;
				}
			}

			if (job.keepWrites && !discarded) await session.visitChanges!(keep);

			const wallMs = Math.max(clock() - startedAt, 0);
			const limits = { memoryBytes: job.limits.memoryBytes, cpuMs: job.limits.cpuMs };
			if (stopped !== undefined || last === undefined || !last.done) {
				emit('info', `stopped at slice ${state.slice}: ${stopped ?? 'cut'}`);
				sink.flush();
				return {
					exitCode: 0,
					done: false,
					cursor: JSON.stringify(state),
					outputs: {},
					stdout,
					stderr,
					wallMs,
					limits
				};
			}
			const { outputs, missing } = await collectOutputs(host.blobs, job.outputs, session);
			checkOutputs(job, last.exit, missing);
			emit('info', `finished with exit ${last.exit}`);
			sink.flush();
			return {
				exitCode: last.exit,
				done: true,
				outputs,
				...(job.keepWrites ? { writes: carriedDigests(state.carried) } : {}),
				stdout,
				stderr,
				wallMs,
				limits
			};
		} finally {
			// a hung session may never close; the abort above is what stops it
			void session.close().catch(() => undefined);
		}
	}

	const capabilities = interpreter.capabilities;
	return { capabilities, run };
}

/** The digest of each carried file, and null for a removed one: what a result reports. */
function carriedDigests(carried: CursorState['carried']): Record<string, Digest | null> {
	return Object.fromEntries(
		Object.entries(carried).map(([path, record]): [string, Digest | null] => [
			path,
			record?.digest ?? null
		])
	);
}

function sessionFailure(
	phase: 'boot' | 'slice',
	error: unknown,
	clean: (text: string) => string
): BuildsmithError {
	if (error instanceof BuildsmithError) return error;
	const message = error instanceof Error ? error.message : String(error);
	return new BuildsmithError('ExecutionRequired', `the PHP ${phase} failed: ${clean(message)}`, {
		stage: 'execute',
		remedy: 'read the message, fix the script or the interpreter, and run the job again',
		retrySafe: false
	});
}
