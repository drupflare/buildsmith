import {
	TarLimitError,
	TarParseError,
	TarPathError,
	TarTypeError,
	untarStream
} from '@drupflare/untarl';
import { gunzip, sniffCompression } from '../archive/gzip';
import { defaultLimits } from '../archive/limits';
import { readZipTree } from '../archive/zip';
import { BudgetMeter } from '../core/budget';
import { verifyPlan } from '../core/canonical';
import { BuildsmithError, toBuildsmithError } from '../core/errors';
import { createEventSink, nextTurn } from '../core/events';
import type { Digest } from '../core/hash';
import type {
	EditRequest,
	FileEdit,
	Host,
	OutcomeKind,
	PackageRequest,
	Plan,
	Receipt,
	RunOptions,
	SourceSpec,
	Task,
	TreeEntry
} from '../core/types';
import type { FileChange } from '../git/changes';
import { commitChanges } from '../git/commit';
import { fetchTree } from '../git/fetch';
import { publicHttpsRemote } from '../git/transport/http';
import { installNpmLock } from '../npm/install';
import { parseBunLock } from '../npm/lock-bun';
import { parsePackageLock } from '../npm/lock-npm';
import { putBytes, readBytes } from '../storage/cas';
import { buildManifest } from '../storage/manifest';
import { CMS_TASKS } from './cms';
import { drupalBootstrap } from './cms/drupal';
import { installComposer } from './composer';
import { assertOnline, fetchArchive, textOf, type Ctx, type EngineHost } from './context';
import { editFields } from './plan';
import { buildReceipt, newAccumulator, outcomeOf } from './receipt';

// relative wall time of each task on a stock drupal build; a kind not listed counts as one
const WEIGHT: Record<string, number> = {
	'composer-install': 17,
	'composer-prepare': 17,
	'drupal-install': 13
};

// the line a task logs as it starts and as it finishes; a kind not listed logs its raw name
const TASK_LOG: Record<string, [start: string, done: string]> = {
	'git-fetch': ['Fetching source from git', 'Fetched source from git'],
	'archive-fetch': ['Downloading source archive', 'Downloaded source archive'],
	'archive-extract': ['Unpacking source archive', 'Unpacked source archive'],
	'tree-load': ['Loading source tree', 'Loaded source tree'],
	'project-inputs': ['Reading project files', 'Read project files'],
	'composer-prepare': ['Preparing Composer project', 'Prepared Composer project'],
	'composer-install': ['Installing Composer packages', 'Installed Composer packages'],
	'npm-install': ['Installing npm packages', 'Installed npm packages'],
	'bun-install': ['Installing Bun packages', 'Installed Bun packages'],
	'wordpress-prepare': ['Preparing WordPress', 'Prepared WordPress'],
	'wordpress-install': ['Installing WordPress', 'Installed WordPress'],
	'joomla-prepare': ['Preparing Joomla', 'Prepared Joomla'],
	'joomla-install': ['Installing Joomla', 'Installed Joomla'],
	'drupal-install': ['Installing Drupal', 'Installed Drupal'],
	'dftb1-bundle': ['Bundling the database', 'Bundled the database'],
	'git-commit': ['Committing edits', 'Committed edits']
};

function taskLog(kind: string, edge: 0 | 1): string {
	const label = TASK_LOG[kind];
	if (label) return label[edge];
	return `${edge === 0 ? 'Running' : 'Finished'} ${kind}`;
}

/**
 * Runs a sealed plan and returns its receipt. A job failure is a receipt with an outcome, never a
 * throw. Tasks already in the host's checkpoint for this plan are skipped. A missing runner gives a
 * `blocked` receipt whose `tree` is the prepared tree, so a later run with a runner resumes there.
 */
export async function run(
	plan: Plan,
	host: EngineHost,
	options: RunOptions = {}
): Promise<Receipt> {
	const clock = host.clock ?? Date.now;
	const started = clock();
	let sent: Promise<unknown> = Promise.resolve();
	const sink = createEventSink((event) => {
		const result = options.onEvent?.(event);
		if (result instanceof Promise) sent = result.catch(() => undefined);
	});
	const acc = newAccumulator();
	const produced = new Map<string, Digest>();
	const done: string[] = [];
	const reuse = { tasksSkipped: 0, bytesReused: 0 };
	const timings: Record<string, number> = {};
	let current: Task | undefined;
	const weigh = (t: Task) => WEIGHT[t.kind] ?? 1;
	const whole = plan.tasks.reduce((sum, t) => sum + weigh(t), 0);
	let behind = 0;
	let failure: unknown;
	let hasFailure = false;

	try {
		if (!verifyPlan(plan)) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				'the plan digest does not match its content',
				{
					stage: 'plan',
					remedy: 'plan the request again'
				}
			);
		}
		assertInstallable(plan);
		const checkpoint = host.checkpoint ? await host.checkpoint.load(plan.digest) : null;
		if (checkpoint) {
			if (checkpoint.planDigest !== plan.digest) {
				throw new BuildsmithError('Conflict', 'the checkpoint belongs to another plan', {
					stage: 'plan',
					remedy: 'start the job from a new plan'
				});
			}
			done.push(...checkpoint.done);
			for (const [key, digest] of Object.entries(checkpoint.outputs))
				produced.set(key, digest);
			Object.assign(acc, checkpoint.receipt);
		}

		const ctx: Ctx = {
			plan,
			host,
			meter: new BudgetMeter(plan.policy.budget, clock),
			...(options.signal ? { signal: options.signal } : {}),
			clock,
			produced,
			acc,
			emit: (task, message) =>
				sink.emit({ task: task.id, stage: task.stage, severity: 'warn', message }),
			step: ({ stage, message, severity, step, sub }) => {
				if (!current) return;
				const fraction = step
					? step.done / step.total
					: sub?.total
						? sub.done / sub.total
						: undefined;
				const progress =
					fraction === undefined
						? undefined
						: (behind + weigh(current) * fraction) / whole;
				sink.emit({
					task: current.id,
					stage,
					severity,
					message,
					...(step ? { step } : {}),
					...(sub ? { sub } : {}),
					...(progress === undefined ? {} : { progress })
				});
				return sent;
			}
		};
		for (const t of plan.tasks) {
			const report = (message: string) =>
				sink.emit({
					task: t.id,
					stage: t.stage,
					severity: 'info',
					message,
					progress: behind / whole
				});
			if (done.includes(t.id)) {
				reuse.tasksSkipped++;
				behind += weigh(t);
				report('reused from checkpoint');
				continue;
			}
			current = t;
			options.signal?.throwIfAborted();
			const taskStart = clock();
			report(taskLog(t.kind, 0));
			// out before a task that may block for its whole length
			if (options.onEvent) {
				await sent;
				await nextTurn();
			}
			const outputs = await executeTask(t, ctx);
			for (const [name, digest] of Object.entries(outputs))
				produced.set(`${t.id}/${name}`, digest);
			done.push(t.id);
			timings[t.id] = clock() - taskStart;
			behind += weigh(t);
			// the last count goes out before the task is marked done, and neither waits
			sink.flush();
			report(taskLog(t.kind, 1));
			sink.flush();
			if (host.checkpoint) {
				await host.checkpoint.save(plan.digest, {
					planDigest: plan.digest,
					done: [...done],
					outputs: Object.fromEntries(produced),
					receipt: { ...acc }
				});
			}
		}
	} catch (cause) {
		hasFailure = true;
		failure = cause;
	}

	let outcome: OutcomeKind = 'complete';
	let error: BuildsmithError | undefined;
	if (hasFailure) {
		if (options.signal?.aborted) {
			outcome = host.checkpoint ? 'checkpointed' : 'cancelled';
		} else {
			error = toBuildsmithError(failure);
			outcome = outcomeOf(error);
		}
		sink.emit({
			task: current?.id ?? 'plan',
			stage: error?.stage ?? current?.stage ?? 'plan',
			severity: 'error',
			message: error?.message ?? 'the job was cancelled'
		});
	}
	sink.flush();
	timings.total = clock() - started;
	const stage = error?.stage ?? current?.stage;
	return buildReceipt({
		plan,
		outcome,
		...(error ? { error } : {}),
		...(stage ? { stage } : {}),
		acc,
		produced,
		reuse,
		timings
	});
}

/** A package ecosystem with no installer gives a `blocked` receipt, so it fails before any task runs. */
function assertInstallable(plan: Plan): void {
	const request = plan.request;
	if (request.kind !== 'package') return;
	if (
		request.ecosystem === 'composer' ||
		request.ecosystem === 'npm' ||
		request.ecosystem === 'bun'
	) {
		return;
	}
	throw new BuildsmithError('UnsupportedFeature', `no installer for ${request.ecosystem}`, {
		stage: 'plan',
		remedy: 'install with a composer, npm or bun lock; pip, cargo and ruby have no installer yet'
	});
}

async function executeTask(t: Task, ctx: Ctx): Promise<Record<string, Digest>> {
	switch (t.kind) {
		case 'git-fetch':
			return gitFetch(ctx);
		case 'archive-fetch':
			return archiveFetch(ctx);
		case 'archive-extract':
			return archiveExtract(ctx);
		case 'tree-load':
			return treeLoad(ctx);
		case 'composer-install':
			return composerPackage(ctx);
		case 'npm-install':
		case 'bun-install':
			return npmPackage(ctx);
		case 'git-commit':
			return gitCommit(ctx);
		default:
			if (CMS_TASKS[t.kind]) return CMS_TASKS[t.kind]!(ctx, t);
			throw new BuildsmithError('UnsupportedFeature', `no executor for ${t.kind}`, {
				stage: t.stage
			});
	}
}

function pin(plan: Plan, key: string): Digest {
	const value = plan.pins[key];
	if (value === undefined) {
		throw new BuildsmithError('Unsatisfiable', `the plan has no pin ${key}`, { stage: 'plan' });
	}
	return value as Digest;
}

function sourceOf(plan: Plan): SourceSpec {
	const request = plan.request;
	if (request.kind === 'source') return request.source;
	if (request.kind === 'provision' && request.source) return request.source;
	throw new BuildsmithError('UnsupportedFeature', `a ${request.kind} request has no source`, {
		stage: 'plan'
	});
}

async function gitFetch(ctx: Ctx): Promise<Record<string, Digest>> {
	const source = sourceOf(ctx.plan) as Extract<SourceSpec, { kind: 'git' }>;
	assertOnline(ctx.plan.policy);
	const fetched = await fetchTree({
		remote: source.remote,
		ref: pin(ctx.plan, 'source.commit'),
		host: ctx.host,
		meter: ctx.meter,
		allowRemote: publicHttpsRemote,
		...(source.paths ? { paths: source.paths } : {}),
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	await ctx.host.trees.put(fetched.manifest.entries);
	return { tree: fetched.manifest.digest };
}

async function archiveFetch(ctx: Ctx): Promise<Record<string, Digest>> {
	const source = sourceOf(ctx.plan) as Extract<SourceSpec, { kind: 'archive' }>;
	const digest = await fetchArchive(
		ctx.host,
		ctx.meter,
		source.url,
		pin(ctx.plan, 'source.archive'),
		{
			policy: ctx.plan.policy,
			...(ctx.signal ? { signal: ctx.signal } : {})
		}
	);
	return { archive: digest };
}

async function archiveExtract(ctx: Ctx): Promise<Record<string, Digest>> {
	const source = sourceOf(ctx.plan) as Extract<SourceSpec, { kind: 'archive' }>;
	const { host } = ctx;
	const bytes = await readBytes(host.blobs, pin(ctx.plan, 'source.archive'));
	if (bytes === null) {
		throw new BuildsmithError('Unsatisfiable', 'the archive is not in the blob store', {
			stage: 'extract',
			remedy: 'fetch the archive first'
		});
	}
	const limits = defaultLimits(ctx.plan.policy.budget);
	const strip = source.strip ?? 0;
	const entries: TreeEntry[] = [];
	const kind = sniffCompression(bytes.subarray(0, 262));
	if (kind === 'zip') {
		for await (const file of readZipTree(bytes, limits, { strip, links: 'keep' })) {
			// a link's bytes are its target; buildManifest refuses one that leaves the tree
			entries.push(
				file.target === undefined
					? await fileEntry(host, file.path, file.bytes, file.mode)
					: {
							path: file.path,
							mode: '120000',
							size: file.bytes.byteLength,
							digest: await putBytes(host.blobs, file.bytes),
							target: file.target
						}
			);
		}
	} else if (kind === 'gzip' || kind === 'tar') {
		const plain =
			kind === 'gzip'
				? gunzip(streamOf(bytes), { maxBytes: limits.expandedBytes })
				: streamOf(bytes);
		try {
			for await (const entry of untarStream(plain, {
				strip,
				links: 'keep',
				maxEntries: limits.entries,
				maxEntryBytes: limits.entryBytes,
				maxTotalBytes: limits.expandedBytes
			})) {
				if (entry.type === 'symlink' && entry.linkTarget !== undefined) {
					const target = new TextEncoder().encode(entry.linkTarget);
					entries.push({
						path: entry.path,
						mode: '120000',
						size: target.byteLength,
						digest: await putBytes(host.blobs, target),
						target: entry.linkTarget
					});
					continue;
				}
				if (entry.type !== 'file') continue;
				entries.push(
					await fileEntry(host, entry.path, await collect(entry.body), entry.mode)
				);
			}
		} catch (cause) {
			throw untarError(cause);
		}
	} else {
		throw new BuildsmithError(
			'UnsupportedFeature',
			'the archive is neither gzip, tar nor zip',
			{
				stage: 'extract',
				remedy: 'use a gzip-compressed tar, a tar or a zip archive'
			}
		);
	}
	const manifest = await buildManifest(entries);
	await host.trees.put(manifest.entries);
	return { tree: manifest.digest };
}

async function treeLoad(ctx: Ctx): Promise<Record<string, Digest>> {
	const digest = pin(ctx.plan, 'source.tree');
	if ((await ctx.host.trees.get(digest)) === null) {
		throw new BuildsmithError('Unsatisfiable', `the tree ${digest} is not in the tree store`, {
			stage: 'verify',
			remedy: 'put the tree into the store before the plan runs'
		});
	}
	return { tree: digest };
}

async function composerPackage(ctx: Ctx): Promise<Record<string, Digest>> {
	const request = ctx.plan.request as PackageRequest;
	const composerText = await textOf(ctx.host, request.manifest.digest, 'the composer.json bytes');
	const lockText = request.lock
		? await textOf(ctx.host, request.lock.digest, 'the composer.lock bytes')
		: undefined;
	const { manifest } = await installComposer(ctx, {
		composerText,
		...(lockText !== undefined ? { lockText } : {}),
		bootstrap: drupalBootstrap
	});
	return { tree: manifest.digest };
}

async function npmPackage(ctx: Ctx): Promise<Record<string, Digest>> {
	const request = ctx.plan.request as PackageRequest;
	if (!request.lock) {
		throw new BuildsmithError('UnsupportedFeature', `${request.ecosystem} needs a lock file`, {
			stage: 'resolve',
			remedy: 'commit the lock file and pin it in the request; resolving without one is not wired'
		});
	}
	const text = await textOf(ctx.host, request.lock.digest, `the ${request.ecosystem} lock bytes`);
	const lock = request.ecosystem === 'bun' ? parseBunLock(text) : parsePackageLock(text);
	const base = request.tree ? await ctx.host.trees.get(request.tree) : null;
	if (request.tree && !base) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`the tree ${request.tree} is not in the tree store`,
			{
				stage: 'layout',
				remedy: 'put the project tree into the store before the plan runs'
			}
		);
	}
	const slash = request.manifest.path.lastIndexOf('/');
	const result = await installNpmLock({
		lock,
		host: ctx.host,
		meter: ctx.meter,
		policy: ctx.plan.policy,
		target: request.target,
		directory: slash < 0 ? '' : request.manifest.path.slice(0, slash),
		dev: request.dev === true,
		...(base ? { base } : {}),
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	await ctx.host.trees.put(result.manifest.entries);
	for (const p of result.selected) {
		ctx.acc.selected.push({
			name: p.name,
			version: p.version,
			provenance: p.provenance,
			...(p.digest ? { digest: p.digest } : {})
		});
	}
	for (const e of result.requiresExecution) {
		ctx.acc.remaining.push(
			`${e.name} ${e.version} has install scripts (${e.scripts.join(', ')}) that were not run`
		);
	}
	ctx.acc.assurance = 'prepared';
	return { tree: result.manifest.digest };
}

async function gitCommit(ctx: Ctx): Promise<Record<string, Digest>> {
	const request = ctx.plan.request as EditRequest;
	const fields = editFields(request);
	assertOnline(ctx.plan.policy);
	const result = await commitChanges({
		remote: request.base.remote,
		request: {
			branch: fields.branch,
			expectedHead: request.base.commit,
			message: request.message ?? 'Update files',
			author: { ...fields.author, date: new Date(ctx.clock()) },
			changes: request.edits.map(editChange)
		},
		host: ctx.host,
		meter: ctx.meter,
		allowRemote: publicHttpsRemote,
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	return { commit: `sha1:${result.commit}` as Digest };
}

function editChange(edit: FileEdit): FileChange {
	switch (edit.op) {
		case 'write':
			return {
				kind: 'write',
				path: edit.path,
				content:
					typeof edit.content === 'string'
						? new TextEncoder().encode(edit.content)
						: edit.content,
				mode: edit.executable ? '100755' : '100644'
			};
		case 'delete':
			return { kind: 'delete', path: edit.path };
		case 'move':
			return { kind: 'rename', from: edit.from, to: edit.to };
		case 'chmod':
			return { kind: 'chmod', path: edit.path, mode: edit.executable ? '100755' : '100644' };
	}
}

async function fileEntry(
	host: Pick<Host, 'blobs'>,
	path: string,
	bytes: Uint8Array,
	mode: number
): Promise<TreeEntry> {
	return {
		path,
		mode: (mode & 0o111) !== 0 ? '100755' : '100644',
		size: bytes.byteLength,
		digest: await putBytes(host.blobs, bytes)
	};
}

function untarError(cause: unknown): unknown {
	if (
		cause instanceof TarLimitError ||
		cause instanceof TarPathError ||
		cause instanceof TarTypeError
	) {
		return new BuildsmithError('PolicyDenied', cause.message, {
			stage: 'extract',
			remedy: 'use an archive within the limits and paths the policy allows',
			cause
		});
	}
	if (cause instanceof TarParseError) {
		return new BuildsmithError('UnsupportedFeature', cause.message, {
			stage: 'extract',
			remedy: 'check the archive is a valid tar',
			cause
		});
	}
	return cause;
}

async function collect(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	return new Uint8Array(await new Response(body).arrayBuffer());
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}
