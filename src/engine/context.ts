import type { DrupalDatabase } from '../cms/drupal/install';
import type { JoomlaDatabase } from '../cms/joomla/install';
import { guardedRequest } from '../composer/http';
import type { TokenSource } from '../composer/php-scan';
import type { BudgetMeter } from '../core/budget';
import { BuildsmithError, type Stage } from '../core/errors';
import type { Digest } from '../core/hash';
import type {
	BuildEvent,
	Host,
	Plan,
	PlanOptions,
	ProvisionRequest,
	Runner,
	SourceSpec,
	Target,
	Task,
	TreeManifest
} from '../core/types';
import { buildLsRefsRequest, parseLsRefs } from '../git/refs';
import { createHttpGitTransport, publicHttpsRemote } from '../git/transport/http';
import { readBytes } from '../storage/cas';
import type { DbExporter } from '../storage/sqlite-dump';
import type { Accumulator } from './receipt';

/**
 * The host a plan or run needs. `exporter` is read for `export` requests and `tokenize` for
 * composer installs, which scan classes with it. `adminPassword` and `database` are secrets an
 * install reads here, so that neither is written into a plan or a receipt.
 */
export type EngineHost = Host & {
	exporter?: DbExporter;
	tokenize?: TokenSource;
	/** The password a provisioned site's administrator gets. Without it one is generated. */
	adminPassword?: string;
	/**
	 * A database driver other than core sqlite for a Drupal install, such as the one a Durable
	 * Object uses. The install then writes no database file.
	 */
	drupalDatabase?: DrupalDatabase;
	/** The MySQL or MariaDB database a Joomla install writes to. */
	database?: JoomlaDatabase;
	/** The driver map `bakeDriver` packs for WordPress. A WordPress install needs it. */
	wordpressDriver?: Readonly<Record<string, string>>;
};

/** Target for a request with no platform of its own: an edit or a bundle export. */
export const ANY_TARGET: Target = {
	os: 'any',
	arch: 'any',
	runtime: { name: 'none', version: '0' }
};

export const COMMIT = /^[0-9a-f]{40}$/;

/** What planning reads and writes. */
export interface PlanContext {
	host: EngineHost;
	meter: BudgetMeter;
	pins: Record<string, string>;
	policy: PlanOptions['policy'];
	signal?: AbortSignal;
}

/** What a task runs with. */
export interface Ctx {
	plan: Plan;
	host: EngineHost;
	meter: BudgetMeter;
	signal?: AbortSignal;
	clock: () => number;
	produced: Map<string, Digest>;
	acc: Accumulator;
	emit: (task: Task, message: string) => void;
	/** Reports a counted step of the running task, such as one package of many. */
	step: (event: BuildEvent) => unknown;
}

export type Executor = (ctx: Ctx, task: Task) => Promise<Record<string, Digest>>;

/** How one CMS answers a `provision` request: the tasks it plans and the code that runs them. */
export interface CmsProvision {
	plan(
		request: ProvisionRequest,
		ctx: PlanContext
	): Promise<{ tasks: Task[]; operations: string[]; policy?: PlanOptions['policy'] }>;
	/** Executors by task kind. */
	tasks: Record<string, Executor>;
}

export function task(
	id: string,
	stage: Stage,
	kind: string,
	fields: {
		needs?: string[];
		inputs: readonly string[];
		outputs: readonly string[];
		key: string;
		requests?: number;
	}
): Task {
	return {
		id,
		stage,
		kind,
		needs: fields.needs ?? [],
		inputs: fields.inputs,
		outputs: fields.outputs,
		idempotencyKey: fields.key,
		estimate: { bytes: 0, requests: fields.requests ?? 0, memoryBytes: 0 }
	};
}

/** The site name every `provision` request carries. */
export function siteName(request: ProvisionRequest): string {
	const site = (request.input as { site?: { name?: unknown } } | undefined)?.site;
	if (typeof site?.name !== 'string' || site.name === '') {
		throw new BuildsmithError('Unsatisfiable', 'a provision request needs input.site.name', {
			stage: 'plan',
			remedy: 'pass input.site with a name'
		});
	}
	return site.name;
}

/** Throws `NetworkFailure` when the policy is offline. Called before any network read. */
export function assertOnline(policy: PlanOptions['policy']): void {
	if (policy.offline) {
		throw new BuildsmithError(
			'NetworkFailure',
			'the policy is offline and this step needs the network',
			{
				stage: 'fetch',
				remedy: 'run with the input already in the blob store, or lift offline'
			}
		);
	}
}

/** The archive and Git inputs a `source` or `provision` request reads, as tasks ending in `source.tree`. */
export async function planSource(source: SourceSpec, ctx: PlanContext): Promise<Task[]> {
	if (source.kind === 'git') {
		const commit = await resolveCommit(source.remote, source.ref, ctx);
		ctx.pins['source.commit'] = commit;
		return [
			task('source.tree', 'fetch', 'git-fetch', {
				inputs: [source.remote, commit],
				outputs: ['tree'],
				key: `git:${source.remote}#${commit}:${(source.paths ?? []).join(',')}`,
				requests: 1
			})
		];
	}
	if (source.kind === 'archive') {
		const digest = await fetchArchive(ctx.host, ctx.meter, source.url, source.integrity, ctx);
		ctx.pins['source.archive'] = digest;
		const strip = source.strip ?? 0;
		return [
			task('source.archive', 'fetch', 'archive-fetch', {
				inputs: [source.url],
				outputs: ['archive'],
				key: `archive:${digest}`,
				requests: 1
			}),
			task('source.tree', 'extract', 'archive-extract', {
				needs: ['source.archive'],
				inputs: [digest],
				outputs: ['tree'],
				key: `tree:${digest}:strip=${strip}`
			})
		];
	}
	ctx.pins['source.tree'] = source.digest;
	return [
		task('source.tree', 'verify', 'tree-load', {
			inputs: [source.digest],
			outputs: ['tree'],
			key: `tree:${source.digest}`
		})
	];
}

/** Resolves a branch, tag or HEAD to a commit ID through the Git smart HTTP ref listing. */
async function resolveCommit(remote: string, ref: string, ctx: PlanContext): Promise<string> {
	if (COMMIT.test(ref)) return ref;
	assertOnline(ctx.policy);
	const transport = createHttpGitTransport({
		fetch: ctx.host.fetch,
		credentials: ctx.host.credentials,
		allowRemote: publicHttpsRemote,
		maxBytes: 1 << 20,
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	await (await transport.discover(remote, { version: 2 })).cancel();
	const listing = await parseLsRefs(
		await transport.upload(
			remote,
			buildLsRefsRequest({ refPrefixes: ['HEAD', 'refs/heads/', 'refs/tags/'], peel: true }),
			{ version: 2 }
		)
	);
	for (const name of [ref, `refs/heads/${ref}`, `refs/tags/${ref}`]) {
		const commit = listing.peeled.get(name) ?? listing.refs.get(name);
		if (commit !== undefined && COMMIT.test(commit)) return commit;
	}
	throw new BuildsmithError('Unsatisfiable', `the remote has no ref named ${ref}`, {
		stage: 'resolve',
		remedy: 'check the branch, tag or commit name'
	});
}

/**
 * Stores an archive in the blob store and returns its digest. An archive already held under its
 * expected digest is not fetched again.
 */
export async function fetchArchive(
	host: EngineHost,
	meter: BudgetMeter,
	url: string,
	expected: Digest | undefined,
	ctx: { policy: PlanOptions['policy']; signal?: AbortSignal }
): Promise<Digest> {
	if (expected !== undefined && (await host.blobs.has(expected))) return expected;
	assertOnline(ctx.policy);
	const response = await guardedRequest(host, url, {
		meter,
		allowRemote: publicHttpsRemote,
		maxBytes: ctx.policy.budget.maxTransferBytes,
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	if (!response.ok || response.body === null) {
		throw new BuildsmithError(
			'NetworkFailure',
			`the archive request returned ${response.status}`,
			{
				stage: 'fetch',
				remedy: 'check the URL and retry'
			}
		);
	}
	const counted = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				meter.spend('transfer', chunk.byteLength);
				controller.enqueue(chunk);
			}
		})
	);
	return host.blobs.putVerified(expected, counted);
}

/** Reads a blob as text, or throws `Unsatisfiable` when the store does not hold it. */
export async function textOf(
	host: Pick<Host, 'blobs'>,
	digest: Digest,
	what: string
): Promise<string> {
	const bytes = await readBytes(host.blobs, digest);
	if (bytes === null) {
		throw new BuildsmithError('Unsatisfiable', `${what} is not in the blob store`, {
			stage: 'fetch',
			remedy: 'put the bytes into the blob store before the plan runs'
		});
	}
	return new TextDecoder().decode(bytes);
}

export async function treeOf(ctx: Ctx, taskId: string): Promise<TreeManifest> {
	const digest = ctx.produced.get(`${taskId}/tree`);
	const manifest = digest ? await ctx.host.trees.get(digest) : null;
	if (!manifest) {
		throw new BuildsmithError('Unsatisfiable', `task ${taskId} left no tree in the store`, {
			stage: 'layout'
		});
	}
	return manifest;
}

export function pinnedOutput(ctx: Ctx, taskId: string, name: string): Digest {
	const digest = ctx.produced.get(`${taskId}/${name}`);
	if (digest === undefined) {
		throw new BuildsmithError('Unsatisfiable', `task ${taskId} left no ${name} output`, {
			stage: 'layout'
		});
	}
	return digest;
}

/** The host's runner, when it lists `operation` or `*`. Throws `ExecutionRequired` otherwise. */
export function requireRunner(ctx: Ctx, operation: string): Runner {
	const runner = ctx.host.runner;
	const capable = runner?.capabilities.some(
		(c) =>
			c.language === 'php' && (c.operations.includes(operation) || c.operations.includes('*'))
	);
	if (!runner || !capable) {
		throw new BuildsmithError('ExecutionRequired', `no runner offers ${operation} for php`, {
			stage: 'execute',
			remedy: `give the host a PHP runner that lists ${operation}, then run the plan again`,
			detail: { capability: { language: 'php', operations: [operation] } }
		});
	}
	return runner;
}

/** Records a finished install on the receipt. */
export function recordInstall(
	ctx: Ctx,
	operation: string,
	started: number,
	exitCode: number
): void {
	ctx.acc.execution.push({ operation, wallMs: ctx.clock() - started, exitCode });
	ctx.acc.assurance = 'initialized';
	ctx.acc.remaining.push('verify the installed site before it is deployed');
}
