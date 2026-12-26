import { TarLimitError, untarStream } from '@drupflare/untarl';
import { gunzip, sniffCompression } from '../archive/gzip';
import { defaultLimits, type ArchiveLimits } from '../archive/limits';
import { applyPatch, parseUnifiedDiff, stripPath } from '../archive/patch';
import { readZipTree } from '../archive/zip';
import { drain, guardedStream, toHttps } from '../composer/http';
import type { PatchOutcome } from '../composer/install';
import type { PatchSpec } from '../composer/patches';
import { BudgetMeter, defaultBudget } from '../core/budget';
import { BuildsmithError, isBuildsmithError, type ErrorCode } from '../core/errors';
import type { Digest } from '../core/hash';
import type { Budget, Host, Policy, Provenance, TreeEntry, TreeManifest } from '../core/types';
import { fetchTree } from '../git/fetch';
import { publicHttpsRemote } from '../git/transport/http';
import { putBytes, readBytes } from '../storage/cas';
import { assertLinksStayInside } from '../storage/links';
import { assertSafePath, buildManifest } from '../storage/manifest';
import { sha256 } from '../utils/hash';
import { defaultTarballUrl, patchKeyOf, type MakePlan, type PlanEntry } from './plan';

const PATCH_MAX_BYTES = 1 << 20;
const HISTORY_MAX_BYTES = 8 << 20;
const SNIFF_BYTES = 262;

/** Failures that cost one entry its place in the tree. Anything else stops the build. */
const FETCH_FAILURES: ReadonlySet<ErrorCode> = new Set([
	'NetworkFailure',
	'Unsatisfiable',
	'PolicyDenied',
	'AuthRequired',
	'UnsupportedFeature'
]);

export interface MaterializeOptions {
	plan: MakePlan;
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	/** Job limits. Default is the `economy` budget. */
	budget?: Budget;
	/** Patch handling. Default applies every patch and stops the build on one that fails. */
	policy?: Pick<Policy, 'patches'>;
	allowRemote?: (url: URL) => boolean;
	/** Reads a patch kept in the project, named by a `local:<path>` patch URL. */
	patchSources?: (path: string) => Promise<Uint8Array>;
	signal?: AbortSignal;
}

/** One project, library or core, as it landed in the tree. */
export interface MaterializedEntry {
	name: string;
	kind: PlanEntry['kind'];
	destination: string;
	/** Where the bytes came from: a drupal.org release, a plain archive URL, or a git repository. */
	source: PlanEntry['download'];
	url?: string;
	/** The release name or version for drupal.org, the revision, tag or branch for git. */
	pin: string;
	provenance: Provenance;
	/** Digest of the archive the entry was extracted from. Absent for git. */
	archive?: Digest;
	/** The commit a git entry resolved to. */
	commit?: string;
	/** Set when no version was named and the release was read from drupal.org's release history. */
	chosenBy?: 'recommended';
	files: number;
}

export interface MaterializeWarning {
	name: string;
	reason: string;
}

export interface MaterializeResult {
	manifest: TreeManifest;
	entries: MaterializedEntry[];
	/** Entries left out because they could not be fetched. Core never appears here. */
	warnings: MaterializeWarning[];
	patches: PatchOutcome[];
}

interface Context {
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	limits: ArchiveLimits;
	allowRemote: (url: URL) => boolean;
	branch: string;
	signal?: AbortSignal;
}

interface Staged {
	/** Paths relative to the entry's destination. */
	entries: TreeEntry[];
	provenance: Provenance;
	pin: string;
	archive?: Digest;
	commit?: string;
	url?: string;
	chosenBy?: 'recommended';
}

/**
 * Builds the tree a make plan describes. Core goes at the root, projects and libraries at their
 * destinations. Each archive is fetched once, stored in the blob store, extracted under the job's
 * limits, and placed; git entries are fetched at their pinned revision. Patches apply to their
 * entry after it lands. An entry that cannot be fetched becomes a warning that names it, and the
 * build goes on. Core, integrity and budget failures, and a path written twice, throw.
 */
export async function materialize(options: MaterializeOptions): Promise<MaterializeResult> {
	const budget = options.budget ?? defaultBudget('economy');
	const meter = new BudgetMeter(budget);
	const ctx: Context = {
		host: options.host,
		meter,
		limits: defaultLimits(budget),
		allowRemote: options.allowRemote ?? publicHttpsRemote,
		branch: options.plan.branch,
		...(options.signal ? { signal: options.signal } : {})
	};
	const policy = options.policy?.patches ?? { mode: 'apply', onFailure: 'exit' };
	const { plan } = options;
	const byPath = new Map<string, TreeEntry>();
	const owner = new Map<string, string>();
	const entries: MaterializedEntry[] = [];
	const warnings: MaterializeWarning[] = [];
	const patches: PatchOutcome[] = [];
	const all = [...(plan.core ? [plan.core] : []), ...plan.projects, ...plan.libraries];

	for (const entry of all) {
		let staged: Staged;
		try {
			staged = await stage(entry, ctx);
		} catch (error) {
			if (entry.kind === 'core' || !isFetchFailure(error)) throw error;
			warnings.push({ name: entry.name, reason: messageOf(error) });
			continue;
		}
		const destination = entry.destination;
		for (const file of staged.entries) {
			const path = destination === '.' ? file.path : `${destination}/${file.path}`;
			assertSafePath(path);
			const prior = owner.get(path);
			if (prior !== undefined && prior !== entry.name && entry.overwrite === undefined) {
				throw new BuildsmithError(
					'Conflict',
					`${path} is written by ${prior} and ${entry.name}`,
					{
						stage: 'layout',
						remedy: 'set overwrite on the later entry, or change its destination'
					}
				);
			}
			meter.spend('files');
			meter.spend('expanded', file.size);
			owner.set(path, entry.name);
			byPath.set(path, { ...file, path });
		}
		const outcomes = await applyPatches(entry, destination, {
			ctx,
			byPath,
			patches: options.plan.patches.get(patchKeyOf(entry)) ?? [],
			policy,
			...(options.patchSources ? { patchSources: options.patchSources } : {})
		});
		patches.push(...outcomes);
		entries.push({
			name: entry.name,
			kind: entry.kind,
			destination,
			source: entry.download,
			...(staged.url !== undefined ? { url: staged.url } : {}),
			pin: staged.pin,
			provenance: staged.provenance,
			...(staged.archive !== undefined ? { archive: staged.archive } : {}),
			...(staged.commit !== undefined ? { commit: staged.commit } : {}),
			...(staged.chosenBy !== undefined ? { chosenBy: staged.chosenBy } : {}),
			files: staged.entries.length
		});
	}

	const tree = [...byPath.values()];
	assertLinksStayInside(tree);
	return { manifest: await buildManifest(tree), entries, warnings, patches };
}

function isFetchFailure(error: unknown): boolean {
	return isBuildsmithError(error) && FETCH_FAILURES.has(error.code);
}

/** The error's message, with the cause's message after it when there is one. */
function messageOf(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	return error.cause instanceof Error
		? `${error.message}: ${error.cause.message}`
		: error.message;
}

function stage(entry: PlanEntry, ctx: Context): Promise<Staged> {
	return entry.download === 'git' ? stageGit(entry, ctx) : stageArchive(entry, ctx);
}

async function stageGit(entry: PlanEntry, ctx: Context): Promise<Staged> {
	if (entry.url === undefined) {
		throw new BuildsmithError('Unsatisfiable', `${entry.name} names no git remote`, {
			stage: 'fetch',
			remedy: 'add a url to the git download'
		});
	}
	const ref = entry.pin.value ?? 'HEAD';
	const fetched = await fetchTree({
		remote: entry.url,
		ref,
		host: ctx.host,
		meter: ctx.meter,
		allowRemote: ctx.allowRemote,
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	return {
		entries: fetched.manifest.entries.map((file) => ({ ...file })),
		provenance: entry.pin.kind === 'revision' ? 'pinned-commit' : 'trust-on-first-use',
		pin: ref,
		commit: fetched.commit,
		url: entry.url
	};
}

async function stageArchive(entry: PlanEntry, ctx: Context): Promise<Staged> {
	const recommended =
		entry.download === 'drupal-org' && entry.url === undefined && entry.version === undefined
			? await recommendedRelease(entry.name, ctx)
			: undefined;
	const url = recommended !== undefined ? defaultTarballUrl({ release: recommended }) : entry.url;
	if (url === undefined) {
		throw new BuildsmithError('Unsatisfiable', `${entry.name} has no archive URL`, {
			stage: 'fetch',
			remedy: 'pin a release that exists on drupal.org, or give the file a url'
		});
	}
	const body = await guardedStream(ctx.host, toHttps(url), {
		meter: ctx.meter,
		allowRemote: ctx.allowRemote,
		maxBytes: ctx.meter.budget.maxTransferBytes,
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	if (body === null) {
		throw new BuildsmithError('NetworkFailure', `${url} is not on the server`, {
			stage: 'fetch',
			remedy: 'check the release or URL still exists'
		});
	}
	const archive = await ctx.host.blobs.putVerified(undefined, body);
	const bytes = await readBytes(ctx.host.blobs, archive);
	if (!bytes) {
		throw new BuildsmithError('Unsatisfiable', `${archive} is missing from the store`, {
			stage: 'fetch'
		});
	}
	ctx.meter.reserve(bytes.byteLength);
	try {
		const single =
			entry.download === 'file' ? new URL(url).pathname.split('/').at(-1) : undefined;
		return {
			entries: await extract(bytes, ctx, single),
			provenance: 'trust-on-first-use',
			pin: recommended ?? entry.release ?? entry.pin.value ?? '',
			archive,
			url,
			...(recommended !== undefined ? { chosenBy: 'recommended' as const } : {})
		};
	} finally {
		ctx.meter.release(bytes.byteLength);
	}
}

/**
 * The release a drupal.org project with no version gets: the newest published release on the make's
 * branch that has no extra suffix (dev, alpha, beta, rc), by major and then patch number.
 */
async function recommendedRelease(name: string, ctx: Context): Promise<string> {
	const url = toHttps(`https://updates.drupal.org/release-history/${name}/${ctx.branch}`);
	const body = await guardedStream(ctx.host, url, {
		meter: ctx.meter,
		allowRemote: ctx.allowRemote,
		maxBytes: HISTORY_MAX_BYTES,
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	if (body === null) {
		throw new BuildsmithError('NetworkFailure', `${url} is not on the server`, {
			stage: 'fetch',
			remedy: 'check the project name and core branch'
		});
	}
	const xml = new TextDecoder().decode(await drain(body));
	let best: { version: string; major: number; patch: number } | undefined;
	for (const [, release] of xml.matchAll(/<release>([\s\S]*?)<\/release>/g)) {
		if (release === undefined || /<version_extra>/.test(release)) continue;
		if (!/<status>published<\/status>/.test(release)) continue;
		const version = /<version>([^<]+)<\/version>/.exec(release)?.[1];
		const major = Number(/<version_major>(\d+)</.exec(release)?.[1]);
		const patch = Number(/<version_patch>(\d+)</.exec(release)?.[1]);
		if (version === undefined || Number.isNaN(major) || Number.isNaN(patch)) continue;
		if (
			best === undefined ||
			major > best.major ||
			(major === best.major && patch > best.patch)
		) {
			best = { version, major, patch };
		}
	}
	if (best === undefined) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`${name} has no stable release for ${ctx.branch}`,
			{
				stage: 'fetch',
				remedy: 'name a version for the project in the make file'
			}
		);
	}
	return `${name}-${best.version}`;
}

/** Extracts a release archive, stripping its single top directory, and stores each file. */
async function extract(
	bytes: Uint8Array,
	ctx: Context,
	single: string | undefined
): Promise<TreeEntry[]> {
	const kind = sniffCompression(bytes.subarray(0, SNIFF_BYTES));
	const out: TreeEntry[] = [];
	const add = async (path: string, body: Uint8Array, mode: number) => {
		assertSafePath(path);
		out.push({
			path,
			mode: (mode & 0o111) !== 0 ? '100755' : '100644',
			size: body.byteLength,
			digest: await putBytes(ctx.host.blobs, body)
		});
	};
	try {
		if (kind === 'zip') {
			for await (const file of readZipTree(bytes, ctx.limits, { strip: 'auto' })) {
				await add(file.path, file.bytes, file.mode);
			}
		} else if (kind === 'gzip' || kind === 'tar') {
			const plain =
				kind === 'gzip'
					? gunzip(streamOf(bytes), { maxBytes: ctx.limits.expandedBytes })
					: streamOf(bytes);
			for await (const entry of untarStream(plain, {
				strip: 1,
				links: 'keep',
				maxEntries: ctx.limits.entries,
				maxEntryBytes: ctx.limits.entryBytes,
				maxTotalBytes: ctx.limits.expandedBytes
			})) {
				if (entry.type === 'symlink' && entry.linkTarget !== undefined) {
					assertSafePath(entry.path);
					out.push({
						path: entry.path,
						mode: '120000',
						size: entry.linkTarget.length,
						target: entry.linkTarget
					});
					continue;
				}
				if (entry.type !== 'file') continue;
				await add(entry.path, await drain(entry.body), entry.mode);
			}
		} else if (single !== undefined && single !== '') {
			await add(single, bytes, 0o644);
		} else {
			throw new BuildsmithError(
				'UnsupportedFeature',
				'archive is neither gzip, tar nor zip',
				{
					stage: 'extract',
					remedy: 'use a release archive'
				}
			);
		}
	} catch (error) {
		if (error instanceof TarLimitError) {
			throw new BuildsmithError('BudgetExhausted', error.message, {
				stage: 'extract',
				cause: error
			});
		}
		throw error;
	}
	return out;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new Response(bytes as Uint8Array<ArrayBuffer>).body as ReadableStream<Uint8Array>;
}

interface PatchContext {
	ctx: Context;
	byPath: Map<string, TreeEntry>;
	patches: readonly PatchSpec[];
	policy: NonNullable<Policy['patches']>;
	patchSources?: (path: string) => Promise<Uint8Array>;
}

/** Applies each patch of an entry under its destination, in order, through the patch engine. */
async function applyPatches(
	entry: PlanEntry,
	destination: string,
	pc: PatchContext
): Promise<PatchOutcome[]> {
	const outcomes: PatchOutcome[] = [];
	const off =
		pc.policy.mode === 'skip'
			? 'patches are disabled by policy'
			: pc.policy.skipPackages?.includes(entry.name)
				? 'package is listed in skipPackages'
				: undefined;
	for (const spec of pc.patches) {
		const base = { package: entry.name, description: spec.description, url: spec.url };
		if (off !== undefined) {
			outcomes.push({ ...base, status: 'skipped', reason: off });
			continue;
		}
		outcomes.push(await applyOne(spec, base, entry, destination, pc));
	}
	return outcomes;
}

async function applyOne(
	spec: PatchSpec,
	base: { package: string; description: string; url: string },
	entry: PlanEntry,
	destination: string,
	pc: PatchContext
): Promise<PatchOutcome> {
	const fail = (reason: string): PatchOutcome => {
		if (pc.policy.onFailure === 'exit') {
			throw new BuildsmithError(
				'Conflict',
				`patch ${JSON.stringify(spec.description)} for ${entry.name} does not apply: ${reason}`,
				{
					stage: 'transform',
					remedy: 'update the patch, or set patches.onFailure to tolerate'
				}
			);
		}
		return { ...base, status: 'failed', reason };
	};

	let bytes: Uint8Array;
	try {
		bytes = await patchBytes(spec, pc);
	} catch (error) {
		if (isBuildsmithError(error, 'BudgetExhausted')) throw error;
		return fail(messageOf(error));
	}
	const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	const parsed = parseUnifiedDiff(text);
	if (!parsed.ok) return fail(parsed.reason);

	const files = new Map<string, string>();
	try {
		const paths = new Set(
			parsed.files.flatMap((file) =>
				[file.oldPath, file.newPath].flatMap((path) =>
					path === null ? [] : [stripPath(path, file.bare ? 0 : spec.depth)]
				)
			)
		);
		for (const path of paths) {
			const current = pc.byPath.get(joined(destination, path));
			if (current?.digest === undefined) continue;
			const body = await readBytes(pc.ctx.host.blobs, current.digest);
			if (body)
				files.set(
					path,
					new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)
				);
		}
	} catch (error) {
		return fail(messageOf(error));
	}

	const result = applyPatch(files, text, spec.depth);
	if (!result.ok) {
		const where = result.file === undefined ? '' : ` in ${result.file}`;
		return fail(`${result.reason}${where}`);
	}
	for (const path of result.changed) {
		const full = joined(destination, path);
		const next = result.files.get(path);
		const prior = pc.byPath.get(full);
		if (next === undefined) {
			pc.byPath.delete(full);
			continue;
		}
		const body = new TextEncoder().encode(next);
		pc.byPath.set(full, {
			path: full,
			mode: prior?.mode ?? '100644',
			size: body.byteLength,
			digest: await putBytes(pc.ctx.host.blobs, body)
		});
	}
	return { ...base, sha256: await sha256(bytes), status: 'applied' };
}

async function patchBytes(spec: PatchSpec, pc: PatchContext): Promise<Uint8Array> {
	if (spec.url.startsWith('local:')) {
		const path = spec.url.slice('local:'.length);
		assertSafePath(path);
		if (pc.patchSources === undefined) {
			throw new BuildsmithError(
				'Unsatisfiable',
				`${path} is a project file and no patchSources were given`,
				{
					stage: 'fetch',
					remedy: 'pass patchSources to read patch files from the project'
				}
			);
		}
		return pc.patchSources(path);
	}
	const body = await guardedStream(pc.ctx.host, toHttps(spec.url), {
		meter: pc.ctx.meter,
		allowRemote: pc.ctx.allowRemote,
		maxBytes: PATCH_MAX_BYTES,
		...(pc.ctx.signal ? { signal: pc.ctx.signal } : {})
	});
	if (body === null) {
		throw new BuildsmithError('NetworkFailure', `${spec.url} is not on the server`, {
			stage: 'fetch',
			remedy: 'check the patch URL still serves the file'
		});
	}
	return drain(body);
}

function joined(destination: string, path: string): string {
	return destination === '.' ? path : `${destination}/${path}`;
}
