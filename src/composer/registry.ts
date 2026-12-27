import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import { sha256Hex } from '../core/hash';
import type { Host } from '../core/types';
import { publicHttpsRemote } from '../git/transport/http';
import {
	candidateOf,
	distOf,
	isObject,
	malformed,
	orderCandidates,
	plainObject,
	sourceOf
} from './candidate';
import {
	drain,
	guardedContent,
	guardedFetch,
	guardedIndex,
	type CachedDocument,
	type DocumentCache,
	type FetchOptions
} from './http';
import { expandMinified } from './metadata';
import type { Candidate, Repository } from './repository';
import type { SolverRepository } from './solver';
import { vcsRepository, type VcsRepository, type VcsWarning } from './vcs';

type Json = Record<string, unknown>;

/** Options shared by every registry. The cache may be shared so repositories reuse bodies. */
export interface RegistryOptions {
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	/** Decides which hosts a request may use. Default `publicHttpsRemote`. */
	allowRemote?: (url: URL) => boolean;
	/** Stored bodies and validators by URL. Share one cache to reuse them; see `openDocumentCache`. */
	cache?: DocumentCache;
	/** Largest JSON document accepted, in bytes. Default 16 MiB. */
	maxDocumentBytes?: number;
	/** Largest provider index accepted, in bytes. Default 32 MiB. */
	maxIndexBytes?: number;
	/** Milliseconds a stored document is fresh when the server sends no `max-age`. Default ten minutes. */
	freshMs?: number;
	/** Answers from the cache only and sends no request. A document that was never stored throws. */
	offline?: boolean;
}

/** Options for a Composer HTTP repository. */
export interface ComposerRepositoryOptions extends RegistryOptions {
	/** The repository URL, where `packages.json` lives. */
	url: string;
	/** Also reads the `~dev` documents, which hold dev branches. Default false. */
	dev?: boolean;
}

/** A local path package. The caller reads its `composer.json`; `url` is the path the repository names. */
export interface PathPackage {
	composerJson: Json;
	url: string;
	/** Used when the `composer.json` has no `version`. */
	fallbackVersion?: string;
}

/** One repository in a project's list, with the Composer filters that apply to it. */
export interface RepositoryEntry {
	repository: Repository;
	canonical?: boolean;
	only?: readonly string[];
	exclude?: readonly string[];
}

/** A repository the reader left out because its type is not supported. */
export interface SkippedRepository {
	url: string | undefined;
	type: string;
	reason: string;
}

/** Options for {@link repositoriesFromComposerJson} and {@link repositoriesWithWarnings}. */
export interface RepositoryDeps extends RegistryOptions {
	/** Local path packages, matched to `path` repositories by URL. */
	paths?: readonly PathPackage[];
	/** Reads `~dev` documents. Default: true when the project's `minimum-stability` is dev. */
	dev?: boolean;
}

const PACKAGE_NAME = /^[a-z0-9]([_.-]?[a-z0-9]+)*\/[a-z0-9](([_.]|-{1,2})?[a-z0-9]+)*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DOCUMENT_CAP = 16 * 1024 * 1024;
const INDEX_CAP = 32 * 1024 * 1024;
const PACKAGIST = 'https://repo.packagist.org';
const DRUPAL = 'https://packages.drupal.org/8';
const UNSUPPORTED = ['artifact', 'svn', 'hg', 'pear'];

/**
 * A Composer v1 or v2 repository at `url`. Reads `packages.json` once, then reads each name's
 * documents once: `metadata-url` for v2, or `provider-includes` and `providers-url` for v1. Names
 * the repository does not serve are answered with no request. Throws `NetworkFailure` for a
 * missing or malformed document, `PolicyDenied` for a refused host, and `BudgetExhausted` past a
 * meter limit.
 */
export function composerRepository(options: ComposerRepositoryOptions): SolverRepository {
	const { host, meter } = options;
	const allowRemote = options.allowRemote ?? publicHttpsRemote;
	const cache = options.cache ?? new Map<string, CachedDocument>();
	const packagesUrl = new URL('packages.json', `${options.url.replace(/\/+$/, '')}/`).href;
	const dev = options.dev === true;
	const documentCap = options.maxDocumentBytes ?? DOCUMENT_CAP;
	const indexCap = options.maxIndexBytes ?? INDEX_CAP;
	let access: Access = { headers: {} };
	const fetchOptions = (maxBytes: number, signal?: AbortSignal): FetchOptions => ({
		meter,
		allowRemote,
		maxBytes,
		cache,
		accept: 'application/json',
		headers: access.headers,
		authHost: access.authHost,
		...(access.scope ? { scope: access.scope } : {}),
		freshMs: options.freshMs,
		offline: options.offline === true,
		...(signal ? { signal } : {})
	});
	const indexOptions = (signal?: AbortSignal) => fetchOptions(indexCap, signal);
	const at = (template: string, values: Record<string, string>) =>
		new URL(fill(template, values), packagesUrl).href;

	let root: Promise<Json> | undefined;
	const loadRoot = (signal?: AbortSignal): Promise<Json> => {
		if (!root) {
			root = readRoot(signal).catch((error: unknown) => {
				root = undefined;
				throw error;
			});
		}
		return root;
	};
	const readRoot = async (signal?: AbortSignal): Promise<Json> => {
		access = await accessFor(host, packagesUrl);
		const doc = await guardedFetch(host, packagesUrl, fetchOptions(documentCap, signal));
		if (!doc) {
			throw new BuildsmithError('NetworkFailure', `no packages.json at ${packagesUrl}`, {
				stage: 'fetch',
				remedy: 'check the repository URL'
			});
		}
		return documentOf(doc.bytes, packagesUrl);
	};

	const indexes = new Map<string, Promise<Map<string, string>>>();
	// an index is read and scanned once per repository, not once per name it is asked about
	const providerIndex = (
		url: string,
		open: () => Promise<ReadableStream<Uint8Array> | null>
	): Promise<Map<string, string>> => {
		let pending = indexes.get(url);
		if (!pending) {
			pending = open().then((body) => (body ? providerIndexOf(body, meter) : new Map()));
			indexes.set(url, pending);
			pending.catch(() => indexes.delete(url));
		}
		return pending;
	};

	const providerRecords = async (
		doc: Json,
		name: string,
		signal?: AbortSignal
	): Promise<Json[]> => {
		const template = doc['providers-url'];
		if (typeof template !== 'string') return [];
		let hash: string | undefined;
		for (const [path, meta] of Object.entries(plainObject(doc['provider-includes']))) {
			const sha256 = isObject(meta) && typeof meta.sha256 === 'string' ? meta.sha256 : '';
			const url = at(path, { hash: sha256 });
			const index = await providerIndex(url, () =>
				path.includes('%hash%') && SHA256.test(sha256)
					? guardedContent(host, url, sha256, indexOptions(signal))
					: guardedIndex(host, url, indexOptions(signal))
			);
			hash = index.get(name);
			if (hash) break;
		}
		if (!hash) return [];
		const url = at(template, { package: name, hash });
		const options = fetchOptions(documentCap, signal);
		let bytes: Uint8Array | undefined;
		if (template.includes('%hash%')) {
			const stream = await guardedContent(host, url, hash, options);
			bytes = stream ? await drain(stream) : undefined;
		} else {
			bytes = (await guardedFetch(host, url, options))?.bytes;
		}
		return bytes ? recordsFor(documentOf(bytes, name), name) : [];
	};

	const metadataRecords = async (
		doc: Json,
		name: string,
		signal?: AbortSignal
	): Promise<Json[]> => {
		const template = doc['metadata-url'];
		if (typeof template !== 'string') return [];
		const documents = (dev ? [name, `${name}~dev`] : [name]).map(async (target) => {
			const fetched = await guardedFetch(
				host,
				at(template, { package: target }),
				fetchOptions(documentCap, signal)
			);
			return fetched ? recordsFor(documentOf(fetched.bytes, target), name) : [];
		});
		return (await Promise.all(documents)).flat();
	};

	const load = async (name: string, signal?: AbortSignal): Promise<Candidate[] | null> => {
		const doc = await loadRoot(signal);
		if (!servable(doc, name)) return null;
		const records = recordsFor(doc, name);
		if (typeof doc['metadata-url'] === 'string') {
			records.push(...(await metadataRecords(doc, name, signal)));
		} else if (typeof doc['providers-url'] === 'string') {
			records.push(...(await providerRecords(doc, name, signal)));
		}
		if (records.length === 0) return null;
		return orderCandidates(records.map((record) => candidateOf(name, record)));
	};

	const providerMemo = new Map<string, Promise<string[]>>();
	const loadProviders = async (name: string, signal?: AbortSignal): Promise<string[]> => {
		const doc = await loadRoot(signal);
		const template = doc['providers-api'];
		if (typeof template !== 'string') return [];
		const fetched = await guardedFetch(
			host,
			at(template, { package: name }),
			fetchOptions(documentCap, signal)
		);
		if (!fetched) return [];
		const list = documentOf(fetched.bytes, name).providers;
		if (!Array.isArray(list)) throw malformed(`providers for ${name} is not a list`);
		return list.map((entry) => {
			if (!isObject(entry) || typeof entry.name !== 'string') {
				throw malformed(`providers for ${name} has an entry without a name`);
			}
			return entry.name;
		});
	};
	const providers = (name: string, signal?: AbortSignal): Promise<string[]> => {
		if (!PACKAGE_NAME.test(name)) return Promise.resolve([]);
		let pending = providerMemo.get(name);
		if (!pending) {
			pending = loadProviders(name, signal);
			providerMemo.set(name, pending);
			pending.catch(() => providerMemo.delete(name));
		}
		return pending;
	};

	const memo = new Map<string, Promise<Candidate[] | null>>();
	return {
		name: options.url,
		providers,
		versions(name, signal) {
			if (!PACKAGE_NAME.test(name)) return Promise.resolve(null);
			let pending = memo.get(name);
			if (!pending) {
				pending = load(name, signal);
				memo.set(name, pending);
				pending.catch(() => memo.delete(name));
			}
			return pending;
		}
	};
}

/** The packagist.org repository, read as a Composer v2 repository. */
export function packagist(options: Omit<ComposerRepositoryOptions, 'url'>): SolverRepository {
	return composerRepository({ ...options, url: PACKAGIST });
}

/** The packages.drupal.org repository that serves `drupal/*`, read as a Composer v1 or v2 repository. */
export function drupalPackagist(options: Omit<ComposerRepositoryOptions, 'url'>): SolverRepository {
	return composerRepository({ ...options, url: DRUPAL });
}

/**
 * A repository of package definitions a project declares inline (`"type": "package"`). Each
 * definition needs a valid name, a version, and an https `dist` or `source` on a public host.
 * Throws `Unsatisfiable` for a definition that breaks a rule and `PolicyDenied` for a URL that is
 * not https on a public host.
 */
export function packageRepository(definitions: readonly Json[]): Repository {
	const byName = new Map<string, Candidate[]>();
	for (const definition of definitions) {
		const name = definition.name;
		if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) {
			throw refuse('package repository entry has no valid vendor/name');
		}
		const dist = distOf(definition.dist);
		const source = sourceOf(definition.source);
		if (!dist && !source && definition.type !== 'metapackage') {
			throw refuse(`${name} has neither a dist nor a source`);
		}
		if (dist) publicUrl(dist.url, `${name} dist`);
		if (source) publicUrl(source.url, `${name} source`);
		byName.set(name, [...(byName.get(name) ?? []), candidateOf(name, definition)]);
	}
	return {
		name: 'package',
		versions(name) {
			const list = byName.get(name);
			return Promise.resolve(list ? orderCandidates(list) : null);
		}
	};
}

/**
 * Local path packages. Each record is a `composer.json` the caller has already read; the version
 * is its `version`, or `fallbackVersion` when it has none. Throws `Unsatisfiable` when a record has
 * no name or no version.
 */
export function pathRepository(entries: readonly PathPackage[]): Repository {
	const built = entries.map((entry) => {
		const name = entry.composerJson.name;
		if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) {
			throw refuse(`path package at ${entry.url} has no valid vendor/name`);
		}
		const version =
			typeof entry.composerJson.version === 'string'
				? entry.composerJson.version
				: entry.fallbackVersion;
		if (version === undefined) {
			throw refuse(`path package ${name} has no version and no fallbackVersion`);
		}
		return {
			name,
			candidate: candidateOf(name, entry.composerJson, {
				version,
				dist: { type: 'path', url: entry.url }
			})
		};
	});
	return {
		name: 'path',
		versions(name) {
			const found = built.filter((item) => item.name === name).map((item) => item.candidate);
			return Promise.resolve(found.length > 0 ? orderCandidates(found) : null);
		}
	};
}

/**
 * Searches repositories in order, following Composer's filters. A repository whose `only` does not
 * match the name, or whose `exclude` does, is skipped. The first canonical repository that has the
 * name ends the search, so a later repository cannot offer it. Candidates from every repository
 * searched are merged and ordered newest first, with the first repository's record kept for a
 * repeated version.
 */
export function compositeRepository(
	entries: readonly RepositoryEntry[],
	options: { canonical?: boolean } = {}
): SolverRepository {
	const defaultCanonical = options.canonical ?? true;
	const hooked = entries.some(
		(entry) => (entry.repository as SolverRepository).providers !== undefined
	);
	const providers = async (name: string, signal?: AbortSignal): Promise<string[]> => {
		const names = new Set<string>();
		for (const entry of entries) {
			const hook = (entry.repository as SolverRepository).providers;
			if (!hook) continue;
			for (const provider of await hook.call(entry.repository, name, signal)) {
				if (allows(entry, provider)) names.add(provider);
			}
		}
		return [...names];
	};
	return {
		name: 'composite',
		...(hooked ? { providers } : {}),
		async versions(name, signal) {
			const pool: Candidate[] = [];
			let found = false;
			for (const entry of entries) {
				if (!allows(entry, name)) continue;
				const list = await entry.repository.versions(name, signal);
				if (list === null) continue;
				found = true;
				pool.push(...list);
				if (entry.canonical ?? defaultCanonical) break;
			}
			return found ? orderCandidates(pool) : null;
		}
	};
}

/**
 * The repository list a `composer.json` declares, in Composer's order, with the repositories
 * {@link repositoriesWithWarnings} skipped left out. Use that function to see what was skipped.
 */
export function repositoriesFromComposerJson(
	composerJson: Json,
	deps: RepositoryDeps
): RepositoryEntry[] {
	return repositoriesWithWarnings(composerJson, deps).repositories;
}

/**
 * The repository list a `composer.json` declares, in Composer's order: the declared
 * `repositories`, then packagist.org unless `"packagist.org": false` turns it off. Accepts the array
 * and object forms. `vcs`, `github` and `git` repositories are read by {@link vcsRepository}. An
 * `artifact`, `svn`, `hg`, `pear` or unknown type is left out and listed in `skipped` with its type
 * and URL. `warnings` gathers the repairs and skips of every vcs repository, and fills as they are read.
 * Throws `Unsatisfiable` for a `path` repository with no matching entry in `deps.paths`.
 */
export function repositoriesWithWarnings(
	composerJson: Json,
	deps: RepositoryDeps
): {
	repositories: RepositoryEntry[];
	skipped: SkippedRepository[];
	readonly warnings: VcsWarning[];
} {
	const cache = deps.cache ?? new Map<string, CachedDocument>();
	const dev = deps.dev ?? composerJson['minimum-stability'] === 'dev';
	const shared = { ...deps, cache, dev };
	const disabled = new Set<string>();
	const declared = declarations(composerJson.repositories, disabled);

	const entries: RepositoryEntry[] = [];
	const skipped: SkippedRepository[] = [];
	const vcsRepos: VcsRepository[] = [];
	for (const { label, repo } of declared) {
		const type = repo.type;
		if (typeof type !== 'string') throw refuse(`repository ${label ?? ''} has no type`);
		const only = stringList(repo.only);
		const exclude = stringList(repo.exclude);
		const scope = {
			...(typeof repo.canonical === 'boolean' ? { canonical: repo.canonical } : {}),
			...(only ? { only } : {}),
			...(exclude ? { exclude } : {})
		};
		if (type === 'composer') {
			const url = repo.url;
			if (typeof url !== 'string') throw refuse('composer repository has no url');
			publicUrl(url, 'composer repository');
			entries.push({ ...scope, repository: composerRepository({ ...shared, url }) });
		} else if (type === 'package') {
			if (!isObject(repo.package)) throw refuse('package repository has no package object');
			entries.push({ ...scope, repository: packageRepository([repo.package]) });
		} else if (type === 'path') {
			const url = repo.url;
			const match = deps.paths?.find((entry) => entry.url === url);
			if (typeof url !== 'string' || !match) {
				throw refuse(`no composer.json supplied for path repository ${String(url)}`);
			}
			entries.push({ ...scope, repository: pathRepository([match]) });
		} else if (type === 'vcs' || type === 'git' || type === 'github') {
			const url = repo.url;
			if (typeof url !== 'string') throw refuse(`${type} repository has no url`);
			const repository = vcsRepository({ ...shared, url });
			vcsRepos.push(repository);
			entries.push({ ...scope, repository });
		} else {
			skipped.push({
				url: typeof repo.url === 'string' ? repo.url : undefined,
				type,
				reason: `${type} repositories are not supported`
			});
		}
	}
	if (!disabled.has('packagist.org')) {
		entries.push({ canonical: true, repository: packagist(shared) });
	}
	return {
		repositories: entries,
		skipped,
		get warnings() {
			return vcsRepos.flatMap((repository) => repository.warnings);
		}
	};
}

/** Whether a glob pattern (`*` as the only wildcard) matches a package name, ignoring case. */
export function globMatch(pattern: string, name: string): boolean {
	const body = pattern
		.toLowerCase()
		.split('*')
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
		.join('.*');
	return new RegExp(`^${body}$`).test(name);
}

function allows(entry: RepositoryEntry, name: string): boolean {
	if (entry.only && !entry.only.some((pattern) => globMatch(pattern, name))) return false;
	return !(entry.exclude ?? []).some((pattern) => globMatch(pattern, name));
}

/** Whether a root document lists the name as available. With no list or pattern, every name is. */
function servable(root: Json, name: string): boolean {
	const listed = root['available-packages'];
	const patterns = root['available-package-patterns'];
	if (!Array.isArray(listed) && !Array.isArray(patterns)) return true;
	if (Array.isArray(listed) && listed.includes(name)) return true;
	return (
		Array.isArray(patterns) && patterns.some((p) => typeof p === 'string' && globMatch(p, name))
	);
}

/** The version records a document holds for one name, expanded when the document is minified. */
function recordsFor(doc: Json, name: string): Json[] {
	const value = plainObject(doc.packages)[name];
	if (Array.isArray(value)) {
		const list = doc.minified === 'composer/2.0' ? expandMinifiedOrThrow(value) : value;
		return list.map((record) => asRecord(record, name));
	}
	if (isObject(value)) return Object.values(value).map((record) => asRecord(record, name));
	return [];
}

function expandMinifiedOrThrow(list: unknown[]): unknown[] {
	try {
		return expandMinified(list);
	} catch (cause) {
		throw new BuildsmithError('NetworkFailure', 'a minified version list is malformed', {
			stage: 'resolve',
			remedy: 'check the repository document',
			cause
		});
	}
}

function asRecord(value: unknown, name: string): Json {
	if (!isObject(value)) throw malformed(`${name} has a version record that is not an object`);
	return value;
}

const PROVIDER_ENTRY =
	/"([^"\\]{1,255})"\s{0,256}:\s{0,256}\{\s{0,256}"sha256"\s{0,256}:\s{0,256}"([0-9a-f]{64})"/g;

const CARRY = 2048;

/**
 * Reads a provider index once and keeps the first `sha256` each package name carries in it. An
 * entry can straddle two chunks, so the tail of each chunk is carried into the next one; the carry
 * covers the widest entry the whitespace allowance can produce. Each chunk is reserved on the meter
 * while it is read.
 */
async function providerIndexOf(
	body: ReadableStream<Uint8Array>,
	meter: BudgetMeter
): Promise<Map<string, string>> {
	const index = new Map<string, string>();
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let carry = '';
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) return index;
			const size = next.value.byteLength;
			meter.reserve(size);
			try {
				const text = carry + decoder.decode(next.value, { stream: true });
				for (const [, name, hash] of text.matchAll(PROVIDER_ENTRY)) {
					if (name !== undefined && hash !== undefined && !index.has(name)) {
						index.set(name, hash);
					}
				}
				carry = text.slice(-CARRY);
			} finally {
				meter.release(size);
			}
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

function stringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter((item): item is string => typeof item === 'string');
}

/** The `repositories` entries as `{ label, repo }`; a `false` value adds the name to `disabled`. */
function declarations(
	value: unknown,
	disabled: Set<string>
): { label: string | undefined; repo: Json }[] {
	const out: { label: string | undefined; repo: Json }[] = [];
	const items: [string | undefined, unknown][] = Array.isArray(value)
		? value.flatMap((item): [string | undefined, unknown][] =>
				isObject(item) && typeof item.type !== 'string'
					? Object.entries(item)
					: [[undefined, item]]
			)
		: isObject(value)
			? Object.entries(value)
			: [];
	for (const [label, item] of items) {
		if (item === false) {
			if (label !== undefined) disabled.add(label);
			continue;
		}
		if (!isObject(item)) throw refuse(`repository ${label ?? ''} is not an object`);
		out.push({ label, repo: item });
	}
	return out;
}

/** Throws `PolicyDenied` unless the URL is https on a public host. */
function publicUrl(value: string, what: string): void {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new BuildsmithError('PolicyDenied', `${what} is not a URL`, { stage: 'resolve' });
	}
	if (!publicHttpsRemote(url)) {
		throw new BuildsmithError('PolicyDenied', `${what} must be https on a public host`, {
			stage: 'resolve',
			remedy: 'use an https URL on a public host'
		});
	}
}

function documentOf(bytes: Uint8Array, source: string): Json {
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bytes));
	} catch (cause) {
		throw new BuildsmithError('NetworkFailure', `${source} is not JSON`, {
			stage: 'fetch',
			remedy: 'check that the URL serves a Composer repository document',
			cause
		});
	}
	if (!isObject(parsed)) throw malformed(`${source} is not a JSON object`);
	return parsed;
}

function fill(template: string, values: Record<string, string>): string {
	return template.replace(/%(\w+)%/g, (all, key: string) => values[key] ?? all);
}

type Access = { headers: Record<string, string>; authHost?: string; scope?: string };

/**
 * The credential the host leases for a repository URL, as a request header bound to that URL's
 * host. The scope is a digest of the header and keys the in-memory cache for that host only.
 */
async function accessFor(host: Pick<Host, 'credentials'>, url: string): Promise<Access> {
	const authHost = new URL(url).host;
	const lease = await host.credentials.lease({ host: authHost, purpose: 'read' });
	if (!lease) return { headers: {}, authHost };
	const value =
		lease.scheme === 'bearer' ? `Bearer ${lease.value}` : `Basic ${btoa(lease.value)}`;
	return { headers: { authorization: value }, authHost, scope: sha256Hex(value) };
}

function refuse(message: string): BuildsmithError {
	return new BuildsmithError('Unsatisfiable', message, {
		stage: 'resolve',
		remedy: 'fix the record or the repository that serves it'
	});
}
