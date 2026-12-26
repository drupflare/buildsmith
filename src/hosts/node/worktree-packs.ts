import { zlibSync } from 'fflate';
import { BudgetMeter, defaultBudget } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import { fromHex, gitObjectId, hashBytes, toHex } from '../../core/hash';
import { Inflater } from '../../git/inflate';
import { readPack, type PackObjectType } from '../../git/pack';
import { createMemoryBlobStore } from '../../storage/cas';
import type { WorktreeFiles } from './worktree-files';

/** An object read out of a pack, with its delta chain resolved. */
export interface PackedObject {
	type: PackObjectType;
	data: Uint8Array;
}

/** Finds objects in the packs of a working copy. The packs are listed on the first read. */
export interface PackReader {
	read(oid: string): Promise<PackedObject | null>;
}

interface Pack {
	idx: string;
	pack: string;
	count: number;
	fanout: number[];
}

interface Entry {
	kind: number;
	size: number;
	/** Bytes of the entry header, including a delta's base reference. */
	length: number;
	distance: number;
	refOid?: string;
}

const PACK_DIR = '.git/objects/pack/';
const TYPES: readonly (PackObjectType | undefined)[] = [undefined, 'commit', 'tree', 'blob', 'tag'];
const OFS_DELTA = 6;
const REF_DELTA = 7;
const IDX_MAGIC = 0xff744f63;
/** The index header and its fanout table. The object IDs start right after. */
const IDX_HEAD = 8 + 1024;
const PACK_HEAD = 12;
const HEAD_READ = 4096;
const CHUNK = 64 * 1024;
const CACHE_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 50;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Reads objects out of the packs of a working copy. Index version 2 and pack versions 2 and 3 are
 * read. Each object is read by its offset, a few kilobytes at a time, so a pack is never loaded
 * whole. A delta resolves through a one-entry pack that `readPack` checks, so its rules apply.
 */
export function openPacks(files: WorktreeFiles): PackReader {
	let listing: Promise<Pack[]> | undefined;
	const cache = new Map<string, PackedObject>();
	let cached = 0;

	const remember = (key: string, object: PackedObject): void => {
		if (object.data.byteLength > CACHE_BYTES) return;
		cache.set(key, object);
		cached += object.data.byteLength;
		for (const [old, value] of cache) {
			if (cached <= CACHE_BYTES) break;
			cache.delete(old);
			cached -= value.data.byteLength;
		}
	};

	const find = async (
		oid: string,
		meter: BudgetMeter,
		depth: number
	): Promise<PackedObject | null> => {
		for (const pack of await (listing ??= listPacks(files))) {
			const offset = await locate(files, pack, oid);
			if (offset !== null) return entryAt(pack, offset, meter, depth);
		}
		return null;
	};

	const entryAt = async (
		pack: Pack,
		offset: number,
		meter: BudgetMeter,
		depth: number
	): Promise<PackedObject> => {
		const key = `${pack.pack}@${offset}`;
		const hit = cache.get(key);
		if (hit) return hit;
		if (depth > MAX_DEPTH)
			throw new BuildsmithError('BudgetExhausted', `delta chain deeper than ${MAX_DEPTH}`, {
				stage: 'extract',
				remedy: 'repack the working copy with a shorter chain'
			});
		const head = await readRange(files, pack.pack, offset, HEAD_READ);
		if (head === null) throw missing(pack.pack);
		const entry = parseEntry(head, pack.pack);
		meter.spend('expanded', entry.size);
		meter.reserve(entry.size);
		const body = await inflate(
			files,
			pack.pack,
			offset + entry.length,
			head.subarray(entry.length),
			entry.size
		);

		const type = TYPES[entry.kind];
		let object: PackedObject;
		if (type) {
			object = { type, data: body };
		} else if (entry.kind === OFS_DELTA || entry.kind === REF_DELTA) {
			let base: PackedObject | null;
			if (entry.kind === OFS_DELTA) {
				if (entry.distance === 0 || offset - entry.distance < PACK_HEAD)
					throw damaged(pack.pack);
				base = await entryAt(pack, offset - entry.distance, meter, depth + 1);
			} else {
				base = await find(entry.refOid!, meter, depth + 1);
				if (base === null)
					throw new BuildsmithError(
						'Unsatisfiable',
						`delta base ${entry.refOid} is not in a pack`,
						{
							stage: 'extract',
							remedy: 'repack the working copy so each delta base is in a pack'
						}
					);
			}
			object = await applyDelta(base, body, meter);
		} else {
			throw damaged(pack.pack);
		}
		remember(key, object);
		return object;
	};

	return {
		async read(oid) {
			const meter = new BudgetMeter(defaultBudget());
			const object = await find(oid, meter, 0);
			if (object && gitObjectId(object.type, object.data) !== oid)
				throw new BuildsmithError(
					'IntegrityMismatch',
					`object ${oid} does not match its content`,
					{
						stage: 'extract'
					}
				);
			return object;
		}
	};
}

async function listPacks(files: WorktreeFiles): Promise<Pack[]> {
	const paths = new Set((await files.list()).map(({ path }) => path));
	const packs: Pack[] = [];
	for (const path of paths) {
		if (!path.startsWith(PACK_DIR) || !path.endsWith('.idx')) continue;
		if (path.slice(PACK_DIR.length).includes('/')) continue;
		const pack = `${path.slice(0, -'.idx'.length)}.pack`;
		if (paths.has(pack)) packs.push(await openPack(files, path, pack));
	}
	return packs;
}

/** Checks an index against its pack: the object count, and that both name the same pack checksum. */
async function openPack(files: WorktreeFiles, idx: string, pack: string): Promise<Pack> {
	const head = viewOf(await need(files, idx, 0, IDX_HEAD));
	if (head.getUint32(0) !== IDX_MAGIC || head.getUint32(4) !== 2)
		throw new BuildsmithError('UnsupportedFeature', `${idx} is not a version 2 pack index`, {
			stage: 'extract',
			remedy: 'repack the working copy with a git that writes version 2 indexes'
		});
	const fanout = Array.from({ length: 256 }, (_, i) => head.getUint32(8 + 4 * i));
	const count = fanout[255]!;
	const idxEnd = await sizeOf(files, idx);
	if (idxEnd < IDX_HEAD + 28 * count + 40) throw damaged(idx);

	const packHead = await need(files, pack, 0, PACK_HEAD);
	if (decoder.decode(packHead.subarray(0, 4)) !== 'PACK') throw damaged(pack);
	const version = viewOf(packHead).getUint32(4);
	if (version !== 2 && version !== 3)
		throw new BuildsmithError('UnsupportedFeature', `pack ${pack} is version ${version}`, {
			stage: 'extract'
		});
	if (viewOf(packHead).getUint32(8) !== count) throw damaged(pack);

	// the index ends with the pack checksum, the pack ends with the same bytes
	const packSum = await need(files, pack, (await sizeOf(files, pack)) - 20, 20);
	const idxSum = await need(files, idx, idxEnd - 40, 20);
	if (compare(packSum, idxSum) !== 0) throw damaged(pack);
	return { idx, pack, count, fanout };
}

/** The object at an index position: its offset in the pack, read from the 32-bit or 64-bit table. */
async function offsetOf(files: WorktreeFiles, pack: Pack, index: number): Promise<number> {
	const word = viewOf(
		await need(files, pack.idx, IDX_HEAD + 24 * pack.count + 4 * index, 4)
	).getUint32(0);
	if (word < 0x80000000) return word;
	const large = viewOf(
		await need(files, pack.idx, IDX_HEAD + 28 * pack.count + 8 * (word - 0x80000000), 8)
	);
	return large.getUint32(0) * 2 ** 32 + large.getUint32(4);
}

// ponytail: one read per probe; cache the sha table if large packs make checkouts slow
/** Binary search of the sorted object IDs, between the fanout bounds for the first byte. */
async function locate(files: WorktreeFiles, pack: Pack, oid: string): Promise<number | null> {
	const id = fromHex(oid);
	const first = id[0]!;
	let lo = first === 0 ? 0 : pack.fanout[first - 1]!;
	let hi = pack.fanout[first]!;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const order = compare(await need(files, pack.idx, IDX_HEAD + 20 * mid, 20), id);
		if (order === 0) return offsetOf(files, pack, mid);
		if (order < 0) lo = mid + 1;
		else hi = mid;
	}
	return null;
}

function parseEntry(bytes: Uint8Array, path: string): Entry {
	let at = 0;
	const next = (): number => {
		if (at >= bytes.length) throw damaged(path);
		return bytes[at++]!;
	};
	let byte = next();
	const kind = (byte >> 4) & 7;
	let size = byte & 15;
	let scale = 16;
	while (byte & 0x80) {
		byte = next();
		size += (byte & 0x7f) * scale;
		scale *= 128;
	}
	let distance = 0;
	let refOid: string | undefined;
	if (kind === OFS_DELTA) {
		byte = next();
		distance = byte & 0x7f;
		while (byte & 0x80) {
			byte = next();
			distance = (distance + 1) * 128 + (byte & 0x7f);
		}
	} else if (kind === REF_DELTA) {
		if (at + 20 > bytes.length) throw damaged(path);
		refOid = toHex(bytes.subarray(at, at + 20));
		at += 20;
	}
	return { kind, size, length: at, distance, refOid };
}

/** Inflates an entry's stream. `buffered` holds the bytes from `at`; more are read in chunks. */
async function inflate(
	files: WorktreeFiles,
	path: string,
	at: number,
	buffered: Uint8Array,
	size: number
): Promise<Uint8Array> {
	const inflater = new Inflater(size);
	let input = buffered;
	let end = at + buffered.length;
	for (;;) {
		const step = inflater.write(input);
		if (step.done) return inflater.output;
		input = input.subarray(step.used);
		const more = await readRange(files, path, end, CHUNK);
		if (more === null || more.length === 0) throw damaged(path);
		end += more.length;
		input = concat([input, more]);
	}
}

/**
 * Applies a delta to its base. The delta becomes a one-entry pack whose base is named by ID, and
 * `readPack` resolves it, so the base size, copy bounds and result hash are checked there.
 */
async function applyDelta(
	base: PackedObject,
	delta: Uint8Array,
	meter: BudgetMeter
): Promise<PackedObject> {
	const baseOid = gitObjectId(base.type, base.data);
	const head = new Uint8Array(PACK_HEAD);
	const view = new DataView(head.buffer);
	head.set(encoder.encode('PACK'));
	view.setUint32(4, 2);
	view.setUint32(8, 1);
	const body = concat([
		head,
		entryHeader(REF_DELTA, delta.length),
		fromHex(baseOid),
		zlibSync(delta, { level: 0 })
	]);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(concat([body, hashBytes('sha1', body)]));
			controller.close();
		}
	});
	for await (const object of readPack(stream, {
		meter,
		spill: createMemoryBlobStore(),
		maxObjectBytes: meter.budget.maxMemoryBytes,
		resolveExternalBase: async (oid) => (oid === baseOid ? base : null)
	})) {
		return { type: object.type, data: object.data! };
	}
	throw damaged('delta');
}

/** A pack entry header: type and the low four bits of the size, then seven size bits per byte. */
function entryHeader(kind: number, size: number): Uint8Array {
	const out: number[] = [];
	let byte = (kind << 4) | (size % 16);
	let rest = Math.floor(size / 16);
	while (rest > 0) {
		out.push(byte | 0x80);
		byte = rest % 128;
		rest = Math.floor(rest / 128);
	}
	out.push(byte);
	return Uint8Array.from(out);
}

function readRange(
	files: WorktreeFiles,
	path: string,
	offset: number,
	length: number
): Promise<Uint8Array | null> {
	if (files.readAt) return files.readAt(path, offset, length);
	return files.read(path).then((bytes) => bytes?.subarray(offset, offset + length) ?? null);
}

/** Exactly `length` bytes at `offset`. A short read means the file was cut. */
async function need(
	files: WorktreeFiles,
	path: string,
	offset: number,
	length: number
): Promise<Uint8Array> {
	const bytes = await readRange(files, path, offset, length);
	if (bytes === null) throw missing(path);
	if (bytes.length < length) throw damaged(path);
	return bytes;
}

async function sizeOf(files: WorktreeFiles, path: string): Promise<number> {
	const size = files.size
		? await files.size(path)
		: ((await files.read(path))?.byteLength ?? null);
	if (size === null) throw missing(path);
	return size;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
}

function compare(a: Uint8Array, b: Uint8Array): number {
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return 0;
}

function viewOf(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function missing(path: string): BuildsmithError {
	return new BuildsmithError('Unsatisfiable', `${path} is not in the working copy`, {
		stage: 'extract',
		remedy: 'fetch the working copy again'
	});
}

function damaged(path: string): BuildsmithError {
	return new BuildsmithError('IntegrityMismatch', `${path} is cut short or does not match`, {
		stage: 'extract',
		remedy: 'fetch the working copy again'
	});
}
