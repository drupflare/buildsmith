import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import { digestOf, hashingStream, parseDigest, type Digest } from '../core/hash';
import type { BlobStore, Host } from '../core/types';
import { createMemoryBlobStore, putBytes, readBytes } from '../storage/cas';

/** Redirects followed for one request. Each hop is checked against the host policy. */
export const MAX_REDIRECTS = 3;

/** How long a stored copy stays fresh when the server sends no `max-age`. */
export const DEFAULT_FRESH_MS = 10 * 60 * 1000;

/** Bytes read per range when a stored body is streamed back. */
const STORED_CHUNK = 64 * 1024;

const PRIVATE = 'private ';
const INDEX_VERSION = 1;

// private bodies never reach the host's store; they live as long as their cache does
const privateStores = new WeakMap<DocumentCache, BlobStore>();

function storeFor(blobs: BlobStore, cache: DocumentCache, key: string): BlobStore {
	if (!key.startsWith(PRIVATE)) return blobs;
	let store = privateStores.get(cache);
	if (!store) privateStores.set(cache, (store = createMemoryBlobStore()));
	return store;
}

/**
 * A stored body and the validators that let a later request ask whether it changed. `digest` is
 * absent for a document the server reported missing. `expires` is the epoch millisecond until which
 * the copy needs no request.
 */
export interface CachedDocument {
	digest?: Digest;
	size: number;
	etag?: string;
	lastModified?: string;
	expires?: number;
}

/** Cached documents by key. A `Map` works; {@link openDocumentCache} keeps one in a blob store. */
export interface DocumentCache {
	get(key: string): CachedDocument | undefined;
	set(key: string, entry: CachedDocument): unknown;
	delete(key: string): unknown;
}

/** A {@link DocumentCache} whose index lives in a blob store. */
export interface PersistedDocumentCache extends DocumentCache {
	/** Writes the index and deletes evicted bodies. Returns the index digest to reopen the cache with. */
	flush(): Promise<Digest>;
}

/** Limits, policy and headers for one request. */
export interface FetchOptions {
	meter: BudgetMeter;
	/** Decides which hosts a request may use. */
	allowRemote: (url: URL) => boolean;
	signal?: AbortSignal;
	accept?: string;
	/** Largest body accepted. Throws `BudgetExhausted` past it. */
	maxBytes: number;
	/** Read by the cached fetches only. */
	cache?: DocumentCache;
	/** Sent with each request. `authorization` goes only to the host named by `authHost`. */
	headers?: Record<string, string>;
	/** The host the credential in `headers` was leased for. Any other host gets no `authorization`. */
	authHost?: string;
	/** Credential scope. Documents fetched from `authHost` under a scope stay in memory. */
	scope?: string;
	/** Milliseconds a stored copy stays fresh when the server sends no `max-age`. Default ten minutes. */
	freshMs?: number;
	/** Sends no request. Answers from stored copies and throws `NetworkFailure` for anything not stored. */
	offline?: boolean;
	/** Clock in epoch milliseconds. Default `Date.now`. */
	now?: () => number;
}

/** A body and how it was obtained: `hit` when the store answered, `miss` when the server sent it. */
export interface FetchedDocument {
	bytes: Uint8Array;
	cache: 'hit' | 'miss';
}

/**
 * Sends a GET and follows up to {@link MAX_REDIRECTS} redirects. Each hop must be https on a host
 * `allowRemote` accepts, and each hop costs one request on the meter. Returns the final response
 * whatever its status. Throws `PolicyDenied` for a refused host, `NetworkFailure` when the
 * redirects run out or when `offline` is set, and `BudgetExhausted` past a request limit.
 */
export async function guardedRequest(
	host: Pick<Host, 'fetch'>,
	target: string,
	options: FetchOptions,
	headers: Record<string, string> = {}
): Promise<Response> {
	if (options.offline) throw offlineMiss(target);
	const first = parseTarget(target);
	let current = first;
	for (let hop = 0; ; hop++) {
		if (current.protocol !== 'https:' || !options.allowRemote(current)) {
			throw new BuildsmithError('PolicyDenied', `${current.host} is not an allowed host`, {
				stage: 'fetch',
				remedy: 'use an https URL on a host the repository policy accepts',
				detail: { host: current.host }
			});
		}
		options.meter.spend('requests');
		// a redirect into the leased host must not gain the credential its cache key does not carry
		const leased = first.host === options.authHost && current.host === options.authHost;
		const sent = leased ? headers : withoutAuthorization(headers);
		let response: Response;
		try {
			response = await host.fetch(current.href, {
				redirect: 'manual',
				headers: sent,
				...(options.signal ? { signal: options.signal } : {})
			});
		} catch (cause) {
			options.signal?.throwIfAborted();
			throw new BuildsmithError('NetworkFailure', `${current.host} could not be reached`, {
				stage: 'fetch',
				remedy: 'check the host still serves this address and retry',
				detail: { host: current.host },
				cause
			});
		}
		const location = response.headers.get('location');
		if (response.status >= 300 && response.status < 400 && location) {
			await response.body?.cancel();
			if (hop >= MAX_REDIRECTS) {
				throw new BuildsmithError(
					'NetworkFailure',
					`more than ${MAX_REDIRECTS} redirects`,
					{
						stage: 'fetch',
						remedy: 'point the repository URL at the final document',
						detail: { host: current.host }
					}
				);
			}
			current = new URL(location, current);
			continue;
		}
		return response;
	}
}

/**
 * Fetches a document through the cache. A fresh copy answers with no request. A stale copy with a
 * validator is sent as a conditional request, and a 304 answers from the store. A stored 404 or 410
 * answers null with no request while it is fresh. Returns null for a 404 or 410. Throws
 * `NetworkFailure` for any other failure, or for an unstored document when offline, and
 * `BudgetExhausted` past `maxBytes`.
 */
export async function guardedFetch(
	host: Pick<Host, 'fetch' | 'blobs'>,
	target: string,
	options: FetchOptions
): Promise<FetchedDocument | null> {
	const cache = options.cache ?? new Map<string, CachedDocument>();
	const key = keyOf(target, options);
	const blobs = storeFor(host.blobs, cache, key);
	const now = options.now ?? Date.now;
	let cached = cache.get(key);
	if (cached && (options.offline || isFresh(cached, now))) {
		if (!cached.digest) return null;
		const bytes = await readStored(blobs, cached);
		if (bytes) return { bytes, cache: 'hit' };
		cache.delete(key);
		cached = undefined;
	}
	const response = await guardedRequest(host, target, options, requestHeaders(options, cached));
	if (response.status === 304 && cached?.digest) {
		await response.body?.cancel();
		const bytes = await readStored(blobs, cached);
		if (bytes) {
			record(cache, key, freshnessOf(response, options, now), cached);
			return { bytes, cache: 'hit' };
		}
		cache.delete(key);
		return guardedFetch(host, target, options);
	}
	if (isAbsent(response)) {
		await response.body?.cancel();
		record(cache, key, freshnessOf(response, options, now), { size: 0 });
		return null;
	}
	const fresh = freshnessOf(response, options, now);
	const bytes = await readBody(metered(bodyOf(response, target), options, target), options.meter);
	if (fresh.store) {
		const digest = await putBytes(blobs, bytes);
		record(cache, key, fresh, {
			digest,
			size: bytes.byteLength,
			etag: response.headers.get('etag') ?? undefined,
			lastModified: response.headers.get('last-modified') ?? undefined
		});
	} else {
		cache.delete(key);
	}
	return { bytes, cache: 'miss' };
}

/**
 * Opens a large document for a streamed read. With a validator or a `max-age`, the body is written
 * to the blob store once and every later call reads the stored copy in ranges, after a conditional
 * request that the server answers with a 304 or a fresh copy answers with no request. Without them
 * the body streams straight from the network and nothing is stored. Returns null for a 404 or 410.
 */
export async function guardedIndex(
	host: Pick<Host, 'fetch' | 'blobs'>,
	target: string,
	options: FetchOptions
): Promise<ReadableStream<Uint8Array> | null> {
	const cache = options.cache ?? new Map<string, CachedDocument>();
	const key = keyOf(target, options);
	const blobs = storeFor(host.blobs, cache, key);
	const now = options.now ?? Date.now;
	let cached = cache.get(key);
	if (cached && (options.offline || isFresh(cached, now))) {
		if (!cached.digest) return null;
		const stream = await storedIndex(blobs, cached);
		if (stream) return stream;
		cache.delete(key);
		cached = undefined;
	}
	const response = await guardedRequest(host, target, options, requestHeaders(options, cached));
	if (response.status === 304 && cached?.digest) {
		await response.body?.cancel();
		const stream = await storedIndex(blobs, cached);
		if (stream) {
			record(cache, key, freshnessOf(response, options, now), cached);
			return stream;
		}
		cache.delete(key);
		return guardedIndex(host, target, options);
	}
	if (isAbsent(response)) {
		await response.body?.cancel();
		record(cache, key, freshnessOf(response, options, now), { size: 0 });
		return null;
	}
	const body = metered(bodyOf(response, target), options, target);
	const etag = response.headers.get('etag') ?? undefined;
	const lastModified = response.headers.get('last-modified') ?? undefined;
	const fresh = freshnessOf(response, options, now);
	if (!fresh.store || (etag === undefined && lastModified === undefined && !fresh.declared)) {
		cache.delete(key);
		return body;
	}
	let size = 0;
	const counted = body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				controller.enqueue(chunk);
			}
		})
	);
	const digest = await blobs.putVerified(undefined, counted, { algorithm: 'sha256' });
	checkedSet(blobs).add(digest);
	const entry: CachedDocument = { digest, size, etag, lastModified };
	record(cache, key, fresh, entry);
	return storedStream(blobs, entry);
}

/**
 * Opens a document whose URL names its own SHA-256. The bytes are checked against that digest as
 * they are stored, so a mismatch throws `IntegrityMismatch` and stores nothing. A later call for
 * the same URL and digest reads the stored copy, checked again against the digest, with no
 * request. Returns null for a 404 or 410.
 */
export async function guardedContent(
	host: Pick<Host, 'fetch' | 'blobs'>,
	target: string,
	sha256: string,
	options: FetchOptions
): Promise<ReadableStream<Uint8Array> | null> {
	const cache = options.cache ?? new Map<string, CachedDocument>();
	const key = keyOf(target, options);
	const blobs = storeFor(host.blobs, cache, key);
	const digest: Digest = `sha256:${sha256}`;
	const known = cache.get(key);
	if (known?.digest === digest) {
		const stream = await storedIndex(blobs, known);
		if (stream) return stream;
		cache.delete(key);
	}
	const response = await guardedRequest(host, target, options, requestHeaders(options));
	if (isAbsent(response)) {
		await response.body?.cancel();
		return null;
	}
	let size = 0;
	const counted = metered(bodyOf(response, target), options, target).pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				controller.enqueue(chunk);
			}
		})
	);
	await blobs.putVerified(digest, counted, { algorithm: 'sha256' });
	checkedSet(blobs).add(digest);
	const entry: CachedDocument = { digest, size };
	cache.set(key, entry);
	return storedStream(blobs, entry);
}

/**
 * Opens a {@link DocumentCache} whose index is a blob. Open it with the digest that
 * {@link PersistedDocumentCache.flush} returned; an index that is missing or does not hash to its
 * digest starts the cache empty. Past `maxBytes` the oldest entries are evicted, and their bodies
 * are deleted on flush. Nothing is evicted when the store cannot delete. Entries fetched under a
 * credential scope stay in memory and are never written to the index.
 */
export async function openDocumentCache(
	blobs: BlobStore,
	options: { index?: Digest; maxBytes?: number } = {}
): Promise<PersistedDocumentCache> {
	const entries = await readIndex(blobs, options.index);
	const maxBytes = options.maxBytes ?? Infinity;
	const released: Digest[] = [];
	let total = 0;
	for (const entry of entries.values()) total += entry.size;

	const referenced = (digest: Digest) => [...entries.values()].some((e) => e.digest === digest);
	const forget = (key: string) => {
		const entry = entries.get(key);
		if (!entry) return;
		entries.delete(key);
		total -= entry.size;
		if (blobs.delete && entry.digest && !referenced(entry.digest)) released.push(entry.digest);
	};

	return {
		get: (key) => entries.get(key),
		set(key, entry) {
			forget(key);
			entries.set(key, entry);
			total += entry.size;
			if (!blobs.delete) return;
			while (total > maxBytes && entries.size > 0) {
				const [oldest] = entries.keys();
				forget(oldest!);
			}
		},
		delete: (key) => forget(key),
		async flush() {
			for (const digest of released.splice(0)) {
				if (!referenced(digest)) await blobs.delete?.(digest);
			}
			const persisted = [...entries].filter(([key]) => !key.startsWith(PRIVATE));
			const index = { version: INDEX_VERSION, entries: persisted };
			return putBytes(blobs, new TextEncoder().encode(JSON.stringify(index)));
		}
	};
}

/** Reads a whole stream into one buffer. Use it only on a stream a size cap already bounds. */
export async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const reader = stream.getReader();
	const parts: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		parts.push(next.value);
		total += next.value.byteLength;
	}
	return concat(parts, total);
}

/**
 * Opens a body as a stream counted against the transfer budget and capped at `maxBytes`. The
 * body is not stored, so the caller reads it once and must consume or cancel it. Returns null for
 * a 404 or 410.
 */
export async function guardedStream(
	host: Pick<Host, 'fetch'>,
	target: string,
	options: FetchOptions
): Promise<ReadableStream<Uint8Array> | null> {
	const response = await guardedRequest(host, target, options, requestHeaders(options));
	if (isAbsent(response)) {
		await response.body?.cancel();
		return null;
	}
	return metered(bodyOf(response, target), options, target);
}

function keyOf(target: string, options: FetchOptions): string {
	const leased = options.scope !== undefined && hostOf(target) === options.authHost;
	return leased ? `${PRIVATE}${options.scope} ${target}` : target;
}

function hostOf(target: string): string | undefined {
	try {
		return new URL(target).host;
	} catch {
		return undefined;
	}
}

function isFresh(entry: CachedDocument, now: () => number): boolean {
	return entry.expires !== undefined && entry.expires > now();
}

interface Freshness {
	store: boolean;
	expires: number;
	/** The server said how long to keep the copy, with `max-age` or `no-cache`. */
	declared: boolean;
}

function freshnessOf(response: Response, options: FetchOptions, now: () => number): Freshness {
	const control = response.headers.get('cache-control') ?? '';
	const start = now();
	if (/\bno-store\b/i.test(control)) return { store: false, expires: start, declared: false };
	if (/\bno-cache\b/i.test(control)) return { store: true, expires: start, declared: true };
	const age = /\bmax-age=(\d+)/i.exec(control);
	if (age) return { store: true, expires: start + Number(age[1]) * 1000, declared: true };
	return { store: true, expires: start + (options.freshMs ?? DEFAULT_FRESH_MS), declared: false };
}

/** Stores an entry with its freshness, or drops the key when the response may not be stored. */
function record(cache: DocumentCache, key: string, fresh: Freshness, entry: CachedDocument): void {
	if (fresh.store) cache.set(key, { ...entry, expires: fresh.expires });
	else cache.delete(key);
}

/** The stored body, or null when it is missing or does not match its recorded digest and size. */
async function readStored(blobs: BlobStore, entry: CachedDocument): Promise<Uint8Array | null> {
	if (!entry.digest) return null;
	const bytes = await readBytes(blobs, entry.digest);
	if (!bytes || bytes.byteLength !== entry.size) return null;
	return digestOf(parseDigest(entry.digest).algorithm, bytes) === entry.digest ? bytes : null;
}

// digests a store has checked against their bytes; a blob cannot change under its digest
const checkedIn = new WeakMap<BlobStore, Set<Digest>>();

function checkedSet(blobs: BlobStore): Set<Digest> {
	let set = checkedIn.get(blobs);
	if (!set) checkedIn.set(blobs, (set = new Set()));
	return set;
}

/**
 * Streams a stored body. The first stream of a digest in a store hashes the body against its
 * recorded digest; later streams only check that it is present. A corrupt or missing body returns
 * null so the caller refetches it.
 */
async function storedIndex(
	blobs: BlobStore,
	entry: CachedDocument
): Promise<ReadableStream<Uint8Array> | null> {
	if (!entry.digest) return null;
	const checked = checkedSet(blobs);
	if (checked.has(entry.digest)) {
		return (await blobs.has(entry.digest)) ? storedStream(blobs, entry) : null;
	}
	const body = await blobs.get(entry.digest);
	if (!body) return null;
	const hashing = hashingStream(parseDigest(entry.digest).algorithm);
	const reader = body.pipeThrough(hashing.stream).getReader();
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
	}
	if (hashing.digest() !== entry.digest || hashing.bytes() !== entry.size) return null;
	checked.add(entry.digest);
	return storedStream(blobs, entry);
}

/** Streams a stored body back in ranges of at most `STORED_CHUNK` bytes, so only one range is held at a time. */
function storedStream(blobs: BlobStore, entry: CachedDocument): ReadableStream<Uint8Array> {
	let offset = 0;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (offset >= entry.size) {
				controller.close();
				return;
			}
			const length = Math.min(STORED_CHUNK, entry.size - offset);
			const stream = await blobs.get(entry.digest!, { offset, length });
			if (!stream) {
				controller.error(
					new BuildsmithError(
						'Unsatisfiable',
						`${entry.digest} is missing from the store`,
						{
							stage: 'fetch'
						}
					)
				);
				return;
			}
			const parts: Uint8Array[] = [];
			let total = 0;
			const reader = stream.getReader();
			for (;;) {
				const next = await reader.read();
				if (next.done) break;
				parts.push(next.value);
				total += next.value.byteLength;
			}
			offset += length;
			controller.enqueue(concat(parts, total));
		}
	});
}

async function readIndex(blobs: BlobStore, digest?: Digest): Promise<Map<string, CachedDocument>> {
	const entries = new Map<string, CachedDocument>();
	if (!digest) return entries;
	const bytes = await readBytes(blobs, digest);
	if (!bytes || digestOf(parseDigest(digest).algorithm, bytes) !== digest) return entries;
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return entries;
	}
	if (!isRecord(parsed) || parsed.version !== INDEX_VERSION || !Array.isArray(parsed.entries)) {
		return entries;
	}
	for (const item of parsed.entries) {
		if (Array.isArray(item) && typeof item[0] === 'string' && isEntry(item[1])) {
			entries.set(item[0], item[1]);
		}
	}
	return entries;
}

function isEntry(value: unknown): value is CachedDocument {
	if (!isRecord(value) || typeof value.size !== 'number') return false;
	if (value.digest === undefined) return true;
	if (typeof value.digest !== 'string') return false;
	try {
		parseDigest(value.digest);
		return true;
	} catch {
		return false;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTarget(target: string): URL {
	try {
		return new URL(target);
	} catch {
		throw new BuildsmithError('PolicyDenied', `${target.slice(0, 80)} is not a URL`, {
			stage: 'fetch',
			remedy: 'fix the repository URL or the URL the document names'
		});
	}
}

function requestHeaders(options: FetchOptions, cached?: CachedDocument): Record<string, string> {
	const headers: Record<string, string> = { ...options.headers };
	if (options.accept) headers.accept = options.accept;
	if (cached?.etag) headers['if-none-match'] = cached.etag;
	if (cached?.lastModified) headers['if-modified-since'] = cached.lastModified;
	return headers;
}

function withoutAuthorization(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'authorization')
	);
}

function offlineMiss(target: string): BuildsmithError {
	return new BuildsmithError(
		'NetworkFailure',
		`${target} is not stored and the repository is offline`,
		{
			stage: 'fetch',
			remedy: 'fetch the repository online once so its documents are stored'
		}
	);
}

function isAbsent(response: Response): boolean {
	return response.status === 404 || response.status === 410;
}

function bodyOf(response: Response, target: string): ReadableStream<Uint8Array> {
	if (!response.ok || !response.body) {
		void response.body?.cancel();
		throw new BuildsmithError('NetworkFailure', `HTTP ${response.status} for ${target}`, {
			stage: 'fetch',
			remedy: 'check that the repository still serves this document'
		});
	}
	return response.body;
}

function metered(
	body: ReadableStream<Uint8Array>,
	options: FetchOptions,
	target: string
): ReadableStream<Uint8Array> {
	let seen = 0;
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				seen += chunk.byteLength;
				if (seen > options.maxBytes) {
					throw new BuildsmithError(
						'BudgetExhausted',
						`${target} passes ${options.maxBytes} bytes`,
						{
							stage: 'fetch',
							remedy: 'raise the size cap for this document or narrow the request'
						}
					);
				}
				options.meter.spend('transfer', chunk.byteLength);
				controller.enqueue(chunk);
			}
		})
	);
}

/** Reads a metered stream into one buffer. The bytes are reserved while held and released on return. */
async function readBody(
	stream: ReadableStream<Uint8Array>,
	meter: BudgetMeter
): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let reserved = 0;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			meter.reserve(next.value.byteLength);
			reserved += next.value.byteLength;
			chunks.push(next.value);
		}
		return concat(chunks, reserved);
	} finally {
		meter.release(reserved);
	}
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
	if (chunks.length === 1) return chunks[0]!;
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

/** A declared `http:` URL as `https:`. Drush Make files and old patch lists still use `http:`. */
export const toHttps = (url: string): string => url.replace(/^http:\/\//i, 'https://');
