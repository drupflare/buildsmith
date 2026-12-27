import {
	TarLimitError,
	TarParseError,
	TarPathError,
	TarTypeError,
	untarStream
} from '@drupflare/untarl';
import { sha1 } from '@noble/hashes/legacy.js';
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
import { gunzip } from '../archive/gzip';
import { defaultLimits, type ArchiveLimits } from '../archive/limits';
import { applyPatch, parseUnifiedDiff, stripPath } from '../archive/patch';
import { guardedRequest } from '../composer/http';
import type { InstallStats } from '../composer/install';
import { checkPatchSet, type PatchSet, type PatchSpec } from '../composer/patches';
import type { BudgetMeter } from '../core/budget';
import { BuildsmithError, isBuildsmithError } from '../core/errors';
import { createEventSink } from '../core/events';
import { sha256Hex, toHex, type Digest } from '../core/hash';
import { Scheduler } from '../core/scheduler';
import type { BuildEvent, Host, Policy, Provenance, Target, TreeManifest } from '../core/types';
import { publicHttpsRemote } from '../git/transport/http';
import { patchPackageSet, type PatchPackageFile } from '../patches/patch-package';
import { assertSafePath, buildManifest } from '../storage/manifest';
import { Vfs } from '../storage/vfs';
import {
	parseIntegrity,
	platformMatches,
	resolveFrom,
	splitLocation,
	tarballUrl,
	type NpmLockedPackage,
	type NpmWorkspace,
	type ParsedNpmLock
} from './lock';
import { leasedFetch, registryFor, type NpmRegistryConfig } from './metadata';

/** Options for {@link installNpmLock}. */
export interface NpmInstallOptions {
	lock: ParsedNpmLock;
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	policy: Policy;
	/** The platform the tree is for. Packages whose `os`, `cpu` or `libc` do not fit it are skipped. */
	target: Pick<Target, 'os' | 'arch' | 'abi'>;
	/** Project directory the lock belongs to, relative to the tree root. Default the root. */
	directory?: string;
	/** Installs dev dependencies as well. Default false. */
	dev?: boolean;
	/** Installs optional dependencies. Default true. */
	optional?: boolean;
	/** Registry and per-scope registries, used when a lock names no tarball URL. */
	registry?: NpmRegistryConfig;
	/** Decides which hosts a download may use. Default `publicHttpsRemote`. */
	allowRemote?: (url: URL) => boolean;
	/** Digests from an earlier run, keyed by the lock's integrity string, or `url#` when it has none. */
	known?: Map<string, Digest>;
	/** An existing tree to modify. */
	base?: TreeManifest;
	/** Files of the project's `patches/` folder, named as patch-package names them. */
	patchFiles?: readonly PatchPackageFile[];
	/** Extra attempts for a tarball that fails with a 5xx, a 429 or a dropped connection. Default 2. */
	retries?: number;
	/** Wait before the first retry; each later retry waits one step longer. Default 250 ms. */
	retryDelayMs?: number;
	signal?: AbortSignal;
	onEvent?: (event: BuildEvent) => void;
}

/** A package written into the tree. */
export interface SelectedNpmPackage {
	name: string;
	version: string;
	location: string;
	kind: 'tarball' | 'link';
	provenance: Provenance;
	/** Digest of the stored tarball. Missing for a link. */
	digest?: Digest;
	integrity?: string;
}

/** A package the install left out. */
export interface NpmSkip {
	location: string;
	name: string;
	version: string;
	reason: string;
	cause: 'dev' | 'optional' | 'platform' | 'bundled' | 'unsupported' | 'orphan';
}

/** A package that has install scripts, which are never run. */
export interface NpmExecution {
	location: string;
	name: string;
	version: string;
	/** Lifecycle scripts the package defines, from `preinstall`, `install` and `postinstall`. */
	scripts: string[];
}

/** Something the install repaired or skipped without stopping. */
export interface NpmWarning {
	location?: string;
	message: string;
}

/** What happened to one patch-package patch at one location. */
export interface NpmPatchOutcome {
	package: string;
	location?: string;
	description: string;
	sha256?: string;
	status: 'applied' | 'failed' | 'skipped';
	reason?: string;
}

/** What {@link installNpmLock} returns. */
export interface NpmInstallResult {
	manifest: TreeManifest;
	selected: SelectedNpmPackage[];
	skipped: NpmSkip[];
	requiresExecution: NpmExecution[];
	patches: NpmPatchOutcome[];
	warnings: NpmWarning[];
	/** Digests this run learned, for the caller to keep. */
	known: Map<string, Digest>;
	stats: InstallStats;
}

const LIFECYCLE = ['preinstall', 'install', 'postinstall'];
const BIN_NAME = /^[A-Za-z0-9_@~][A-Za-z0-9._~@:+-]*$/;
const OS_NAMES: Record<string, string> = {
	macos: 'darwin',
	osx: 'darwin',
	mac: 'darwin',
	windows: 'win32',
	win: 'win32'
};
const ARCH_NAMES: Record<string, string> = {
	x86_64: 'x64',
	amd64: 'x64',
	aarch64: 'arm64',
	x86: 'ia32',
	i386: 'ia32',
	i686: 'ia32'
};

interface Done {
	pkg: NpmLockedPackage;
	digest: Digest;
	provenance: Provenance;
}

/**
 * Turns a parsed npm or Bun lock into a tree. Each tarball is fetched once per integrity,
 * verified against the lock's Subresource Integrity (sha512, sha384, sha256 or sha1), and
 * extracted with its first path component removed into `node_modules/...` exactly where the lock
 * puts it. Workspace links become relative symlinks, each package's `bin` becomes a relative
 * symlink in the `.bin` folder beside it, and executables keep their bit. Packages whose `os`,
 * `cpu` or `libc` do not fit the target, dev packages without `dev`, bundled packages and sources
 * other than registry tarballs are skipped and listed. Lifecycle scripts never run; packages that
 * define them are listed in `requiresExecution`. Throws `IntegrityMismatch` for a tarball that does
 * not match, `PolicyDenied` for a refused host, path or link, `Conflict` for a file two packages
 * write or a patch under `onFailure: 'exit'` that does not apply, `LockMismatch` for an
 * integrity string the reader cannot use, and `BudgetExhausted` past a limit.
 */
export async function installNpmLock(options: NpmInstallOptions): Promise<NpmInstallResult> {
	const { lock, host, meter, policy, signal } = options;
	const limits: ArchiveLimits = defaultLimits(meter.budget);
	const sink = createEventSink(options.onEvent);
	const allowRemote = options.allowRemote ?? publicHttpsRemote;
	const fetcher = leasedFetch(host);
	const knownIn = options.known ?? new Map<string, Digest>();
	const learned = new Map<string, Digest>();
	const owners = new Map<string, string>();
	const counters: InstallStats = { requests: 0, bytes: 0, reused: 0, extracted: 0, files: 0 };
	const warnings: NpmWarning[] = [];
	const warn = (message: string, location?: string) => {
		warnings.push({ ...(location ? { location } : {}), message });
		sink.emit({ task: location ?? 'npm', stage: 'layout', severity: 'warn', message });
	};
	const directory = options.directory ?? '';
	if (directory !== '') assertSafePath(directory);
	const at = (path: string) => (directory === '' ? path : `${directory}/${path}`);
	const vfs = new Vfs(options.base ?? (await buildManifest([])), host.blobs, {
		caseCollisions: 'allow'
	});
	const target = normalizeTarget(options.target);

	const skipped: NpmSkip[] = [];
	const candidates: NpmLockedPackage[] = [];
	let libcIgnored = false;
	for (const pkg of [...lock.packages].sort((a, b) => (a.location < b.location ? -1 : 1))) {
		const skip = (cause: NpmSkip['cause'], reason: string) =>
			skipped.push({
				location: pkg.location,
				name: pkg.name,
				version: pkg.version,
				reason,
				cause
			});
		if (pkg.kind === 'unsupported') {
			skip('unsupported', pkg.reason ?? 'source is not a registry tarball');
			warn(
				`${pkg.name}@${pkg.version} was not installed: ${pkg.reason ?? 'unsupported source'}`,
				pkg.location
			);
		} else if (pkg.bundled) skip('bundled', 'its files ship inside the parent package tarball');
		else if (pkg.kind === 'tarball' && !validUrl(tarballOf(pkg, options.registry))) {
			skip('unsupported', 'the lock gives no tarball URL that can be resolved');
			warn(
				`${pkg.name}@${pkg.version} has no resolvable tarball URL and was skipped`,
				pkg.location
			);
		} else if (pkg.dev && options.dev !== true) skip('dev', 'dev dependency and dev is off');
		else if (pkg.optional && options.optional === false) {
			skip('optional', 'optional dependency and optional is off');
		} else if (
			!platformMatches(pkg.os, target.os) ||
			!platformMatches(pkg.cpu, target.arch) ||
			(target.os === 'linux' && !platformMatches(pkg.libc, target.libc))
		) {
			skip(
				'platform',
				`needs os ${list(pkg.os)}, cpu ${list(pkg.cpu)}, libc ${list(pkg.libc)}`
			);
			if (!pkg.optional) {
				warn(
					`${pkg.name}@${pkg.version} is required but does not fit the target platform`,
					pkg.location
				);
			}
		} else {
			if (pkg.libc.length > 0 && target.os === 'linux' && target.libc === undefined)
				libcIgnored = true;
			candidates.push(pkg);
		}
	}
	if (libcIgnored) warn('the target names no abi, so libc constraints were not applied');
	const reached = reachable(lock, candidates, options);
	const plan = candidates.filter((pkg) => reached.has(pkg.location));
	for (const pkg of candidates) {
		if (reached.has(pkg.location)) continue;
		skipped.push({
			location: pkg.location,
			name: pkg.name,
			version: pkg.version,
			reason: 'only reachable through packages that were skipped',
			cause: 'orphan'
		});
	}

	const download = async (start: string, label: string): Promise<ReadableStream<Uint8Array>> => {
		counters.requests++;
		const response = await guardedRequest({ fetch: fetcher }, start, {
			meter,
			allowRemote,
			maxBytes: Number.MAX_SAFE_INTEGER,
			...(signal ? { signal } : {})
		});
		if (!response.ok || !response.body) {
			await response.body?.cancel();
			throw new BuildsmithError('NetworkFailure', `HTTP ${response.status} for ${label}`, {
				stage: 'fetch',
				remedy: 'check that the registry still serves the tarball',
				detail: { status: response.status }
			});
		}
		return response.body;
	};

	const archives = new Map<string, Promise<Digest>>();
	const fetchArchive = (pkg: NpmLockedPackage, url: string): Promise<Digest> => {
		const key = pkg.integrity ?? `${url}#`;
		let pending = archives.get(key);
		if (!pending) {
			pending = loadArchive(pkg, url, key);
			archives.set(key, pending);
		}
		return pending;
	};
	const loadArchive = async (
		pkg: NpmLockedPackage,
		url: string,
		key: string
	): Promise<Digest> => {
		const sri = pkg.integrity === undefined ? undefined : parseIntegrity(pkg.integrity);
		if (pkg.integrity !== undefined && sri === undefined) {
			throw new BuildsmithError(
				'LockMismatch',
				`${pkg.name}@${pkg.version} has an integrity string that is not sha1, sha256, sha384 or sha512`,
				{ stage: 'inspect', remedy: 'regenerate the lock' }
			);
		}
		const direct =
			sri?.algorithm === 'sha1' || sri?.algorithm === 'sha256'
				? (`${sri.algorithm}:${toHex(Uint8Array.from(atob(sri.base64), (c) => c.charCodeAt(0)))}` as Digest)
				: undefined;
		const warm = direct ?? knownIn.get(key);
		if (warm && (await host.blobs.has(warm))) {
			counters.reused++;
			return warm;
		}
		const label = `${pkg.name}@${pkg.version}`;
		const once = async () => {
			const body = counting(await download(url, label), (bytes) => {
				meter.spend('transfer', bytes);
				counters.bytes += bytes;
			});
			const checked = sri && !direct ? verifying(body, sri, label) : body;
			return host.blobs.putVerified(direct, checked, {
				algorithm: sri?.algorithm === 'sha1' ? 'sha1' : 'sha256'
			});
		};
		const retries = options.retries ?? 2;
		let digest: Digest;
		for (let attempt = 0; ; attempt++) {
			try {
				digest = await once();
				break;
			} catch (error) {
				if (attempt >= retries || !transient(error)) throw error;
				signal?.throwIfAborted();
				await new Promise((resolve) =>
					setTimeout(resolve, (options.retryDelayMs ?? 250) * (attempt + 1))
				);
			}
		}
		learned.set(key, digest);
		return digest;
	};

	const put = async (pkg: NpmLockedPackage, path: string, bytes: Uint8Array, mode: number) => {
		if (path.split('/').some((segment) => segment.toLowerCase() === '.git')) {
			throw new BuildsmithError('PolicyDenied', `${pkg.name} holds a .git entry at ${path}`, {
				stage: 'extract',
				remedy: 'remove the .git directory from the tarball'
			});
		}
		const full = at(`${pkg.location}/${path}`);
		const owner = owners.get(full);
		if (owner !== undefined && owner !== pkg.location) {
			throw new BuildsmithError(
				'Conflict',
				`${full} is written by ${owner} and ${pkg.location}`,
				{
					stage: 'layout',
					remedy: 'regenerate the lock so each location holds one package'
				}
			);
		}
		owners.set(full, pkg.location);
		meter.spend('files');
		meter.spend('expanded', bytes.byteLength);
		await vfs.put(full, bytes, { executable: (mode & 0o111) !== 0 });
		counters.files++;
	};

	const extract = async (pkg: NpmLockedPackage, digest: Digest) => {
		const stored = await host.blobs.get(digest);
		if (!stored) {
			throw new BuildsmithError('Unsatisfiable', `${digest} is missing from the store`, {
				stage: 'extract'
			});
		}
		try {
			const plain = gunzip(stored, { maxBytes: limits.expandedBytes });
			const npmIgnores = new Set<string>();
			for await (const entry of untarStream(plain, {
				strip: 1,
				links: 'keep',
				maxEntries: limits.entries,
				maxEntryBytes: limits.entryBytes,
				maxTotalBytes: limits.expandedBytes
			})) {
				if (entry.type === 'symlink' && entry.linkTarget !== undefined) {
					vfs.symlink(at(`${pkg.location}/${entry.path}`), entry.linkTarget);
					counters.files++;
					continue;
				}
				if (entry.type !== 'file') continue;
				// npm stores a .gitignore as .npmignore, unless the package has its own .npmignore
				let file = entry.path;
				const name = file.slice(file.lastIndexOf('/') + 1);
				if (name === '.npmignore') npmIgnores.add(file);
				else if (name === '.gitignore') {
					file = `${file.slice(0, -'.gitignore'.length)}.npmignore`;
					if (npmIgnores.has(file)) continue;
				}
				meter.reserve(entry.size);
				try {
					await put(pkg, file, await collect(entry.body), entry.mode);
				} finally {
					meter.release(entry.size);
				}
			}
		} catch (error) {
			throw toArchiveError(error, pkg);
		}
	};

	const installOne = async (pkg: NpmLockedPackage): Promise<Done> => {
		signal?.throwIfAborted();
		const digest = await fetchArchive(pkg, tarballOf(pkg, options.registry));
		await extract(pkg, digest);
		counters.extracted++;
		sink.emit({
			task: pkg.location,
			stage: 'extract',
			severity: 'info',
			message: `extracted ${pkg.name}`
		});
		return {
			pkg,
			digest,
			provenance: pkg.integrity !== undefined ? 'lock-digest' : 'trust-on-first-use'
		};
	};

	const tarballs = plan.filter((pkg) => pkg.kind === 'tarball');
	const scheduler = new Scheduler();
	for (const pkg of tarballs) {
		scheduler.add({
			id: pkg.location,
			origin: originOf(pkg, options.registry),
			run: () => installOne(pkg)
		});
	}
	const ran = await scheduler.run({
		budget: meter,
		...(signal ? { signal } : {}),
		concurrency: meter.budget.maxConcurrentFetches
	});
	const done = tarballs.map((pkg) => ran.results.get(pkg.location) as Done);

	const selected: SelectedNpmPackage[] = done.map(({ pkg, digest, provenance }) => ({
		name: pkg.name,
		version: pkg.version,
		location: pkg.location,
		kind: 'tarball',
		provenance,
		digest,
		...(pkg.integrity !== undefined ? { integrity: pkg.integrity } : {})
	}));

	const links = plan.filter((pkg) => pkg.kind === 'link');
	for (const pkg of links) {
		const to = joinInside(directory, pkg.resolved ?? '', pkg);
		const from = at(pkg.location).split('/').slice(0, -1);
		vfs.symlink(at(pkg.location), relativePath(from, to));
		selected.push({
			name: pkg.name,
			version: pkg.version,
			location: pkg.location,
			kind: 'link',
			provenance: 'trust-on-first-use'
		});
	}

	const installed = [...tarballs, ...links];
	const patches = await applyPatches();
	const requiresExecution = await executionOf();
	linkBins();

	const byLowerCase = new Map<string, string[]>();
	for (const path of vfs.list()) {
		const key = path.toLowerCase();
		byLowerCase.set(key, [...(byLowerCase.get(key) ?? []), path]);
	}
	for (const paths of byLowerCase.values()) {
		if (paths.length > 1) warn(`paths differ only by case: ${paths.join(', ')}`);
	}

	sink.flush();
	return {
		manifest: await vfs.commit(),
		selected,
		skipped,
		requiresExecution,
		patches,
		warnings,
		known: learned,
		stats: counters
	};

	function linkBins(): void {
		const owned = new Map<string, string>();
		for (const pkg of installed) {
			const nm = pkg.location.slice(
				0,
				pkg.location.lastIndexOf('node_modules/') + 'node_modules'.length
			);
			for (const [name, path] of Object.entries(pkg.bin).sort(([a], [b]) =>
				a < b ? -1 : 1
			)) {
				const file = normalizeBin(path);
				if (!BIN_NAME.test(name) || file === undefined) {
					warn(
						`bin ${JSON.stringify(name)} of ${pkg.name} has an unusable name or path`,
						pkg.location
					);
					continue;
				}
				const link = at(`${nm}/.bin/${name}`);
				const targetPath = at(`${pkg.location}/${file}`);
				if (owned.has(link)) {
					warn(
						`bin ${name} of ${pkg.name} is already linked for ${owned.get(link)}`,
						pkg.location
					);
					continue;
				}
				if (pkg.kind === 'tarball') {
					const entry = vfs.entry(targetPath);
					if (!entry || (entry.mode !== '100644' && entry.mode !== '100755')) {
						warn(
							`bin ${name} of ${pkg.name} names ${file}, which is not in the package`,
							pkg.location
						);
						continue;
					}
					vfs.chmod(targetPath, true);
				}
				owned.set(link, pkg.name);
				vfs.symlink(link, relativePath(link.split('/').slice(0, -1), targetPath));
			}
		}
	}

	async function executionOf(): Promise<NpmExecution[]> {
		const out: NpmExecution[] = [];
		for (const pkg of tarballs) {
			if (!pkg.hasInstallScript) continue;
			let scripts: string[] = [];
			try {
				const text = await vfs.readText(at(`${pkg.location}/package.json`));
				const parsed: unknown = text === null ? {} : JSON.parse(text);
				const defined = (parsed as { scripts?: Record<string, unknown> }).scripts ?? {};
				scripts = LIFECYCLE.filter((name) => typeof defined[name] === 'string');
			} catch {
				scripts = [];
			}
			out.push({
				location: pkg.location,
				name: pkg.name,
				version: pkg.version,
				scripts: scripts.length > 0 ? scripts : ['install']
			});
		}
		return out;
	}

	async function applyPatches(): Promise<NpmPatchOutcome[]> {
		const files = options.patchFiles ?? [];
		if (files.length === 0) return [];
		const out: NpmPatchOutcome[] = [];
		const usable: PatchPackageFile[] = [];
		for (const file of files) {
			try {
				patchPackageSet([file]);
				usable.push(file);
			} catch (error) {
				out.push({
					package: file.fileName,
					description: file.fileName,
					status: 'skipped',
					reason: messageOf(error)
				});
			}
		}
		const { set, local } = patchPackageSet(usable);
		const texts = new Map(local.map((item) => [item.path, item.text] as const));
		const versions = new Map(local.map((item) => [item.path, item.version] as const));
		const digested: PatchSet = new Map();
		for (const [name, specs] of set) {
			digested.set(
				name,
				specs.map((spec): PatchSpec => ({
					...spec,
					sha256: sha256Hex(texts.get(spec.url.slice(6)) ?? '')
				}))
			);
		}
		checkPatchSet(digested, policy);
		const onFailure = policy.patches?.onFailure ?? 'exit';
		for (const [name, specs] of digested) {
			for (const spec of specs) {
				const text = texts.get(spec.url.slice(6)) ?? '';
				const version = versions.get(spec.url.slice(6)) ?? '';
				const base = { package: name, description: spec.description, sha256: spec.sha256 };
				const off =
					policy.patches?.mode === 'skip'
						? 'patches are disabled by policy'
						: policy.patches?.skipPackages?.includes(name)
							? 'package is listed in skipPackages'
							: undefined;
				// patch-package patches the copy at this path from the project root, nothing else
				const targets = tarballs.filter(
					(pkg) =>
						pkg.version === version &&
						splitLocation(pkg.location).prefix === '' &&
						splitLocation(pkg.location).names.join('/') === name
				);
				if (off !== undefined || targets.length === 0) {
					out.push({
						...base,
						status: 'skipped',
						reason: off ?? `no installed copy of ${name} ${version}`
					});
					continue;
				}
				for (const pkg of targets) {
					const failure = await patchOne(at(pkg.location), text, spec.depth);
					if (failure === undefined) {
						out.push({ ...base, location: pkg.location, status: 'applied' });
					} else if (onFailure === 'exit') {
						throw new BuildsmithError(
							'Conflict',
							`patch ${JSON.stringify(spec.description)} for ${name} does not apply: ${failure}`,
							{
								stage: 'transform',
								remedy: 'regenerate the patch, or set patches.onFailure to tolerate',
								detail: {
									package: name,
									description: spec.description,
									reason: failure
								}
							}
						);
					} else {
						warn(`patch ${spec.description} failed: ${failure}`, pkg.location);
						out.push({
							...base,
							location: pkg.location,
							status: 'failed',
							reason: failure
						});
					}
				}
			}
		}
		return out;
	}

	async function patchOne(dir: string, text: string, depth: number): Promise<string | undefined> {
		const parsed = parseUnifiedDiff(text);
		if (!parsed.ok) return parsed.reason;
		const files = new Map<string, string>();
		try {
			const paths = parsed.files.flatMap((file) =>
				[file.oldPath, file.newPath].flatMap((path) =>
					path === null ? [] : [stripPath(path, file.bare ? 0 : depth)]
				)
			);
			for (const path of new Set(paths)) {
				const current = await vfs.readText(`${dir}/${path}`);
				if (current !== null) files.set(path, current);
			}
		} catch (error) {
			return messageOf(error);
		}
		const result = applyPatch(files, text, depth);
		if (!result.ok)
			return `${result.reason}${result.file === undefined ? '' : ` in ${result.file}`}`;
		for (const path of result.changed) {
			const next = result.files.get(path);
			if (next === undefined) vfs.delete(`${dir}/${path}`);
			else vfs.write(`${dir}/${path}`, new TextEncoder().encode(next));
		}
		return undefined;
	}
}

/**
 * The locations of the candidates a root or workspace dependency reaches through other
 * candidates. A package whose only parents were skipped, such as the dependency of a platform
 * binary for another system, is not reached. A lock that names no root dependencies keeps every
 * candidate.
 */
function reachable(
	lock: ParsedNpmLock,
	candidates: readonly NpmLockedPackage[],
	options: Pick<NpmInstallOptions, 'dev' | 'optional'>
): Set<string> {
	const byLocation = new Map(candidates.map((pkg) => [pkg.location, pkg] as const));
	const everywhere = new Set(lock.packages.map((pkg) => pkg.location));
	const roots: { from: string; name: string }[] = [];
	const addRoots = (
		from: string,
		deps: Pick<
			NpmWorkspace,
			'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies'
		>
	) => {
		const names = [
			...Object.keys(deps.dependencies),
			...Object.keys(deps.peerDependencies),
			...(options.dev === true ? Object.keys(deps.devDependencies) : []),
			...(options.optional === false ? [] : Object.keys(deps.optionalDependencies))
		];
		for (const name of names) roots.push({ from, name });
	};
	addRoots('', lock.root);
	for (const member of lock.workspaces) addRoots(member.path, member);
	if (roots.length === 0) return new Set(byLocation.keys());

	const seen = new Set<string>();
	const queue: string[] = [];
	const visit = (from: string, name: string) => {
		// the nearest copy decides, and it is a dead end when it was skipped
		const found = resolveFrom((location) => everywhere.has(location), from, name);
		if (found !== undefined && byLocation.has(found) && !seen.has(found)) {
			seen.add(found);
			queue.push(found);
		}
	};
	for (const root of roots) visit(root.from, root.name);
	for (const pkg of candidates) if (pkg.kind === 'link') visit('', pkg.name);
	while (queue.length > 0) {
		const pkg = byLocation.get(queue.pop()!)!;
		const names = [
			...Object.keys(pkg.dependencies),
			...(options.optional === false ? [] : Object.keys(pkg.optionalDependencies)),
			...Object.keys(pkg.peerDependencies).filter((name) => !pkg.optionalPeers.includes(name))
		];
		for (const name of names) visit(pkg.location, name);
	}
	return seen;
}

/** A failure a second attempt can fix: a server error, rate limit or dropped connection. */
function transient(error: unknown): boolean {
	if (isBuildsmithError(error, 'NetworkFailure')) {
		const status = error.detail?.status;
		return typeof status === 'number' && (status >= 500 || status === 429);
	}
	return error instanceof TypeError;
}

function normalizeTarget(target: Pick<Target, 'os' | 'arch' | 'abi'>): {
	os: string;
	arch: string;
	libc: string | undefined;
} {
	const os = target.os.toLowerCase();
	const arch = target.arch.toLowerCase();
	const abi = target.abi?.toLowerCase();
	return {
		os: OS_NAMES[os] ?? os,
		arch: ARCH_NAMES[arch] ?? arch,
		libc:
			abi === undefined
				? undefined
				: abi.startsWith('musl')
					? 'musl'
					: /^(gnu|glibc)/.test(abi)
						? 'glibc'
						: undefined
	};
}

function originOf(pkg: NpmLockedPackage, config: NpmRegistryConfig | undefined): string {
	try {
		return new URL(tarballOf(pkg, config)).host;
	} catch {
		return 'invalid';
	}
}

function tarballOf(pkg: NpmLockedPackage, config: NpmRegistryConfig | undefined): string {
	return (
		pkg.resolved ??
		tarballUrl(
			pkg.registry ?? registryFor(pkg.packageName, config),
			pkg.packageName,
			pkg.version
		)
	);
}

function validUrl(url: string): boolean {
	try {
		new URL(url);
		return true;
	} catch {
		return false;
	}
}

const list = (values: readonly string[]) => (values.length === 0 ? 'any' : values.join('|'));

/** The bin path as a clean relative path, or undefined when it climbs out or is absolute. */
function normalizeBin(path: string): string | undefined {
	const parts = path.split('/').filter((part) => part !== '' && part !== '.');
	if (parts.length === 0 || path.startsWith('/') || path.includes('\\') || path.includes('\0'))
		return undefined;
	return parts.includes('..') ? undefined : parts.join('/');
}

/** Joins a lock-relative path onto a directory and throws `PolicyDenied` if it leaves the tree. */
function joinInside(directory: string, path: string, pkg: NpmLockedPackage): string[] {
	const out = directory === '' ? [] : directory.split('/');
	for (const part of path.split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') {
			if (out.pop() === undefined) throw escaped(pkg);
		} else out.push(part);
	}
	if (out.length === 0) throw escaped(pkg);
	return out;
}

function escaped(pkg: NpmLockedPackage): BuildsmithError {
	return new BuildsmithError(
		'PolicyDenied',
		`workspace link ${pkg.location} leaves the project`,
		{
			stage: 'layout',
			remedy: 'keep workspace directories inside the project'
		}
	);
}

/** The relative path from directory `from` to `to`, both as segment lists from the same root. */
function relativePath(from: string[], to: string[] | string): string {
	const dest = typeof to === 'string' ? to.split('/') : to;
	let common = 0;
	while (common < from.length && common < dest.length - 1 && from[common] === dest[common])
		common++;
	return [...from.slice(common).map(() => '..'), ...dest.slice(common)].join('/');
}

function verifying(
	input: ReadableStream<Uint8Array>,
	sri: { algorithm: 'sha512' | 'sha384' | 'sha256' | 'sha1'; base64: string },
	label: string
): ReadableStream<Uint8Array> {
	const algorithm = { sha512, sha384, sha256, sha1 }[sri.algorithm];
	const hasher = algorithm.create();
	return input.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				hasher.update(chunk);
				controller.enqueue(chunk);
			},
			flush() {
				const actual = btoa(String.fromCharCode(...hasher.digest()));
				if (actual !== sri.base64) {
					throw new BuildsmithError(
						'IntegrityMismatch',
						`${label} does not match its ${sri.algorithm} integrity`,
						{
							stage: 'verify',
							remedy: 'fetch the tarball again or regenerate the lock',
							detail: {
								expected: `${sri.algorithm}-${sri.base64}`,
								actual: `${sri.algorithm}-${actual}`
							}
						}
					);
				}
			}
		})
	);
}

function toArchiveError(error: unknown, pkg: NpmLockedPackage): unknown {
	if (isBuildsmithError(error)) return error;
	if (error instanceof TarLimitError) {
		return new BuildsmithError('BudgetExhausted', error.message, {
			stage: 'extract',
			cause: error
		});
	}
	const refused =
		error instanceof TarParseError ||
		error instanceof TarPathError ||
		error instanceof TarTypeError;
	return new BuildsmithError(
		'PolicyDenied',
		refused
			? (error as Error).message
			: `${pkg.name}@${pkg.version} is not a readable gzip tarball`,
		{ stage: 'extract', cause: error }
	);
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

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		chunks.push(next.value);
		total += next.value.byteLength;
	}
	if (chunks.length === 1) return chunks[0]!;
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
