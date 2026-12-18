import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import type { Digest } from '../core/hash';
import type { BlobStore, Host } from '../core/types';
import { putBytes, readBytes } from '../storage/cas';

/** Redirects followed for one request. Each hop is checked against the host policy. */
export const MAX_REDIRECTS = 3;

/** Bytes read per range when a stored body is streamed back. */
const STORED_CHUNK = 64 * 1024;

/** A stored body, its size, and the validators that let a later request ask whether it changed. */
export interface CachedDocument {
	digest: Digest;
	size: number;
	etag?: string;
	lastModified?: string;
}

/** Cached bodies by URL. Repositories that share one map share their bodies. */
export type DocumentCache = Map<string, CachedDocument>;

/** Limits, policy and headers for one request. */
export interface FetchOptions {
	meter: BudgetMeter;
	/** Decides which hosts a request may use. */
	allowRemote: (url: URL) => boolean;
	signal?: AbortSignal;
	accept?: string;
	/** Largest body accepted. Throws `BudgetExhausted` past it. */
	maxBytes: number;
	/** Read by {@link guardedFetch} only. */
	cache?: DocumentCache;
}

/** A body and how it was obtained: `hit` when the server confirmed the stored copy, `miss` when it sent a new one. */
export interface FetchedDocument {
	bytes: Uint8Array;
	cache: 'hit' | 'miss';
}

/**
 * Sends a GET and follows up to {@link MAX_REDIRECTS} redirects. Each hop must be https on a host
 * `allowRemote` accepts, and each hop costs one request on the meter. Returns the final response
 * whatever its status. Throws `PolicyDenied` for a refused host and `NetworkFailure` when the
 * redirects run out.
 */
export async function guardedRequest(
	host: Pick<Host, 'fetch'>,
	target: string,
	options: FetchOptions,
	headers: Record<string, string> = {}
): Promise<Response> {
	let current = parseTarget(target);
	for (let hop = 0; ; hop++) {
		if (current.protocol !== 'https:' || !options.allowRemote(current)) {
			throw new BuildsmithError('PolicyDenied', `${current.host} is not an allowed host`, {
				stage: 'fetch',
				remedy: 'use an https URL on a host the repository policy accepts',
				detail: { host: current.host }
			});
		}
		options.meter.spend('requests');
		const response = await host.fetch(current.href, {
			redirect: 'manual',
			headers,
			...(options.signal ? { signal: options.signal } : {})
		});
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
 * Fetches a document through the blob store. A stored copy with a validator is sent as a
 * conditional request, and a 304 answers from the store. Returns null for a 404 or 410. Throws
 * `NetworkFailure` for any other failure and `BudgetExhausted` past `maxBytes`.
 */
export async function guardedFetch(
	host: Pick<Host, 'fetch' | 'blobs'>,
	target: string,
	options: FetchOptions
): Promise<FetchedDocument | null> {
	const cache = options.cache ?? new Map<string, CachedDocument>();
	const cached = cache.get(target);
	const response = await guardedRequest(host, target, options, requestHeaders(options, cached));
	if (response.status === 304 && cached) {
		await response.body?.cancel();
		const bytes = await readBytes(host.blobs, cached.digest);
		if (bytes) return { bytes, cache: 'hit' };
		cache.delete(target);
		return guardedFetch(host, target, options);
	}
	if (isAbsent(response)) {
		await response.body?.cancel();
		return null;
	}
	const bytes = await readBody(metered(bodyOf(response, target), options), options.meter);
	const etag = response.headers.get('etag') ?? undefined;
	const lastModified = response.headers.get('last-modified') ?? undefined;
	if (etag !== undefined || lastModified !== undefined) {
		cache.set(target, {
			digest: await putBytes(host.blobs, bytes),
			size: bytes.byteLength,
			...(etag ? { etag } : {}),
			...(lastModified ? { lastModified } : {})
		});
	}
	return { bytes, cache: 'miss' };
}

/**
 * Opens a large document for a streamed read. With a validator, the body is written to the blob
 * store once and every later call reads the stored copy in ranges, after a conditional request
 * that the server answers with a 304. Without a validator the body streams straight from the
 * network and nothing is stored. Returns null for a 404 or 410.
 */
export async function guardedIndex(
	host: Pick<Host, 'fetch' | 'blobs'>,
	target: string,
	options: FetchOptions
): Promise<ReadableStream<Uint8Array> | null> {
	const cache = options.cache ?? new Map<string, CachedDocument>();
	const cached = cache.get(target);
	const response = await guardedRequest(host, target, options, requestHeaders(options, cached));
	if (response.status === 304 && cached) {
		await response.body?.cancel();
		if (await host.blobs.has(cached.digest)) return storedStream(host.blobs, cached);
		cache.delete(target);
		return guardedIndex(host, target, options);
	}
	if (isAbsent(response)) {
		await response.body?.cancel();
		return null;
	}
	const body = metered(bodyOf(response, target), options);
	const etag = response.headers.get('etag') ?? undefined;
	const lastModified = response.headers.get('last-modified') ?? undefined;
	if (etag === undefined && lastModified === undefined) return body;
	let size = 0;
	const counted = body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				controller.enqueue(chunk);
			}
		})
	);
	const entry: CachedDocument = {
		digest: await host.blobs.putVerified(undefined, counted, { algorithm: 'sha256' }),
		size,
		...(etag ? { etag } : {}),
		...(lastModified ? { lastModified } : {})
	};
	cache.set(target, entry);
	return storedStream(host.blobs, entry);
}

/**
 * Opens a document whose URL names its own SHA-256. The bytes are checked against that digest as
 * they are stored, so a mismatch throws `IntegrityMismatch` and stores nothing. A later call for
 * the same URL and digest reads the stored copy with no request. Returns null for a 404 or 410.
 */
export async function guardedContent(
	host: Pick<Host, 'fetch' | 'blobs'>,
	target: string,
	sha256: string,
	options: FetchOptions
): Promise<ReadableStream<Uint8Array> | null> {
	const cache = options.cache ?? new Map<string, CachedDocument>();
	const digest: Digest = `sha256:${sha256}`;
	const known = cache.get(target);
	if (known?.digest === digest && (await host.blobs.has(digest))) {
		return storedStream(host.blobs, known);
	}
	const response = await guardedRequest(host, target, options, requestHeaders(options));
	if (isAbsent(response)) {
		await response.body?.cancel();
		return null;
	}
	let size = 0;
	const counted = metered(bodyOf(response, target), options).pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				controller.enqueue(chunk);
			}
		})
	);
	const entry: CachedDocument = {
		digest: await host.blobs.putVerified(digest, counted, { algorithm: 'sha256' }),
		size
	};
	cache.set(target, entry);
	return storedStream(host.blobs, entry);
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
			const stream = await blobs.get(entry.digest, { offset, length });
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
	return metered(bodyOf(response, target), options);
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
	const headers: Record<string, string> = {};
	if (options.accept) headers.accept = options.accept;
	if (cached?.etag) headers['if-none-match'] = cached.etag;
	if (cached?.lastModified) headers['if-modified-since'] = cached.lastModified;
	return headers;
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
	options: FetchOptions
): ReadableStream<Uint8Array> {
	let seen = 0;
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				seen += chunk.byteLength;
				if (seen > options.maxBytes) {
					throw new BuildsmithError(
						'BudgetExhausted',
						`response passes ${options.maxBytes} bytes`,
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
