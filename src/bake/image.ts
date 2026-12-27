import { canonicalJson } from '../core/canonical';
import { createHasher, sha256Hex, toHex } from '../core/hash';
import type { BakedFile } from './types';

/** Bytes in one wasm memory page; every image is cut in these. */
export const PAGE_BYTES = 65_536;

/** Pages per chunk file. */
export const CHUNK_PAGES = 32;

const MAX_PAGES = 65_536;
const MAX_CONTEXT_BYTES = 4_096;

/** A stream the heap holds open above the three stdio descriptors. */
export type StreamRecord = {
	fd: number;
	path: string;
	flags: number;
	position: number;
	seekable?: boolean;
	nodeId?: number | null;
	isDir?: boolean;
};

/** A JS-side handle the heap names by its integer id. */
export type HandleRecord = { id: number; name: string };

/** The facts a site must equal for an image to be its boot. */
export type BootImageContext = {
	/** the pack generation, the enabled-module fingerprint and the interpreter identity */
	generation: string;
	/** the packed driver the image was built against */
	driver: string;
	/** a digest of the config rows, or `reset` when the restore refreshes them */
	config: string;
	/** a digest of the other settings the heap was built from */
	settings: string;
};

/** A config row as the bake reads it; `data` is text or the blob's bytes. */
export type ConfigRow = { collection: string; name: string; data: string | Uint8Array };

/** Pages of memory, ascending, with their bytes in that order. */
export type PageDelta = { byteLength: number; pages: number[]; data: Uint8Array };

/** What a bake takes from one booted interpreter, and the point a restore writes into. */
export interface BootCapture {
	/** the heap at the restore point: a plain boot, before any render */
	baseline: Uint8Array;
	/** the heap after the renders; the image is every page that differs from the baseline */
	heap: Uint8Array;
	/** set when `heap` was rewritten to run in exactly this many pages */
	extentPages?: number;
	context: string;
	streams: StreamRecord[];
	handles: HandleRecord[];
}

/** One chunk file: the pages it holds in file order and a hash of each. */
export type BootImageChunk = { file: string; pages: number[]; hashes: number[] };

/** `index.json`: what the image needs and the JS-side state its heap names. */
export type BootImageIndex = {
	version: 1 | 2;
	pageBytes: number;
	byteLength: number;
	extent?: { pages: number };
	context: string;
	chunks: BootImageChunk[];
	streams: StreamRecord[];
	handles: HandleRecord[];
};

/** The context key. The part order is fixed because the restore compares the whole string. */
export function bootImageContext(parts: BootImageContext): string {
	return [
		`generation=${parts.generation}`,
		`driver=${parts.driver}`,
		`config=${parts.config}`,
		`settings=${parts.settings}`
	].join('|');
}

/**
 * sha-256 over the config rows, cut to 32 hex characters. Rows come in collection, then name,
 * order.
 */
export function configDigest(rows: Iterable<ConfigRow>): string {
	const hash = createHasher('sha256');
	const encoder = new TextEncoder();
	for (const row of rows) {
		hash.update(encoder.encode(`${row.collection}\0${row.name}\0`));
		hash.update(typeof row.data === 'string' ? encoder.encode(row.data) : row.data);
		hash.update(encoder.encode('\0'));
	}
	return toHex(hash.digest()).slice(0, 32);
}

/** sha-256 of a value's canonical JSON, cut to 32 hex characters. */
export function settingsDigest(value: unknown): string {
	return sha256Hex(canonicalJson(value)).slice(0, 32);
}

/** A 32-bit hash over the little-endian words of one page; bake and restore share it. */
export function pageHash(page: Uint8Array): number {
	// a view cut from a larger buffer can start off a word boundary
	const aligned = page.byteOffset % 4 === 0 ? page : page.slice();
	const words = new Int32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 2);
	let hash = 0;
	for (let i = 0; i < words.length; i++) hash = (Math.imul(hash, 31) + words[i]!) | 0;
	return hash;
}

/**
 * The pages of `heap` that differ from `baseline`. A page past the baseline's end counts as
 * changed when it holds a non-zero byte.
 */
export function changedPages(heap: Uint8Array, baseline: Uint8Array): number[] {
	if (heap.length % PAGE_BYTES !== 0) throw new RangeError('heap is not a whole number of pages');
	const pages: number[] = [];
	for (let at = 0; at < heap.length; at += PAGE_BYTES) {
		const now = heap.subarray(at, at + PAGE_BYTES);
		const changed =
			at + PAGE_BYTES <= baseline.length
				? !equalBytes(now, baseline.subarray(at, at + PAGE_BYTES))
				: now.some((b) => b !== 0);
		if (changed) pages.push(at / PAGE_BYTES);
	}
	return pages;
}

/**
 * Splits a page delta into chunk files and the index that names them. The files are views into
 * `delta.data`.
 */
export function chunkBootImage(
	delta: PageDelta,
	meta: Pick<BootCapture, 'context' | 'streams' | 'handles' | 'extentPages'>,
	chunkPages = CHUNK_PAGES
): { index: BootImageIndex; files: Record<string, Uint8Array> } {
	if (!Number.isInteger(chunkPages) || chunkPages < 1)
		throw new RangeError('chunkPages must be a positive integer');
	const contextBytes = new TextEncoder().encode(meta.context).byteLength;
	if (contextBytes === 0 || contextBytes > MAX_CONTEXT_BYTES)
		throw new RangeError(
			`context is ${contextBytes} bytes, it must be 1 to ${MAX_CONTEXT_BYTES}`
		);
	const pages = delta.byteLength / PAGE_BYTES;
	if (!Number.isInteger(pages) || pages < 1 || pages > MAX_PAGES)
		throw new RangeError('byteLength is not 1 to 65536 whole pages');
	if (delta.pages.length === 0) throw new RangeError('the image changes no page');
	if (delta.data.length !== delta.pages.length * PAGE_BYTES)
		throw new RangeError('data is not pages.length pages');
	if (meta.extentPages !== undefined && meta.extentPages !== pages)
		throw new RangeError('extentPages is not byteLength in pages');

	const index: BootImageIndex = {
		version: meta.extentPages === undefined ? 1 : 2,
		pageBytes: PAGE_BYTES,
		byteLength: delta.byteLength,
		...(meta.extentPages === undefined ? {} : { extent: { pages: meta.extentPages } }),
		context: meta.context,
		chunks: [],
		streams: meta.streams,
		handles: meta.handles
	};
	const files: Record<string, Uint8Array> = {};
	for (let at = 0; at < delta.pages.length; at += chunkPages) {
		const chunk = delta.pages.slice(at, at + chunkPages);
		const bytes = delta.data.subarray(at * PAGE_BYTES, (at + chunk.length) * PAGE_BYTES);
		const file = `c${String(index.chunks.length).padStart(3, '0')}.bin`;
		files[file] = bytes;
		index.chunks.push({
			file,
			pages: chunk,
			hashes: chunk.map((_, i) =>
				pageHash(bytes.subarray(i * PAGE_BYTES, (i + 1) * PAGE_BYTES))
			)
		});
	}
	return { index, files };
}

/**
 * The files of one boot image, with paths relative to the image's directory: `index.json` and
 * the chunk files it names.
 */
export function buildBootImage(capture: BootCapture, chunkPages = CHUNK_PAGES): BakedFile[] {
	const pages = changedPages(capture.heap, capture.baseline);
	const data = new Uint8Array(pages.length * PAGE_BYTES);
	pages.forEach((page, i) =>
		data.set(capture.heap.subarray(page * PAGE_BYTES, (page + 1) * PAGE_BYTES), i * PAGE_BYTES)
	);
	const { index, files } = chunkBootImage(
		{ byteLength: capture.heap.length, pages, data },
		capture,
		chunkPages
	);
	return [
		{ path: 'index.json', bytes: new TextEncoder().encode(JSON.stringify(index)) },
		...Object.entries(files).map(([path, bytes]) => ({ path, bytes }))
	];
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}
