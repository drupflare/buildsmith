import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import type { Digest } from '../core/hash';
import type {
	ExecutionJob,
	ExecutionResult,
	Host,
	Runner,
	TreeEntry,
	TreeHandle,
	TreeManifest
} from '../core/types';
import { putBytes, readBytes } from '../storage/cas';

const MiB = 1024 * 1024;
const ENCODER = new TextEncoder();

/** A base64url secret of `bytes` random bytes. */
export function randomSecret(bytes: number): string {
	const raw = crypto.getRandomValues(new Uint8Array(bytes));
	let text = '';
	for (const byte of raw) text += String.fromCharCode(byte);
	return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The manifest of a stored tree. Throws `IntegrityMismatch` when the store does not hold it. */
export async function storedTree(
	host: Pick<Host, 'trees'>,
	tree: TreeHandle
): Promise<TreeManifest> {
	const manifest = await host.trees.get(tree.digest);
	if (manifest === null) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`the tree ${tree.digest} is not in the store`,
			{ stage: 'plan' }
		);
	}
	return manifest;
}

const STDERR_KEEP = 64 * 1024;

/** Options for {@link runToEnd}. */
export interface RunToEndOptions {
	runner: Runner;
	job: ExecutionJob;
	tree: TreeHandle;
	meter: BudgetMeter;
	signal: AbortSignal;
	maxCalls: number;
}

/**
 * Runs a job to its end, calling the runner again with the cursor each time it cuts the job. The
 * stderr of every call comes back, since a cut job can fail in a call that wrote nothing.
 * Throws `ExecutionRequired` when a cut has no cursor, and `BudgetExhausted` past `maxCalls`.
 */
export async function runToEnd(
	options: RunToEndOptions
): Promise<{ result: ExecutionResult; calls: number; stderr: string }> {
	const { runner, job, tree, meter, signal, maxCalls } = options;
	let resume: string | undefined;
	let calls = 0;
	let stderr = '';
	for (;;) {
		meter.checkDeadline();
		const result = await runner.run({ ...job, resume }, tree, signal);
		calls++;
		stderr = (stderr + (result.stderr ?? '')).slice(-STDERR_KEEP);
		if (result.done) return { result, calls, stderr };
		if (result.cursor === undefined) {
			throw new BuildsmithError(
				'ExecutionRequired',
				'the runner stopped early without a cursor',
				{ stage: 'execute', retrySafe: false }
			);
		}
		if (calls >= maxCalls) {
			throw new BuildsmithError(
				'BudgetExhausted',
				`the job needed more than ${maxCalls} runner calls`,
				{ stage: 'execute', remedy: 'raise maxCalls or lengthen the runner slice' }
			);
		}
		resume = result.cursor;
	}
}

/** Where a PHP job runs and what it may use. Every CMS passes its caller's options through. */
export interface PhpRun {
	runner: Runner;
	host: Pick<Host, 'blobs' | 'trees'>;
	meter: BudgetMeter;
	/** Default 512 MiB of memory and a 10 minute deadline per call. */
	limits?: { memoryBytes?: number; cpuMs?: number; deadlineMs?: number };
	/** Most runner calls before giving up. Default 100000. */
	maxCalls?: number;
	signal?: AbortSignal;
}

/** One trusted PHP script to run against a tree. */
export interface PhpJob {
	/** The operation a runner must list in its capabilities. */
	operation: string;
	script: string;
	tree: TreeHandle;
	input?: unknown;
	/** Names under `input.secrets` whose values the runner keeps out of its output. */
	secrets?: readonly string[];
	/** Tree-relative files and `dir/` paths the job hands back. */
	outputs: readonly string[];
	/** What the job is, for error messages, such as `the Drupal install`. */
	label: string;
	/** Each slice's output, when the runner slices the run. */
	onSlice?: ExecutionJob['onSlice'];
	/** Report every file the job writes under its tree, in `result.writes`. */
	keepWrites?: boolean;
	/** What to mount: `assets` or `all`. Unset, the runner's default rule applies. */
	mount?: 'assets' | 'all';
	remedy?: string;
}

export interface PhpOutcome {
	result: ExecutionResult;
	/** Runner calls it took: more than one means the job was cut and resumed. */
	calls: number;
	scriptDigest: Digest;
}

/**
 * Stores the script, runs it to the end and checks it exited 0. Throws `ExecutionRequired` with
 * the last lines of stderr when it did not.
 */
export async function runPhp(env: PhpRun, job: PhpJob): Promise<PhpOutcome> {
	const scriptDigest = await putBytes(env.host.blobs, ENCODER.encode(job.script));
	const { result, calls, stderr } = await runToEnd({
		runner: env.runner,
		job: {
			operation: job.operation,
			language: 'php',
			target: { os: 'any', arch: 'any', runtime: { name: 'php', version: '*' } },
			scriptDigest,
			input: job.input ?? {},
			...(job.secrets?.length ? { secrets: [...job.secrets] } : {}),
			limits: {
				memoryBytes: env.limits?.memoryBytes ?? 512 * MiB,
				cpuMs: env.limits?.cpuMs,
				// one synchronous wasm call cannot be cut, so a short deadline only discards it
				deadlineMs: env.limits?.deadlineMs ?? 600_000
			},
			outputs: [...job.outputs],
			...(job.onSlice ? { onSlice: job.onSlice } : {}),
			...(job.keepWrites ? { keepWrites: true } : {}),
			...(job.mount ? { mount: job.mount } : {})
		},
		tree: job.tree,
		meter: env.meter,
		signal: env.signal ?? new AbortController().signal,
		maxCalls: env.maxCalls ?? 100_000
	});
	if (result.exitCode !== 0) {
		// stdout holds the message when stderr is silent, such as a WordPress error page
		const lines = (stderr.trim() !== '' ? stderr : (result.stdout ?? '')).trim().split('\n');
		const tail = lines.slice(-8);
		// the exception line sits above a long trace, which the last lines alone would drop.
		// the last one thrown ended the job; warnings and trace frames also name exceptions
		const thrown = lines
			.filter((line) => !/^\s*(#|(PHP )?(Warning|Notice|Deprecated))/.test(line))
			.reverse();
		const cause =
			thrown.find((line) => /Fatal error|Uncaught/.test(line)) ??
			thrown.find((line) => /Exception/.test(line));
		if (cause !== undefined && !tail.includes(cause)) tail.unshift(cause);
		// a step marker is the last place the job reached, so it survives a long tail
		const step = lines.filter((line) => line.startsWith('buildsmith step: ')).pop();
		if (step !== undefined && !tail.includes(step)) tail.unshift(step);
		const reason = tail.join('\n').trim();
		const detail = reason === '' ? ' and printed nothing' : `: ${reason}`;
		throw new BuildsmithError(
			'ExecutionRequired',
			`${job.label} exited with code ${result.exitCode}${detail}`,
			{ stage: 'execute', retrySafe: false, remedy: job.remedy ?? 'read the stderr tail' }
		);
	}
	return { result, calls, scriptDigest };
}

/** The JSON a job wrote at `path`. Throws `IntegrityMismatch` when it wrote none. */
export async function readReport<T>(
	host: Pick<Host, 'blobs'>,
	outcome: PhpOutcome,
	path: string,
	label: string
): Promise<T> {
	const digest = outcome.result.outputs[path];
	const bytes = digest ? await readBytes(host.blobs, digest) : null;
	if (bytes === null) {
		throw new BuildsmithError('IntegrityMismatch', `${label} wrote no report`, {
			stage: 'execute'
		});
	}
	return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

/**
 * The tree with a job's outputs written over it, so the next job starts from what this one left. A
 * `dir/` key adds nothing, and `tmp/` is scratch that stays out of the tree.
 */
export async function overlayOutputs(
	host: Pick<Host, 'blobs' | 'trees'>,
	base: TreeManifest,
	outputs: Record<string, Digest>
): Promise<TreeManifest> {
	const entries = new Map<string, TreeEntry>(base.entries.map((entry) => [entry.path, entry]));
	for (const [path, digest] of Object.entries(outputs)) {
		if (path.endsWith('/') || path.startsWith('tmp/')) continue;
		const bytes = await readBytes(host.blobs, digest);
		if (bytes === null) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				`the output ${path} is not in the store`,
				{ stage: 'execute' }
			);
		}
		entries.set(path, {
			path,
			mode: entries.get(path)?.mode ?? '100644',
			size: bytes.byteLength,
			digest
		});
	}
	return host.trees.put([...entries.values()]);
}
