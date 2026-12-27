import {
	TarLimitError,
	TarParseError,
	TarPathError,
	TarTypeError,
	untarStream
} from '@drupflare/untarl';
import { gunzip, sniffCompression } from '../archive/gzip';
import { defaultLimits, type ArchiveLimits } from '../archive/limits';
import { applyPatch, parseUnifiedDiff, stripPath } from '../archive/patch';
import { readZipTree } from '../archive/zip';
import { BudgetMeter } from '../core/budget';
import { BuildsmithError, isBuildsmithError } from '../core/errors';
import { createEventSink, nextTurn } from '../core/events';
import type { Digest } from '../core/hash';
import { Scheduler } from '../core/scheduler';
import type {
	BuildEvent,
	Host,
	Policy,
	Provenance,
	TreeEntry,
	TreeManifest,
	UnpackedArchive,
	UnpackJob,
	UnpackUpdate
} from '../core/types';
import { publicHttpsRemote } from '../git/transport/http';
import { readBytes } from '../storage/cas';
import { assertSafePath, buildManifest } from '../storage/manifest';
import { Vfs } from '../storage/vfs';
import { toHttps } from './http';
import { binLinks, installPath, type InstallerOptions } from './installers';
import { describeSkips, type LockedPackage, type LockSkip, type ParsedLock } from './lock';
import { checkPatchSet, type PatchSet, type PatchSpec } from './patches';

/** Options for {@link installLock}. */
export interface InstallOptions {
	lock: ParsedLock;
	/** The root composer.json, parsed. Supplies vendor-dir, bin-dir and installer-paths. */
	composerJson: Record<string, unknown>;
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials' | 'unpacker'>;
	meter: BudgetMeter;
	policy: Policy;
	patches?: PatchSet;
	/** Installs packages-dev as well. Default false. */
	dev?: boolean;
	/** Decides which hosts a download may use. Default `publicHttpsRemote`. */
	allowRemote?: (url: URL) => boolean;
	/** Digests from an earlier run, keyed `url#reference` for packages and `url#` for patches. */
	known?: Map<string, Digest>;
	/** An existing tree to modify. */
	base?: TreeManifest;
	/** Installs only these package names; the rest must already be in `base`. */
	only?: ReadonlySet<string>;
	/** Reads a `path` dist. Returns the package's files by path inside the package. */
	pathSources?: (url: string) => Promise<Map<string, Uint8Array | PathFile>>;
	/** Reads a patch kept in the project, named by a `local:<path>` patch URL. */
	patchSources?: (path: string) => Promise<Uint8Array>;
	signal?: AbortSignal;
	onEvent?: (event: BuildEvent) => void;
}

/** A file of a `path` dist with its Unix mode, such as `0o755` for an executable. */
export interface PathFile {
	bytes: Uint8Array;
	mode?: number;
}

/** A package written into the tree. */
export interface SelectedPackage {
	name: string;
	version: string;
	provenance: Provenance;
	/** Missing for a `path` package, which has no archive to digest. */
	digest?: Digest;
	installPath: string;
	/** True for a composer-plugin, which is installed as files. */
	plugin: boolean;
}

/** What happened to one patch. */
export interface PatchOutcome {
	package: string;
	description: string;
	url: string;
	sha256?: string;
	provenance?: Provenance;
	status: 'applied' | 'failed' | 'skipped';
	reason?: string;
}

export interface InstallStats {
	requests: number;
	bytes: number;
	reused: number;
	extracted: number;
	files: number;
}

export interface InstallResult {
	manifest: TreeManifest;
	selected: SelectedPackage[];
	/** Packages that install no files, with the reason. */
	skipped: LockSkip[];
	/** Plugins installed as files that still need PHP at install time. */
	requiresExecution: LockSkip[];
	patches: PatchOutcome[];
	/** Digests this run learned, for the caller to keep. */
	known: Map<string, Digest>;
	stats: InstallStats;
}

const MAX_REDIRECTS = 3;
const LOCAL_PATCH_SOURCES = new Set<PatchSpec['source']>([
	'root',
	'file',
	'make',
	'patch-package',
	'package-manager'
]);
const PATCH_MAX_BYTES = 1 << 20;
const SNIFF_BYTES = 262;

type Dist = NonNullable<LockedPackage['dist']>;

interface Installed {
	selected: SelectedPackage;
	patches: PatchOutcome[];
}

/**
 * Turns a parsed composer.lock into a tree. Each archive is fetched once, verified, and extracted
 * into a Vfs at its install path; patches then apply to the package's own files. The result is
 * returned, not published. Throws `IntegrityMismatch` for a digest that does not match,
 * `PolicyDenied` for a refused host or archive layout, `Conflict` when a patch under `exit` does
 * not apply, and `BudgetExhausted` when a limit is passed.
 */
export async function installLock(options: InstallOptions): Promise<InstallResult> {
	const { lock, host, meter, policy, signal } = options;
	const root = options.composerJson;
	const patches = options.patches ?? new Map<string, PatchSpec[]>();
	checkPatchSet(patches, policy);
	const limits: ArchiveLimits = defaultLimits(meter.budget);
	const sink = createEventSink(options.onEvent);
	const allowRemote = options.allowRemote ?? publicHttpsRemote;
	const onFailure = policy.patches?.onFailure ?? 'exit';
	const knownIn = options.known ?? new Map<string, Digest>();
	const learned = new Map<string, Digest>();
	const owners = new Map<string, string>();
	const counters: InstallStats = { requests: 0, bytes: 0, reused: 0, extracted: 0, files: 0 };
	const vfs = new Vfs(options.base ?? (await buildManifest([])), host.blobs);
	const layout = installerLayout(lock, options.dev === true);
	const { installs, skipped, requiresExecution, excluded } = planInstalls(lock, options);
	const only = options.only;
	const fetched = only ? installs.filter(({ pkg }) => only.has(pkg.name)) : installs;
	const byName = new Map(fetched.map(({ pkg }) => [pkg.name, pkg] as const));
	// downloads over the in-process path and over the lanes, per archive, as the largest count seen
	const laneBytes = new Map<string, number>();
	let unpackedFiles = 0;
	const downloaded = () =>
		counters.bytes + [...laneBytes.values()].reduce((sum, bytes) => sum + bytes, 0);
	const sayDownload = (total?: number) =>
		sink.emit({
			task: 'install',
			stage: 'fetch',
			severity: 'debug',
			message: `${downloaded()} bytes downloaded`,
			sub: {
				key: 'download',
				label: 'Downloading packages',
				done: downloaded(),
				...(total === undefined ? {} : { total }),
				unit: 'bytes'
			}
		});
	const sayUnpack = (total?: number) =>
		sink.emit({
			task: 'install',
			stage: 'extract',
			severity: 'debug',
			message: `${unpackedFiles} files unpacked`,
			sub: {
				key: 'unpack',
				label: 'Unpacking packages',
				done: unpackedFiles,
				...(total === undefined ? {} : { total }),
				unit: 'files'
			}
		});
	const onLane = (update: UnpackUpdate) => {
		if (update.downloaded !== undefined) {
			laneBytes.set(
				update.name,
				Math.max(laneBytes.get(update.name) ?? 0, update.downloaded)
			);
			sayDownload();
		}
		if (update.files) {
			unpackedFiles += update.files;
			sayUnpack();
		}
		if (update.done) {
			const pkg = byName.get(update.name)!;
			counters.extracted++;
			sink.emit({
				task: pkg.name,
				stage: 'extract',
				severity: 'info',
				message: `- Installing ${pkg.name} (${pkg.version}): Extracting archive`,
				step: { done: counters.extracted, total: fetched.length }
			});
		}
	};

	const authHeaders = async (url: URL): Promise<Record<string, string>> => {
		const lease = await host.credentials.lease({ host: url.host, purpose: 'read' });
		if (!lease) return {};
		return {
			authorization:
				lease.scheme === 'bearer' ? `Bearer ${lease.value}` : `Basic ${btoa(lease.value)}`
		};
	};

	// anonymous api.github.com allows 60 requests an hour; codeload is where it redirects anyway
	const direct = async (url: URL): Promise<URL> => {
		const match = /^\/repos\/([^/]+\/[^/]+)\/zipball\/([0-9a-f]{40})$/.exec(url.pathname);
		if (url.protocol !== 'https:' || url.host !== 'api.github.com' || !match) return url;
		const archive = new URL(`https://codeload.github.com/${match[1]}/legacy.zip/${match[2]}`);
		if (!allowRemote(url) || !allowRemote(archive)) return url;
		return (await authHeaders(url)).authorization ? url : archive;
	};

	const download = async (start: URL, label: string): Promise<ReadableStream<Uint8Array>> => {
		let current = await direct(start);
		for (let hop = 0; ; hop++) {
			if (current.protocol !== 'https:' || !allowRemote(current)) {
				throw new BuildsmithError(
					'PolicyDenied',
					`${current.host} is not an allowed host for ${label}`,
					{
						stage: 'fetch',
						remedy: 'use an https URL on a host the allowRemote policy accepts',
						detail: { host: current.host }
					}
				);
			}
			meter.spend('requests');
			counters.requests++;
			const response = await host.fetch(current.href, {
				redirect: 'manual',
				...(signal ? { signal } : {}),
				headers: await authHeaders(current)
			});
			const location = response.headers.get('location');
			if (response.status >= 300 && response.status < 400 && location) {
				await response.body?.cancel();
				if (hop >= MAX_REDIRECTS) {
					throw new BuildsmithError(
						'NetworkFailure',
						`more than ${MAX_REDIRECTS} redirects for ${label}`,
						{
							stage: 'fetch',
							remedy: 'point the URL at the final archive'
						}
					);
				}
				current = new URL(location, current);
				continue;
			}
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				throw new BuildsmithError(
					'NetworkFailure',
					`HTTP ${response.status} from ${current.host} for ${label}`,
					{
						stage: 'fetch',
						remedy: 'check that the URL still serves the file'
					}
				);
			}
			return response.body;
		}
	};

	const fetchArchive = async (pkg: LockedPackage, dist: Dist) => {
		const key = `${dist.url}#${dist.reference ?? ''}`;
		const shasum = dist.shasum ? dist.shasum.toLowerCase() : undefined;
		if (shasum !== undefined && !/^[0-9a-f]{40}$/.test(shasum)) {
			throw new BuildsmithError(
				'LockMismatch',
				`${pkg.name} has a shasum that is not 40 hex digits`,
				{
					stage: 'inspect',
					remedy: 'regenerate composer.lock'
				}
			);
		}
		const provenance = provenanceOf(dist);
		const expected = shasum !== undefined ? (`sha1:${shasum}` as Digest) : undefined;
		const warm = expected ?? knownIn.get(key);
		if (warm && (await host.blobs.has(warm))) {
			counters.reused++;
			return { digest: warm, provenance };
		}
		sink.emit({
			task: pkg.name,
			stage: 'fetch',
			severity: 'info',
			message: `- Downloading ${pkg.name} (${pkg.version})`
		});
		const body = await download(parseUrl(dist.url), pkg.name);
		const counted = counting(body, (bytes) => {
			meter.spend('transfer', bytes);
			counters.bytes += bytes;
			sayDownload();
		});
		const digest = await host.blobs.putVerified(expected, counted, {
			algorithm: shasum !== undefined ? 'sha1' : 'sha256'
		});
		learned.set(key, digest);
		return { digest, provenance };
	};

	const claim = (pkg: LockedPackage, full: string) => {
		const owner = owners.get(full);
		if (owner !== undefined && owner !== pkg.name) {
			throw new BuildsmithError(
				'Conflict',
				`${full} is written by ${owner} and ${pkg.name}`,
				{
					stage: 'layout',
					remedy: 'change installer-paths so the two packages land apart'
				}
			);
		}
		owners.set(full, pkg.name);
	};

	const adopt = (pkg: LockedPackage, entry: TreeEntry) => {
		claim(pkg, entry.path);
		meter.spend('files');
		meter.spend('expanded', entry.size);
		vfs.adopt(entry);
		counters.files++;
	};

	const put = async (
		pkg: LockedPackage,
		dir: string,
		path: string,
		bytes: Uint8Array,
		mode: number
	) => {
		assertNoGitEntry(pkg.name, path);
		const full = `${dir}/${path}`;
		claim(pkg, full);
		meter.spend('files');
		meter.spend('expanded', bytes.byteLength);
		await vfs.put(full, bytes, { executable: (mode & 0o111) !== 0 });
		unpackedFiles++;
		sayUnpack();
		counters.files++;
	};

	const extract = async (pkg: LockedPackage, dist: Dist, digest: Digest, dir: string) => {
		if (dist.type === 'zip') {
			const archive = await readBytes(host.blobs, digest);
			if (!archive)
				throw new BuildsmithError('Unsatisfiable', `${digest} is missing from the store`, {
					stage: 'extract'
				});
			meter.reserve(archive.byteLength);
			try {
				const options = { strip: 'auto', links: 'keep' } as const;
				for await (const file of readZipTree(archive, limits, options)) {
					if (file.target !== undefined) {
						// the whole tree is checked for escaping links before it is returned
						vfs.symlink(`${dir}/${file.path}`, file.target);
						counters.files++;
						continue;
					}
					await put(pkg, dir, file.path, file.bytes, file.mode);
				}
			} finally {
				meter.release(archive.byteLength);
			}
			return;
		}
		if (dist.type !== 'tar' && dist.type !== 'gzip' && dist.type !== 'tgz') {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${pkg.name} has dist type ${dist.type}, which replay does not extract`,
				{
					stage: 'extract',
					remedy: 'use a zip or tar archive for this package'
				}
			);
		}
		const stored = await host.blobs.get(digest);
		if (!stored)
			throw new BuildsmithError('Unsatisfiable', `${digest} is missing from the store`, {
				stage: 'extract'
			});
		const peeked = await peek(stored, SNIFF_BYTES);
		const kind = sniffCompression(peeked.head);
		const plain =
			kind === 'gzip'
				? gunzip(peeked.stream, { maxBytes: limits.expandedBytes })
				: kind === 'tar'
					? peeked.stream
					: undefined;
		if (!plain) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${pkg.name} is dist type ${dist.type}, but the archive is neither gzip nor tar`,
				{
					stage: 'extract'
				}
			);
		}
		try {
			for await (const entry of untarStream(plain, {
				strip: 1,
				links: 'keep',
				maxEntries: limits.entries,
				maxEntryBytes: limits.entryBytes,
				maxTotalBytes: limits.expandedBytes
			})) {
				if (entry.type === 'symlink' && entry.linkTarget !== undefined) {
					// the whole tree is checked for escaping links before it is returned
					vfs.symlink(`${dir}/${entry.path}`, entry.linkTarget);
					counters.files++;
					continue;
				}
				if (entry.type !== 'file') continue;
				meter.reserve(entry.size);
				try {
					await put(pkg, dir, entry.path, await collect(entry.body), entry.mode);
				} finally {
					meter.release(entry.size);
				}
			}
		} catch (error) {
			throw toArchiveError(error);
		}
	};

	const patchBody = async (spec: PatchSpec): Promise<ReadableStream<Uint8Array>> => {
		if (!spec.url.startsWith('local:')) {
			return download(parseUrl(toHttps(spec.url)), `patch ${spec.description}`);
		}
		const path = spec.url.slice('local:'.length);
		// a dependency or lock entry must not name files of the project it is installed into
		if (!LOCAL_PATCH_SOURCES.has(spec.source)) {
			throw new BuildsmithError(
				'PolicyDenied',
				`patch ${spec.description} names a project file but comes from ${spec.source}`,
				{ stage: 'fetch', remedy: 'host the patch at an https URL' }
			);
		}
		assertSafePath(path);
		if (!/\.(patch|diff)$/.test(path)) {
			throw new BuildsmithError(
				'PolicyDenied',
				`local patch ${path} is not a .patch or .diff file`,
				{
					stage: 'fetch'
				}
			);
		}
		if (!options.patchSources) {
			throw new BuildsmithError(
				'Unsatisfiable',
				`patch ${spec.description} is a project file and no patchSources were given`,
				{ stage: 'fetch', remedy: 'pass patchSources to read patch files from the project' }
			);
		}
		const bytes = await options.patchSources(path);
		return new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			}
		});
	};

	const loadPatch = async (spec: PatchSpec) => {
		const key = `${spec.url}#`;
		const expected =
			spec.sha256 !== undefined ? (`sha256:${spec.sha256}` as Digest) : undefined;
		const warm = expected ?? knownIn.get(key);
		let digest: Digest;
		if (warm && (await host.blobs.has(warm))) {
			digest = warm;
		} else {
			const body = await patchBody(spec);
			let seen = 0;
			const capped = counting(body, (bytes) => {
				seen += bytes;
				if (seen > PATCH_MAX_BYTES) {
					throw new BuildsmithError(
						'BudgetExhausted',
						`patch ${spec.description} passes ${PATCH_MAX_BYTES} bytes`,
						{
							stage: 'fetch',
							remedy: 'patches are capped at 1 MiB'
						}
					);
				}
				meter.spend('transfer', bytes);
				counters.bytes += bytes;
			});
			digest = await host.blobs.putVerified(expected, capped, { algorithm: 'sha256' });
			learned.set(key, digest);
		}
		const bytes = await readBytes(host.blobs, digest);
		if (!bytes)
			throw new BuildsmithError('Unsatisfiable', `${digest} is missing from the store`, {
				stage: 'fetch'
			});
		return {
			text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
			sha256: digest.slice('sha256:'.length),
			provenance: (spec.sha256 !== undefined
				? 'lock-digest'
				: 'trust-on-first-use') as Provenance
		};
	};

	const patchOne = async (
		pkg: LockedPackage,
		dir: string,
		spec: PatchSpec
	): Promise<PatchOutcome> => {
		const base = { package: pkg.name, description: spec.description, url: spec.url };
		const fail = (reason: string): PatchOutcome => {
			if (onFailure === 'exit') {
				throw new BuildsmithError(
					'Conflict',
					`patch ${JSON.stringify(spec.description)} for ${pkg.name} does not apply: ${reason}`,
					{
						stage: 'transform',
						remedy: 'update the patch, or set patches.onFailure to tolerate',
						detail: { package: pkg.name, description: spec.description, reason }
					}
				);
			}
			sink.emit({
				task: pkg.name,
				stage: 'transform',
				severity: 'warn',
				message: `patch ${spec.description} failed: ${reason}`
			});
			return { ...base, status: 'failed', reason };
		};

		sink.emit({
			task: pkg.name,
			stage: 'transform',
			severity: 'info',
			message: `- Applying patch: ${spec.description}`
		});
		let loaded: Awaited<ReturnType<typeof loadPatch>>;
		try {
			loaded = await loadPatch(spec);
		} catch (error) {
			if (isBuildsmithError(error, 'IntegrityMismatch')) throw error;
			return fail(messageOf(error));
		}
		const outcome = { ...base, sha256: loaded.sha256, provenance: loaded.provenance };

		const parsed = parseUnifiedDiff(loaded.text);
		if (!parsed.ok) return fail(parsed.reason);
		let paths: string[];
		try {
			paths = parsed.files.flatMap((file) =>
				[file.oldPath, file.newPath].flatMap((path) =>
					path === null ? [] : [stripPath(path, file.bare ? 0 : spec.depth)]
				)
			);
		} catch (error) {
			return fail(messageOf(error));
		}
		const files = new Map<string, string>();
		try {
			for (const path of new Set(paths)) {
				const text = await vfs.readText(`${dir}/${path}`);
				if (text !== null) files.set(path, text);
			}
		} catch (error) {
			return fail(messageOf(error));
		}
		const result = applyPatch(files, loaded.text, spec.depth);
		if (!result.ok) {
			const where = result.file === undefined ? '' : ` in ${result.file}`;
			return fail(`${result.reason}${where}`);
		}
		for (const path of result.changed) {
			const next = result.files.get(path);
			if (next === undefined) vfs.delete(`${dir}/${path}`);
			else vfs.write(`${dir}/${path}`, new TextEncoder().encode(next));
		}
		return { ...outcome, status: 'applied' };
	};

	const patchesFor = async (pkg: LockedPackage, dir: string): Promise<PatchOutcome[]> => {
		const specs = patches.get(pkg.name) ?? [];
		const off =
			policy.patches?.mode === 'skip'
				? 'patches are disabled by policy'
				: policy.patches?.skipPackages?.includes(pkg.name)
					? 'package is listed in skipPackages'
					: undefined;
		const out: PatchOutcome[] = [];
		for (const spec of specs) {
			if (off !== undefined) {
				out.push({
					package: pkg.name,
					description: spec.description,
					url: spec.url,
					status: 'skipped',
					reason: off
				});
			} else {
				out.push(await patchOne(pkg, dir, spec));
			}
		}
		return out;
	};

	const installOne = async (pkg: LockedPackage, dist: Dist): Promise<Installed> => {
		signal?.throwIfAborted();
		const dir = installPath(pkg, root, layout);
		let digest: Digest | undefined;
		let provenance: Provenance;
		if (dist.type === 'path') {
			if (!options.pathSources) {
				throw new BuildsmithError(
					'Unsatisfiable',
					`${pkg.name} is a path package and no pathSources were given`,
					{ stage: 'fetch' }
				);
			}
			const files = await options.pathSources(dist.url);
			for (const [path, file] of files) {
				const entry = file instanceof Uint8Array ? { bytes: file } : file;
				await put(pkg, dir, path, entry.bytes, entry.mode ?? 0o644);
			}
			provenance = 'trust-on-first-use';
		} else if (unpacked.has(pkg.name)) {
			const archive = unpacked.get(pkg.name)!;
			digest = archive.digest;
			provenance = provenanceOf(dist);
			for (const entry of archive.entries) adopt(pkg, entry);
		} else {
			const fetched = await fetchArchive(pkg, dist);
			digest = fetched.digest;
			provenance = fetched.provenance;
			await extract(pkg, dist, digest, dir);
		}
		// a lane package's line went out from onLane when its last shard was stored
		if (!unpacked.has(pkg.name)) {
			counters.extracted++;
			const how = dist.type === 'path' ? 'Copying path source' : 'Extracting archive';
			sink.emit({
				task: pkg.name,
				stage: 'extract',
				severity: 'info',
				message: `- Installing ${pkg.name} (${pkg.version}): ${how}`,
				step: { done: counters.extracted, total: fetched.length }
			});
		}
		if (options.onEvent) await nextTurn();
		const outcomes = await patchesFor(pkg, dir);
		return {
			selected: {
				name: pkg.name,
				version: pkg.version,
				provenance,
				...(digest ? { digest } : {}),
				installPath: dir,
				plugin: pkg.type === 'composer-plugin'
			},
			patches: outcomes
		};
	};

	// zip archives the host unpacks elsewhere; only anonymous public https downloads qualify
	const unpacker = host.unpacker;
	const laneJobs: UnpackJob[] = [];
	for (const { pkg, dist } of unpacker ? fetched : []) {
		if (dist.type !== 'zip') continue;
		const url = await direct(parseUrl(dist.url));
		if (url.protocol !== 'https:' || !allowRemote(url)) continue;
		if ((await authHeaders(url)).authorization) continue;
		laneJobs.push({
			name: pkg.name,
			url: url.href,
			dir: installPath(pkg, root, layout),
			...(dist.shasum ? { shasum: dist.shasum } : {})
		});
	}
	const unpacked: Map<string, UnpackedArchive> =
		unpacker && laneJobs.length > 0 ? await unpacker.unpack(laneJobs, onLane) : new Map();

	const scheduler = new Scheduler();
	for (const { pkg, dist } of fetched) {
		scheduler.add({
			id: pkg.name,
			origin: dist.type === 'path' ? 'path' : parseUrl(dist.url).host,
			run: () => installOne(pkg, dist)
		});
	}
	const ran = await scheduler.run({
		budget: meter,
		...(signal ? { signal } : {}),
		concurrency: meter.budget.maxConcurrentFetches
	});
	const done = fetched.map(({ pkg }) => ran.results.get(pkg.name) as Installed);
	const selected = done.map((entry) => entry.selected);

	const installedNames = new Set(installs.map(({ pkg }) => pkg.name));
	const unplanned: PatchOutcome[] = [];
	for (const [pkg, specs] of patches) {
		if (installedNames.has(pkg)) continue;
		const reason = excluded.get(pkg) ?? 'package is not in the lock';
		for (const spec of specs) {
			sink.emit({
				task: pkg,
				stage: 'transform',
				severity: 'warn',
				message: `patch ${spec.description} not applied: ${reason}`
			});
			unplanned.push({
				package: pkg,
				description: spec.description,
				url: spec.url,
				status: 'skipped',
				reason
			});
		}
	}

	const base = await vfs.commit();
	const bins = fetched.flatMap(({ pkg }) =>
		binLinks(pkg, root, layout).map((link) => ({ ...link, package: pkg.name }))
	);
	const manifest = bins.length === 0 ? base : await withBinLinks(base, bins);

	// the last count of each bar, with its total, so a consumer can close it
	if (downloaded() > 0) sayDownload(downloaded());
	if (unpackedFiles > 0) sayUnpack(unpackedFiles);
	sink.flush();
	return {
		manifest,
		selected,
		skipped,
		requiresExecution,
		patches: [...done.flatMap((entry) => entry.patches), ...unplanned],
		known: learned,
		stats: counters
	};
}

/** The installer layout a lock implies: composer/installers is active when the lock installs it. */
export function installerLayout(lock: ParsedLock, dev = false): InstallerOptions {
	const active = [...lock.packages, ...(dev ? lock.packagesDev : [])].some(
		(pkg) => pkg.name === 'composer/installers'
	);
	return active ? { installersActive: true } : {};
}

/**
 * The packages an install writes. Skips and packages left to a runner are reported, not
 * installed. `dev` is true for a packages-dev entry.
 */
export function planInstalls(
	lock: ParsedLock,
	options: Pick<InstallOptions, 'dev' | 'pathSources'>
): {
	installs: { pkg: LockedPackage; dist: Dist; dev: boolean }[];
	skipped: LockSkip[];
	requiresExecution: LockSkip[];
	excluded: Map<string, string>;
} {
	const described = new Map(describeSkips(lock).map((skip) => [skip.name, skip] as const));
	const skipped: LockSkip[] = [];
	const requiresExecution: LockSkip[] = [];
	const excluded = new Map<string, string>();
	const installs: { pkg: LockedPackage; dist: Dist; dev: boolean }[] = [];
	const candidates: [LockedPackage, boolean][] = [
		...lock.packages.map((pkg) => [pkg, false] as [LockedPackage, boolean]),
		...lock.packagesDev.map((pkg) => [pkg, true] as [LockedPackage, boolean])
	];
	for (const [pkg, dev] of candidates) {
		if (dev && options.dev !== true) {
			excluded.set(pkg.name, 'listed in packages-dev and dev is off');
			continue;
		}
		const verdict = classify(
			pkg,
			dev,
			described.get(pkg.name),
			options.pathSources !== undefined
		);
		if (verdict.skip) {
			skipped.push(verdict.skip);
			excluded.set(pkg.name, verdict.skip.reason);
			continue;
		}
		if (verdict.execution) requiresExecution.push(verdict.execution);
		if (pkg.dist) installs.push({ pkg, dist: pkg.dist, dev });
	}
	return { installs, skipped, requiresExecution, excluded };
}

function classify(
	pkg: LockedPackage,
	dev: boolean,
	described: LockSkip | undefined,
	pathSources: boolean
): { skip?: LockSkip; execution?: LockSkip } {
	if (described?.type === 'metapackage') return { skip: described };
	if (!pkg.dist) {
		return {
			skip: {
				name: pkg.name,
				version: pkg.version,
				type: pkg.type,
				dev,
				reason: described?.reason ?? 'no dist archive; source checkouts are not supported'
			}
		};
	}
	if (pkg.dist.type === 'path' && pathSources) {
		return described?.type === 'composer-plugin' && !described.handled
			? { execution: described }
			: {};
	}
	if (described && described.type !== 'composer-plugin') return { skip: described };
	if (described && !described.handled) return { execution: described };
	return {};
}

export async function withBinLinks(
	base: TreeManifest,
	bins: { link: string; target: string; package: string }[]
): Promise<TreeManifest> {
	const files = new Set(base.entries.filter((e) => e.mode !== '120000').map((e) => e.path));
	for (const bin of bins) {
		if (!files.has(bin.target)) {
			throw new BuildsmithError(
				'Unsatisfiable',
				`bin ${bin.target} of ${bin.package} is not in the package`,
				{
					stage: 'layout',
					remedy: 'check the bin entry in composer.json against the archive'
				}
			);
		}
	}
	const linkPaths = new Set(bins.map((bin) => bin.link));
	const links: TreeEntry[] = bins.map((bin) => {
		const target = relativeTarget(bin.link.slice(0, bin.link.lastIndexOf('/')), bin.target);
		return {
			path: bin.link,
			mode: '120000',
			size: new TextEncoder().encode(target).byteLength,
			target
		};
	});
	const entries = [...base.entries.filter((e) => !linkPaths.has(e.path)), ...links];
	return buildManifest(entries);
}

/** The relative path from directory `fromDir` to file `to`, both project-relative. */
function relativeTarget(fromDir: string, to: string): string {
	const from = fromDir.split('/');
	const dest = to.split('/');
	let common = 0;
	while (common < from.length && common < dest.length - 1 && from[common] === dest[common])
		common++;
	return [...from.slice(common).map(() => '..'), ...dest.slice(common)].join('/');
}

/** How an archive's content is known: by the lock's sha1, by a pinned commit, or by first use. */
function provenanceOf(dist: Dist): Provenance {
	if (dist.shasum) return 'publisher-digest';
	return pinnedCommitArchive(dist.url, dist.reference) ? 'pinned-commit' : 'trust-on-first-use';
}

/** Refuses a `.git` entry in a package; a dependency is not a repository. */
export function assertNoGitEntry(name: string, path: string): void {
	if (path.split('/').some((segment) => segment.toLowerCase() === '.git')) {
		throw new BuildsmithError('PolicyDenied', `${name} holds a .git entry at ${path}`, {
			stage: 'extract',
			remedy: 'remove the .git directory from the archive'
		});
	}
}

/** A GitHub archive URL that names a full commit, so the content is pinned by the reference. */
function pinnedCommitArchive(url: string, reference: string | undefined): boolean {
	if (reference === undefined || !/^[0-9a-f]{40}$/.test(reference)) return false;
	const parsed = parseUrl(url);
	const archive =
		parsed.hostname === 'api.github.com'
			? /\/(zipball|tarball)\//.test(parsed.pathname)
			: ['github.com', 'codeload.github.com'].includes(parsed.hostname) &&
				/\/(archive|zip|tar\.gz)\//.test(parsed.pathname);
	return archive && parsed.pathname.includes(reference);
}

function parseUrl(raw: string): URL {
	try {
		return new URL(raw);
	} catch (cause) {
		throw new BuildsmithError('LockMismatch', `${raw} is not a URL`, {
			stage: 'inspect',
			remedy: 'fix the dist url in composer.lock',
			cause
		});
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function toArchiveError(error: unknown): unknown {
	if (error instanceof TarLimitError) {
		return new BuildsmithError('BudgetExhausted', error.message, {
			stage: 'extract',
			cause: error
		});
	}
	if (
		error instanceof TarParseError ||
		error instanceof TarPathError ||
		error instanceof TarTypeError
	) {
		return new BuildsmithError('PolicyDenied', error.message, {
			stage: 'extract',
			cause: error
		});
	}
	return error;
}

function counting(
	input: ReadableStream<Uint8Array>,
	onChunk: (bytes: number) => void
): ReadableStream<Uint8Array> {
	return input.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				onChunk(chunk.byteLength);
				controller.enqueue(chunk);
			}
		})
	);
}

function concat(chunks: Uint8Array[]): Uint8Array {
	const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		chunks.push(next.value);
	}
	return concat(chunks);
}

/** Reads at least `size` bytes, then returns them with a stream that still yields the whole input. */
async function peek(
	stream: ReadableStream<Uint8Array>,
	size: number
): Promise<{ head: Uint8Array; stream: ReadableStream<Uint8Array> }> {
	const reader = stream.getReader();
	const held: Uint8Array[] = [];
	let total = 0;
	while (total < size) {
		const next = await reader.read();
		if (next.done) break;
		held.push(next.value);
		total += next.value.byteLength;
	}
	const rest = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of held) controller.enqueue(chunk);
		},
		async pull(controller) {
			const next = await reader.read();
			if (next.done) controller.close();
			else controller.enqueue(next.value);
		},
		cancel: (reason) => reader.cancel(reason)
	});
	return { head: concat(held), stream: rest };
}
