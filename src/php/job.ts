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
 * Runs a job to its end, calling the runner again with the cursor each time it cuts the job.
 * Throws `ExecutionRequired` when a cut has no cursor, and `BudgetExhausted` past `maxCalls`.
 */
export async function runToEnd(
	options: RunToEndOptions
): Promise<{ result: ExecutionResult; calls: number }> {
	const { runner, job, tree, meter, signal, maxCalls } = options;
	let resume: string | undefined;
	let calls = 0;
	for (;;) {
		meter.checkDeadline();
		const result = await runner.run({ ...job, resume }, tree, signal);
		calls++;
		if (result.done) return { result, calls };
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
	const { result, calls } = await runToEnd({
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
			...(job.onSlice ? { onSlice: job.onSlice } : {})
		},
		tree: job.tree,
		meter: env.meter,
		signal: env.signal ?? new AbortController().signal,
		maxCalls: env.maxCalls ?? 100_000
	});
	if (result.exitCode !== 0) {
		const lines = (result.stderr ?? '').trim().split('\n');
		const tail = lines.slice(-8);
		// the exception line sits above a long trace, which the last lines alone would drop
		const cause = lines.find((line) => /Fatal error|Uncaught|Exception/.test(line));
		if (cause !== undefined && !tail.includes(cause)) tail.unshift(cause);
		throw new BuildsmithError(
			'ExecutionRequired',
			`${job.label} exited with code ${result.exitCode}: ${tail.join('\n')}`,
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
