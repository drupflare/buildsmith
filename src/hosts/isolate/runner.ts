import { BuildsmithError, isBuildsmithError } from '../../core/errors';
import { createEventSink, nextTurn } from '../../core/events';
import type { Digest } from '../../core/hash';
import type {
	BuildEvent,
	BuildSub,
	ExecutionJob,
	ExecutionResult,
	Host,
	Runner,
	TreeEntry,
	TreeHandle
} from '../../core/types';
import { assetSkip, defaultSkip, planMount, type SkipRule } from '../../php/mount';
import {
	capture,
	checkOutputs,
	collectOutputs,
	redact,
	secretValues,
	type OutputSource
} from '../../php/runner';
import { putBytes, readBytes } from '../../storage/cas';
import { assertSafePath } from '../../storage/manifest';
import type { Bundler, IsolateCode, IsolateLoader, IsolateModule } from '../../vite/types';
import { bundleEntry, ISOLATE_OUT, ISOLATE_ROOT, ISOLATE_WORK, MAIN_MODULE } from './bundle';

/** Options for {@link createIsolateRunner}. */
export interface IsolateRunnerOptions {
	/** Starts one isolate per job; a Worker Loader binding or {@link createLocalLoader}. */
	loader: IsolateLoader;
	host: Pick<Host, 'blobs' | 'trees'>;
	/** rolldown's shape: `rolldown` on Node, `@rolldown/workerd` in a Worker. */
	bundler: Bundler;
	/** The Worker compatibility date the isolate runs under. */
	compatibilityDate: string;
	/** Largest total size of the files a job leaves under its output directory. Default 32 MiB. */
	maxOutputBytes?: number;
	/** Receives the job's progress: loading modules, running the plugin, writing outputs, a failure. */
	onEvent?: (event: BuildEvent) => void;
}

type Emit = (severity: BuildEvent['severity'], message: string, sub?: BuildSub) => void;

const DEFAULT_MAX_OUTPUT = 32 * 1024 * 1024;
const TIMED_OUT = 124;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const REGULAR = new Set<TreeEntry['mode']>(['100644', '100755']);

/**
 * A runner for `javascript` `run-module` jobs. The job's `input.entry` names a module in the tree.
 * The entry is bundled with the tree's own imports, every mounted tree file goes in as a module
 * so reads under the root work, and the isolate calls the export named by `input.export` (the
 * default export when it is absent) with `{ root, out, env }`. `root` is a writable copy of the
 * mounted files, so a script can write beside its inputs. Files the export writes under `out`
 * come back as the job's outputs, and with `keepWrites` as the writes over the tree, together
 * with the copy's changed files and its removed ones. The isolate has no bindings and no outbound
 * network; a job that names a network allow list is refused. Each job gets its own isolate, and
 * the runner never reuses one. Core never imports this module.
 */
export function createIsolateRunner(options: IsolateRunnerOptions): Runner {
	const { loader, host, bundler, compatibilityDate, onEvent } = options;
	const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;

	async function run(
		job: ExecutionJob,
		tree: TreeHandle,
		signal: AbortSignal
	): Promise<ExecutionResult> {
		const sink = createEventSink(onEvent);
		let task: string = job.operation;
		const emit: Emit = (severity, message, sub) =>
			sink.emit({
				task,
				stage: 'execute',
				severity,
				message,
				...(sub === undefined ? {} : { sub })
			});
		try {
			return await execute(job, tree, signal, emit, (name) => (task = name));
		} catch (error) {
			emit('error', isBuildsmithError(error) ? error.message : 'the isolate step failed');
			throw error;
		} finally {
			sink.flush();
		}
	}

	async function execute(
		job: ExecutionJob,
		tree: TreeHandle,
		signal: AbortSignal,
		emit: Emit,
		setTask: (name: string) => void
	): Promise<ExecutionResult> {
		if (job.language !== 'javascript' || job.operation !== 'run-module') {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`the isolate runner runs javascript run-module, not ${job.language} ${job.operation}`,
				{ stage: 'execute' }
			);
		}
		if (job.network !== undefined) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				'the isolate runner cannot allow outbound hosts; the allow list is not built',
				{ stage: 'execute', remedy: 'drop job.network; the isolate has no outbound access' }
			);
		}
		if (job.resume !== undefined) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				'the isolate runner cannot resume a job',
				{
					stage: 'execute',
					remedy: 'start the job again without a cursor'
				}
			);
		}
		const started = Date.now();
		const input = (job.input ?? {}) as {
			entry?: unknown;
			export?: unknown;
			env?: Record<string, unknown>;
		};
		if (typeof input.entry !== 'string' || input.entry === '') {
			throw new BuildsmithError('IntegrityMismatch', 'the job input names no entry module', {
				stage: 'execute',
				remedy: 'pass input.entry as a path inside the tree'
			});
		}
		const entry = input.entry.replace(/^\/+/, '');
		if (entry.split('/').includes('..')) {
			throw new BuildsmithError('PolicyDenied', `the entry ${input.entry} leaves the tree`, {
				stage: 'execute'
			});
		}
		setTask(entry);
		const exportName = input.export ?? 'default';
		if (typeof exportName !== 'string' || !IDENTIFIER.test(exportName)) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				`the job input export ${JSON.stringify(exportName)} is not a JavaScript identifier`,
				{
					stage: 'execute',
					remedy: 'pass input.export as the name of an exported function'
				}
			);
		}
		const secrets = secretValues(job);
		const manifest = await host.trees.get(tree.digest);
		if (manifest === null) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				`the tree ${tree.digest} is not in the store`,
				{
					stage: 'execute'
				}
			);
		}
		const files = new Map<string, TreeEntry>(
			manifest.entries.filter((e) => REGULAR.has(e.mode)).map((e) => [e.path, e])
		);
		const entryFile = files.get(entry);
		if (entryFile === undefined) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				`the entry ${entry} is not in the tree`,
				{
					stage: 'execute',
					remedy: 'check input.entry names a regular file in the tree'
				}
			);
		}

		const planned: { path: string; digest: Digest }[] = [];
		for (const file of planMount(manifest, { skip: skipFor(job.mount), carryRoots: [] })
			.files) {
			if (REGULAR.has(file.mode) && file.digest !== undefined) {
				planned.push({ path: file.path, digest: file.digest });
			}
		}
		emit('info', 'loading modules', {
			key: 'modules',
			label: 'modules',
			done: 0,
			total: planned.length,
			unit: 'modules'
		});

		let chunks: Record<string, string>;
		try {
			chunks = await bundleEntry({ bundler, blobs: host.blobs, files, entry, exportName });
		} catch (error) {
			const message = redact(String((error as Error).message), secrets);
			const reason = message.split('\n')[0] ?? '';
			emit('error', `the bundle failed: ${reason}`);
			return failed(job, message, started);
		}

		const modules: Record<string, IsolateModule> = {};
		let read = 0;
		for (const file of planned) {
			const bytes = await readBytes(host.blobs, file.digest);
			if (bytes === null) {
				throw new BuildsmithError('IntegrityMismatch', `${file.path} is not in the store`, {
					stage: 'execute'
				});
			}
			modules[file.path] = toModule(bytes);
			read++;
			emit('debug', 'loading modules', {
				key: 'modules',
				label: 'modules',
				done: read,
				total: planned.length,
				unit: 'modules'
			});
			if (onEvent) await nextTurn();
		}
		for (const [name, code] of Object.entries(chunks)) modules[name] = code;

		const env: Record<string, string> = { ...secrets };
		for (const [name, value] of Object.entries(input.env ?? {})) {
			if (typeof value === 'string') env[name] = value;
		}
		const cpuMs = job.limits.cpuMs;
		const code: IsolateCode = {
			compatibilityDate,
			compatibilityFlags: ['nodejs_compat'],
			mainModule: MAIN_MODULE,
			modules,
			globalOutbound: null,
			...(cpuMs === undefined ? {} : { limits: { cpuMs } })
		};
		const isolate = loader.load(code);
		const body = JSON.stringify({
			root: ISOLATE_ROOT,
			work: ISOLATE_WORK,
			out: ISOLATE_OUT,
			env
		});

		const controller = new AbortController();
		const stop = () => controller.abort();
		signal.addEventListener('abort', stop, { once: true });
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<'deadline'>((resolve) => {
			timer = setTimeout(() => resolve('deadline'), job.limits.deadlineMs);
		});
		let response: Response | null;
		emit('info', 'running the plugin');
		try {
			response = await Promise.race([
				isolate.getEntrypoint().fetch(
					new Request('http://isolate.invalid/run', {
						method: 'POST',
						body,
						signal: controller.signal
					})
				),
				deadline.then(() => {
					controller.abort();
					return null;
				})
			]).catch((error: unknown) => {
				if (controller.signal.aborted) return null;
				throw new BuildsmithError(
					'BudgetExhausted',
					redact(
						`the isolate stopped without a result: ${(error as Error).message}`,
						secrets
					),
					{
						stage: 'execute',
						retrySafe: false,
						remedy:
							cpuMs === undefined
								? 'check the entry for an error the isolate cannot report'
								: `raise limits.cpuMs above ${cpuMs} or make the job smaller`
					}
				);
			});
		} finally {
			clearTimeout(timer);
			signal.removeEventListener('abort', stop);
		}
		if (response === null) {
			emit('error', `stopped after ${job.limits.deadlineMs} ms`);
			return {
				exitCode: TIMED_OUT,
				done: true,
				outputs: {},
				stderr: `stopped after ${job.limits.deadlineMs} ms`,
				wallMs: Date.now() - started,
				limits: { memoryBytes: job.limits.memoryBytes, cpuMs }
			};
		}
		if (!response.ok) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				`the isolate answered ${response.status}`,
				{
					stage: 'execute'
				}
			);
		}
		const reply = await readReply(response);
		const written = new Map<string, Uint8Array>();
		const copied = new Map<string, Uint8Array>();
		let total = 0;
		const admit = (text: string): Uint8Array => {
			const bytes = fromBase64(text);
			total += bytes.byteLength;
			if (total > maxOutput) {
				throw new BuildsmithError(
					'BudgetExhausted',
					`the job wrote more than ${maxOutput} bytes of output`,
					{
						stage: 'execute',
						retrySafe: false,
						remedy: 'write less or raise maxOutputBytes'
					}
				);
			}
			return bytes;
		};
		for (const [path, text] of Object.entries(reply.files)) {
			assertReplyPath(path);
			written.set(path, admit(text));
		}
		for (const [path, text] of Object.entries(reply.changed)) {
			assertReplyPath(path);
			copied.set(path, admit(text));
		}
		for (const path of reply.removed) assertReplyPath(path);

		const expected = outputCount(job.outputs, written);
		emit('info', 'writing outputs', {
			key: 'outputs',
			label: 'outputs',
			done: 0,
			total: expected,
			unit: 'files'
		});
		let collected = 0;
		const source: OutputSource = {
			async readFile(path) {
				const bytes = written.get(path) ?? null;
				collected++;
				emit('debug', 'writing outputs', {
					key: 'outputs',
					label: 'outputs',
					done: collected,
					total: expected,
					unit: 'files'
				});
				if (onEvent) await nextTurn();
				return bytes;
			},
			async listFiles(dir) {
				const prefix = dir === '' ? '' : dir + '/';
				const names = [...written.keys()].filter((p) => p.startsWith(prefix));
				return { files: names.sort(), dirs: [] };
			}
		};
		const { outputs, missing } = await collectOutputs(host.blobs, job.outputs, source);
		const exitCode = reply.exitCode;
		if (exitCode !== (job.expectedExit ?? 0)) {
			emit('error', `the entry exited with code ${exitCode}`);
		}
		checkOutputs(job, exitCode, missing);
		const result: ExecutionResult = {
			exitCode,
			done: true,
			outputs,
			stdout: '',
			stderr: redact(reply.error ?? '', secrets),
			wallMs: Date.now() - started,
			limits: { memoryBytes: job.limits.memoryBytes, cpuMs }
		};
		if (job.keepWrites === true) {
			const changes: [string, Digest | null][] = [];
			const decided = new Set<string>();
			for (const [path, bytes] of written) {
				decided.add(path);
				const digest = await putBytes(host.blobs, bytes);
				if (files.get(path)?.digest !== digest) changes.push([path, digest]);
			}
			// the job's own outputs win over a copy file at the same path
			for (const [path, bytes] of copied) {
				if (decided.has(path)) continue;
				decided.add(path);
				const digest = await putBytes(host.blobs, bytes);
				if (files.get(path)?.digest !== digest) changes.push([path, digest]);
			}
			for (const path of reply.removed) {
				if (!decided.has(path) && files.has(path)) changes.push([path, null]);
			}
			// fromEntries defines each key as data, so a path named __proto__ stays an entry
			result.writes = Object.fromEntries(changes);
		}
		return result;
	}

	async function failed(
		job: ExecutionJob,
		message: string,
		started: number
	): Promise<ExecutionResult> {
		return {
			exitCode: 1,
			done: true,
			outputs: {},
			stderr: capture('', message),
			wallMs: Date.now() - started,
			limits: { memoryBytes: job.limits.memoryBytes, cpuMs: job.limits.cpuMs }
		};
	}

	return { capabilities: [{ language: 'javascript', operations: ['run-module'] }], run };
}

function skipFor(mount: ExecutionJob['mount']): SkipRule {
	if (mount === 'all') return () => false;
	if (mount === 'assets') return assetSkip;
	return defaultSkip;
}

/** Text goes in as text and everything else as bytes, so a read returns what was stored. */
function toModule(bytes: Uint8Array): IsolateModule {
	const text = bytes.includes(0) ? null : new TextDecoder().decode(bytes);
	if (text !== null && !text.includes('\uFFFD')) return { text };
	return { data: bytes.slice().buffer };
}

/** How many files `collectOutputs` reads: each declared path, and each file under a declared directory. */
function outputCount(
	declared: readonly string[],
	written: ReadonlyMap<string, Uint8Array>
): number {
	let count = 0;
	for (const path of declared) {
		if (!path.endsWith('/')) {
			count++;
			continue;
		}
		const dir = path.slice(0, -1);
		const prefix = dir === '' ? '' : dir + '/';
		for (const name of written.keys()) if (name.startsWith(prefix)) count++;
	}
	return count;
}

interface Reply {
	exitCode: number;
	error: string | null;
	files: Record<string, string>;
	/** Copy files the job added or changed, base64 encoded. */
	changed: Record<string, string>;
	/** Tree files the job removed from its copy. */
	removed: string[];
}

/** Parses the isolate's reply. A reply that is not the expected shape fails with a fixed message. */
async function readReply(response: Response): Promise<Reply> {
	const fail = () =>
		new BuildsmithError(
			'IntegrityMismatch',
			'the isolate returned a reply the runner cannot read',
			{
				stage: 'execute',
				remedy: 'check the entry does not replace the runner module or its reply'
			}
		);
	let value: unknown;
	try {
		value = await response.json();
	} catch {
		throw fail();
	}
	const reply = value as Partial<Reply> | null;
	const files = reply?.files;
	const changed: unknown = reply?.changed ?? {};
	const removed: unknown = reply?.removed ?? [];
	if (
		typeof reply !== 'object' ||
		reply === null ||
		typeof reply.exitCode !== 'number' ||
		typeof files !== 'object' ||
		files === null ||
		Object.values(files).some((text) => typeof text !== 'string') ||
		typeof changed !== 'object' ||
		changed === null ||
		Object.values(changed).some((text) => typeof text !== 'string') ||
		!Array.isArray(removed) ||
		removed.some((path) => typeof path !== 'string') ||
		(reply.error !== undefined && reply.error !== null && typeof reply.error !== 'string')
	) {
		throw fail();
	}
	return {
		exitCode: reply.exitCode,
		error: reply.error ?? null,
		files,
		changed: changed as Record<string, string>,
		removed: removed as string[]
	};
}

/** Refuses a path the isolate reports that could leave the tree or name a git control file. */
function assertReplyPath(path: string): void {
	const unsafe =
		path.startsWith('/') || path.split('/').some((segment) => segment.toLowerCase() === '.git');
	if (unsafe) {
		throw new BuildsmithError('PolicyDenied', `the isolate wrote ${JSON.stringify(path)}`, {
			stage: 'execute',
			remedy: 'write only relative paths inside the output directory'
		});
	}
	assertSafePath(path);
}

function fromBase64(text: string): Uint8Array {
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}
