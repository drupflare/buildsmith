import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import { createHasher, gitObjectId, toHex, type Hasher } from '../core/hash';
import { Inflater } from './inflate';

const MiB = 1024 * 1024;
const PACK_HEADER = 12;
const OBJECT_HEADER_MAX = 32;
const TRAILER = 20;
const OFS_DELTA = 6;
const REF_DELTA = 7;
const KIND_TYPE: readonly (PackObjectType | undefined)[] = [
	undefined,
	'commit',
	'tree',
	'blob',
	'tag'
];

/** The object kinds a pack holds once deltas are resolved. */
export type PackObjectType = 'commit' | 'tree' | 'blob' | 'tag';

/** Identity of one object in a pack. */
export interface PackObjectInfo {
	oid: string;
	type: PackObjectType;
	size: number;
	/** Byte offset of the object's header in the pack. */
	offset: number;
}

/** A resolved object. `data` is undefined when `want` declined it. */
export interface PackObject extends PackObjectInfo {
	data: Uint8Array | undefined;
}

/** Options for {@link readPack}. */
export interface PackReadOptions {
	meter: BudgetMeter;
	/**
	 * Decides which objects carry their data. Every object is still inflated and hashed, because a
	 * later delta may name it as a base; a declined object is yielded with `data` undefined.
	 */
	want?: (info: PackObjectInfo) => boolean;
	/** Bytes of resolved objects kept as delta bases. Default 8 MiB; an object larger than this is never kept. */
	baseCacheBytes?: number;
	/**
	 * Supplies a base the pack does not hold. Called for a `REF_DELTA` whose base has not been seen
	 * yet, so a base that appears later in the pack may still be fetched here first. Returns null
	 * when the base is unknown.
	 */
	resolveExternalBase?: (
		oid: string
	) => Promise<{ type: PackObjectType; data: Uint8Array } | null>;
	/** Largest object a pack may declare. Default 64 MiB. */
	maxObjectBytes?: number;
	/** Longest delta chain. Default 50. */
	maxDeltaDepth?: number;
	signal?: AbortSignal;
}

/** A resolved object that can serve as a delta base. */
interface Resolved {
	oid: string;
	type: PackObjectType;
	data: Uint8Array;
	depth: number;
	/** Undefined for a base supplied by `resolveExternalBase`, which is never yielded. */
	offset?: number;
}

/** A delta waiting for its base. */
interface Deferred {
	offset: number;
	payload: Uint8Array;
}

interface Evicted {
	offsets: Set<number>;
	oids: Set<string>;
}

interface ObjectHeader {
	kind: number;
	size: number;
	length: number;
	distance: number;
	refOid?: string;
}

const EMPTY = new Uint8Array(0);

function corrupt(message: string): BuildsmithError {
	// a cut stream is a dropped connection, so a retry can succeed
	if (message.startsWith('pack ends')) {
		return new BuildsmithError('NetworkFailure', `pack: ${message}`, { stage: 'fetch' });
	}
	return new BuildsmithError('IntegrityMismatch', `pack: ${message}`, { stage: 'fetch' });
}

function evictedBase(offset: string): BuildsmithError {
	return new BuildsmithError('BudgetExhausted', `pack: delta base ${offset} was evicted`, {
		stage: 'fetch',
		remedy: 'raise baseCacheBytes'
	});
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

function parseObjectHeader(view: Uint8Array): ObjectHeader {
	let at = 0;
	const next = (): number => {
		if (at >= view.length) throw corrupt('pack ends inside an object header');
		return view[at++]!;
	};
	let byte = next();
	const kind = (byte >> 4) & 7;
	let size = byte & 15;
	let scale = 16;
	while ((byte & 0x80) !== 0) {
		byte = next();
		size += (byte & 0x7f) * scale;
		scale *= 128;
	}

	let distance = 0;
	let refOid: string | undefined;
	if (kind === OFS_DELTA) {
		byte = next();
		distance = byte & 0x7f;
		while ((byte & 0x80) !== 0) {
			byte = next();
			distance = (distance + 1) * 128 + (byte & 0x7f);
		}
	} else if (kind === REF_DELTA) {
		if (at + 20 > view.length) throw corrupt('pack ends inside an object header');
		refOid = toHex(view.subarray(at, at + 20));
		at += 20;
	}
	return { kind, size, length: at, distance, refOid };
}

/** Reads a delta's varint: little-endian, 7 bits per byte. */
function readVarint(delta: Uint8Array, at: number): { value: number; next: number } {
	let value = 0;
	let scale = 1;
	let next = at;
	for (;;) {
		if (next >= delta.length) throw corrupt('delta header is truncated');
		const byte = delta[next++]!;
		value += (byte & 0x7f) * scale;
		scale *= 128;
		if ((byte & 0x80) === 0) return { value, next };
	}
}

function deltaTargetSize(delta: Uint8Array): number {
	const source = readVarint(delta, 0);
	return readVarint(delta, source.next).value;
}

function byteAt(src: Uint8Array, at: number): number {
	if (at >= src.length) throw corrupt('delta is truncated');
	return src[at]!;
}

/** Applies one delta to its base, bounds-checking every copy and insert. */
function applyDelta(base: Uint8Array, delta: Uint8Array): Uint8Array {
	const source = readVarint(delta, 0);
	if (source.value !== base.length) throw corrupt('delta base size does not match');
	const target = readVarint(delta, source.next);
	const out = new Uint8Array(target.value);

	let at = target.next;
	let written = 0;
	while (at < delta.length) {
		const op = delta[at++]!;
		if ((op & 0x80) !== 0) {
			let offset = 0;
			let size = 0;
			for (let bit = 0; bit < 4; bit++) {
				if ((op & (1 << bit)) !== 0) offset += byteAt(delta, at++) * 2 ** (8 * bit);
			}
			for (let bit = 0; bit < 3; bit++) {
				if ((op & (0x10 << bit)) !== 0) size += byteAt(delta, at++) * 2 ** (8 * bit);
			}
			if (size === 0) size = 0x10000;
			if (offset + size > base.length) throw corrupt('delta copy reads past the base');
			if (written + size > out.length) throw corrupt('delta writes past the target size');
			out.set(base.subarray(offset, offset + size), written);
			written += size;
		} else if (op !== 0) {
			if (at + op > delta.length) throw corrupt('delta insert runs past the delta');
			if (written + op > out.length) throw corrupt('delta writes past the target size');
			out.set(delta.subarray(at, at + op), written);
			written += op;
			at += op;
		} else {
			throw corrupt('reserved delta opcode');
		}
	}
	if (written !== out.length) throw corrupt('delta produced the wrong length');
	return out;
}

/**
 * Resolved objects kept as delta bases, least recently used first. An entry evicted here is
 * recorded so a later delta that needs it fails with `BudgetExhausted` rather than a false
 * `IntegrityMismatch`.
 */
class BaseCache {
	readonly #order = new Set<Resolved>();
	readonly #byOffset = new Map<number, Resolved>();
	readonly #byOid = new Map<string, Resolved>();
	readonly #limit: number;
	readonly #meter: BudgetMeter;
	readonly #evicted: Evicted;
	#bytes = 0;

	constructor(limit: number, meter: BudgetMeter, evicted: Evicted) {
		this.#limit = limit;
		this.#meter = meter;
		this.#evicted = evicted;
	}

	byOffset(offset: number): Resolved | undefined {
		return this.#touch(this.#byOffset.get(offset));
	}

	byOid(oid: string): Resolved | undefined {
		return this.#touch(this.#byOid.get(oid));
	}

	/** Keeps the entry and takes over its meter reservation; returns false when it is too large to keep. */
	put(entry: Resolved): boolean {
		const size = entry.data.length;
		if (size > this.#limit) return false;
		for (const old of this.#order) {
			if (this.#bytes + size <= this.#limit) break;
			this.#drop(old);
		}
		this.#order.add(entry);
		this.#bytes += size;
		if (entry.offset !== undefined) this.#byOffset.set(entry.offset, entry);
		this.#byOid.set(entry.oid, entry);
		return true;
	}

	#touch(entry: Resolved | undefined): Resolved | undefined {
		if (entry !== undefined) {
			this.#order.delete(entry);
			this.#order.add(entry);
		}
		return entry;
	}

	#drop(entry: Resolved): void {
		this.#order.delete(entry);
		this.#bytes -= entry.data.length;
		this.#meter.release(entry.data.length);
		if (entry.offset !== undefined) {
			this.#byOffset.delete(entry.offset);
			this.#evicted.offsets.add(entry.offset);
		}
		if (this.#byOid.get(entry.oid) === entry) this.#byOid.delete(entry.oid);
		this.#evicted.oids.add(entry.oid);
	}
}

/**
 * Reads the pack bytes in order. Every byte is hashed once as it arrives, except the final 20,
 * which are kept back as the trailer. Each chunk is charged to the meter while it is held.
 */
class PackSource {
	readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
	readonly #meter: BudgetMeter;
	readonly #signal: AbortSignal | undefined;
	readonly #hash: Hasher = createHasher('sha1');
	#buf: Uint8Array = EMPTY;
	#pos = 0;
	#base = 0;
	#reserved = 0;
	#eof = false;
	#tail: Uint8Array = EMPTY;

	constructor(
		stream: ReadableStream<Uint8Array>,
		meter: BudgetMeter,
		signal: AbortSignal | undefined
	) {
		this.#reader = stream.getReader();
		this.#meter = meter;
		this.#signal = signal;
	}

	/** Absolute byte offset of the next unread byte. */
	get offset(): number {
		return this.#base + this.#pos;
	}

	advance(n: number): void {
		this.#pos += n;
	}

	/** The next unread bytes, up to `n`; shorter only at the end of the stream. */
	async peek(n: number): Promise<Uint8Array> {
		while (this.#buf.length - this.#pos < n) {
			if (!(await this.#fill())) break;
		}
		return this.#buf.subarray(this.#pos, this.#pos + n);
	}

	/** Inflates one zlib stream starting at the next unread byte, and consumes it. */
	async inflate(size: number): Promise<Uint8Array> {
		const inflater = new Inflater(size);
		for (;;) {
			const step = inflater.write(this.#buf.subarray(this.#pos));
			this.#pos += step.used;
			if (step.done) return inflater.output;
			if (!(await this.#fill())) throw corrupt('pack ends inside an object');
		}
	}

	/** Checks that exactly the trailer remains and that it is the SHA-1 of everything before it. */
	async checkTrailer(): Promise<void> {
		const rest = await this.peek(TRAILER + 1);
		if (rest.length > TRAILER) throw corrupt('bytes follow the last object');
		if (rest.length < TRAILER) throw corrupt('pack ends before the trailer');
		const digest = this.#hash.digest();
		if (!digest.every((byte, i) => byte === rest[i])) {
			throw corrupt('pack trailer does not match its contents');
		}
	}

	close(): void {
		this.#meter.release(this.#reserved);
		this.#reserved = 0;
		this.#reader.cancel().catch(() => {});
	}

	async #fill(): Promise<boolean> {
		if (this.#eof) return false;
		this.#signal?.throwIfAborted();
		const { value, done } = await this.#reader.read();
		if (done) {
			this.#eof = true;
			return false;
		}
		this.#ingest(value);
		const rest = this.#buf.subarray(this.#pos);
		const next = rest.length === 0 ? value : concat(rest, value);
		this.#base += this.#pos;
		this.#meter.release(this.#reserved);
		this.#meter.reserve(next.length);
		this.#reserved = next.length;
		this.#buf = next;
		this.#pos = 0;
		return true;
	}

	#ingest(chunk: Uint8Array): void {
		if (chunk.length >= TRAILER) {
			this.#hash.update(this.#tail);
			this.#hash.update(chunk.subarray(0, chunk.length - TRAILER));
			this.#tail = chunk.slice(chunk.length - TRAILER);
			return;
		}
		const joined = concat(this.#tail, chunk);
		const keep = Math.min(TRAILER, joined.length);
		this.#hash.update(joined.subarray(0, joined.length - keep));
		this.#tail = joined.slice(joined.length - keep);
	}
}

/**
 * Streams the objects of a git packfile. Versions 2 and 3 are accepted; both `OFS_DELTA` and
 * `REF_DELTA` are resolved, and each object is hashed once, after it resolves.
 *
 * A delta whose base has not been seen yet waits for it. Objects come out base first, and a
 * `REF_DELTA` may name a base that appears later in the stream. A base that is not in the pack
 * comes from `resolveExternalBase`; when it cannot be found the read fails with `Unsatisfiable`.
 *
 * The trailer check runs after the last object, so objects already yielded are not yet verified
 * when a corrupt pack fails. A caller must treat the whole read as failed if the iterator throws.
 * Memory is reserved against `meter` for input chunks, inflated objects, held deltas and cached
 * bases; the cache keeps at most `baseCacheBytes`. A base larger than that cap is never kept, so
 * a delta that arrives after it fails with `BudgetExhausted`. A delta that arrived before its base
 * waits for it and does not depend on the cache.
 *
 * @throws BuildsmithError `IntegrityMismatch` for corrupt or truncated data, `BudgetExhausted`
 * for a limit, `Unsatisfiable` for a missing thin-pack base, `UnsupportedFeature` for an
 * unknown pack version.
 */
export async function* readPack(
	input: ReadableStream<Uint8Array>,
	options: PackReadOptions
): AsyncIterable<PackObject> {
	const { meter, want, resolveExternalBase, signal } = options;
	const maxObjectBytes = options.maxObjectBytes ?? 64 * MiB;
	const maxDeltaDepth = options.maxDeltaDepth ?? 50;
	const evicted: Evicted = { offsets: new Set(), oids: new Set() };
	const cache = new BaseCache(options.baseCacheBytes ?? 8 * MiB, meter, evicted);
	const waiting = new Map<string, Deferred[]>();
	const deferredOffsets = new Set<number>();
	const source = new PackSource(input, meter, signal);

	const defer = (key: string, item: Deferred): void => {
		const list = waiting.get(key);
		if (list) list.push(item);
		else waiting.set(key, [item]);
		deferredOffsets.add(item.offset);
	};

	const resolveDelta = (base: Resolved, dep: Deferred): Resolved => {
		if (base.depth >= maxDeltaDepth) {
			throw new BuildsmithError(
				'BudgetExhausted',
				`pack: delta chain deeper than ${maxDeltaDepth}`,
				{
					stage: 'fetch',
					remedy: 'raise maxDeltaDepth'
				}
			);
		}
		const target = deltaTargetSize(dep.payload);
		if (target > maxObjectBytes) {
			throw new BuildsmithError(
				'BudgetExhausted',
				`pack: object of ${target} bytes is too large`,
				{
					stage: 'fetch',
					remedy: 'raise maxObjectBytes'
				}
			);
		}
		meter.reserve(target);
		const data = applyDelta(base.data, dep.payload);
		meter.release(dep.payload.length);
		return {
			oid: gitObjectId(base.type, data),
			type: base.type,
			data,
			depth: base.depth + 1,
			offset: dep.offset
		};
	};

	const dependentsOf = (base: Resolved): Resolved[] => {
		const found: Deferred[] = [...(waiting.get(`r${base.oid}`) ?? [])];
		waiting.delete(`r${base.oid}`);
		if (base.offset !== undefined) {
			found.push(...(waiting.get(`o${base.offset}`) ?? []));
			waiting.delete(`o${base.offset}`);
		}
		return found.map((dep) => {
			deferredOffsets.delete(dep.offset);
			return resolveDelta(base, dep);
		});
	};

	/** Yields a resolved object, then the deltas that were waiting on it, base first. */
	function* settle(first: Resolved): Generator<PackObject> {
		const queue = [first];
		for (let base = queue.shift(); base !== undefined; base = queue.shift()) {
			const cached = cache.put(base);
			if (!cached) {
				if (base.offset !== undefined) evicted.offsets.add(base.offset);
				evicted.oids.add(base.oid);
			}
			if (base.offset !== undefined) {
				const info: PackObjectInfo = {
					oid: base.oid,
					type: base.type,
					size: base.data.length,
					offset: base.offset
				};
				yield { ...info, data: want === undefined || want(info) ? base.data : undefined };
			}
			for (const dependent of dependentsOf(base)) queue.push(dependent);
			if (!cached) meter.release(base.data.length);
		}
	}

	const externalBase = (
		oid: string,
		found: { type: PackObjectType; data: Uint8Array }
	): Resolved => {
		if (found.data.length > maxObjectBytes) {
			throw new BuildsmithError('BudgetExhausted', `pack: base ${oid} is too large`, {
				stage: 'fetch',
				remedy: 'raise maxObjectBytes'
			});
		}
		if (gitObjectId(found.type, found.data) !== oid) {
			throw corrupt(`external base ${oid} does not match its content`);
		}
		meter.reserve(found.data.length);
		return { oid, type: found.type, data: found.data, depth: 0 };
	};

	try {
		const head = await source.peek(PACK_HEADER);
		if (head.length < PACK_HEADER) throw corrupt('pack ends inside its header');
		if (toHex(head.subarray(0, 4)) !== '5041434b') throw corrupt('input is not a packfile');
		const view = new DataView(head.buffer, head.byteOffset, PACK_HEADER);
		const version = view.getUint32(4);
		if (version !== 2 && version !== 3) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`pack: version ${version} is not supported`,
				{
					stage: 'fetch'
				}
			);
		}
		const count = view.getUint32(8);
		source.advance(PACK_HEADER);

		for (let index = 0; index < count; index++) {
			signal?.throwIfAborted();
			meter.spend('files');
			const offset = source.offset;
			const header = parseObjectHeader(await source.peek(OBJECT_HEADER_MAX));
			source.advance(header.length);
			if (header.size > maxObjectBytes) {
				throw new BuildsmithError(
					'BudgetExhausted',
					`pack: object of ${header.size} bytes is too large`,
					{
						stage: 'fetch',
						remedy: 'raise maxObjectBytes'
					}
				);
			}
			meter.spend('expanded', header.size);
			meter.reserve(header.size);
			const payload = await source.inflate(header.size);

			const type = KIND_TYPE[header.kind];
			if (type !== undefined) {
				const oid = gitObjectId(type, payload);
				yield* settle({ oid, type, data: payload, depth: 0, offset });
				continue;
			}
			if (header.kind !== OFS_DELTA && header.kind !== REF_DELTA) {
				throw corrupt(`unknown object type ${header.kind}`);
			}

			const dep: Deferred = { offset, payload };
			if (header.kind === OFS_DELTA) {
				const baseOffset = offset - header.distance;
				if (header.distance === 0 || baseOffset < PACK_HEADER) {
					throw corrupt('delta base offset is outside the pack');
				}
				const base = cache.byOffset(baseOffset);
				if (base !== undefined) {
					yield* settle(resolveDelta(base, dep));
				} else if (deferredOffsets.has(baseOffset)) {
					defer(`o${baseOffset}`, dep);
				} else if (evicted.offsets.has(baseOffset)) {
					throw evictedBase(`at offset ${baseOffset}`);
				} else {
					throw corrupt('delta base is not an earlier object');
				}
				continue;
			}

			const oid = header.refOid!;
			const base = cache.byOid(oid);
			if (base !== undefined) {
				yield* settle(resolveDelta(base, dep));
				continue;
			}
			if (evicted.oids.has(oid)) throw evictedBase(oid);
			defer(`r${oid}`, dep);
			if (resolveExternalBase) {
				const found = await resolveExternalBase(oid);
				if (found) yield* settle(externalBase(oid, found));
			}
		}

		for (let progressed = true; progressed;) {
			progressed = false;
			for (const key of [...waiting.keys()]) {
				if (!waiting.has(key) || key[0] !== 'r' || !resolveExternalBase) continue;
				const oid = key.slice(1);
				const found = await resolveExternalBase(oid);
				if (found) {
					yield* settle(externalBase(oid, found));
					progressed = true;
				}
			}
		}

		const keys = [...waiting.keys()];
		const missing = keys.find((key) => key[0] === 'r');
		if (missing !== undefined) {
			throw new BuildsmithError(
				'Unsatisfiable',
				`pack: delta base ${missing.slice(1)} is neither in the pack nor available`,
				{ stage: 'fetch', remedy: 'supply resolveExternalBase for this base' }
			);
		}
		if (keys.length > 0) throw corrupt('delta base is not an earlier object');

		await source.checkTrailer();
	} finally {
		source.close();
	}
}
