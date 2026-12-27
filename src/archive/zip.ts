import { inflateSync } from 'fflate';
import { bytePair } from './gzip';
import { ArchiveRefused, type ArchiveLimits } from './limits';

/** One file, directory or symlink in an archive. `read` and `stream` verify the entry as they go. */
export interface ZipEntry {
	/** path inside the archive, without a trailing slash on directories */
	path: string;
	/** permission bits; 0o644 for files and 0o755 for directories when the archive has none */
	mode: number;
	/** expanded bytes; for a symlink, the length of its target */
	size: number;
	isDir: boolean;
	isSymlink: boolean;
	read(): Promise<Uint8Array>;
	stream(): ReadableStream<Uint8Array>;
	/** The raw deflate member as the archive holds it; set for a deflated file only. */
	deflated?(): Promise<Uint8Array>;
}

export interface ZipOptions {
	/** `keep` admits symlinks whose target stays inside the archive; anything else is refused */
	links?: 'refuse' | 'keep';
	/** allow names that differ only in case, which a case-insensitive filesystem would merge */
	allowCaseCollision?: boolean;
}

/** One file or link ready to write into a tree. */
export interface ZipTreeFile {
	path: string;
	bytes: Uint8Array;
	mode: number;
	/** Set for a symlink, which `links: 'keep'` admits. */
	target?: string;
	/** The raw deflate member, set for a deflated file when `deflated` is asked for. */
	deflated?: Uint8Array;
}

/** A zip read by range: the bytes from `start` up to, not including, `end`. */
export interface ZipSource {
	size: number;
	read(start: number, end: number): Promise<Uint8Array>;
}

interface Entry {
	path: string;
	directory: boolean;
	method: number;
	flags: number;
	crc: number;
	compressed: number;
	expanded: number;
	offset: number;
	mode: number;
	isSymlink: boolean;
}

const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const EOCD64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const EOCD_BYTES = 22;
const EOCD64_BYTES = 56;
const LOCATOR_BYTES = 20;
const CENTRAL_BYTES = 46;
const LOCAL_BYTES = 30;
const ZIP64_FIELD = 1;
const ZIP64_MARK = 0xffffffff;
const ZIP64_COUNT_MARK = 0xffff;
const UNIX_HOST = 3;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const DEVICE_TYPES = new Set([0o020000, 0o060000, 0o010000, 0o140000]);

const CHUNK_BYTES = 64 * 1024;
// a stream per small entry stalls workerd for good partway through drupal core
const SYNC_INFLATE_BYTES = 1024 * 1024;

const CRC_TABLE = new Int32Array(256).map((_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c;
});

/** Reads a ZIP archive held in memory, in a Blob or behind a {@link ZipSource}. Directory checks run on the first pull. */
export async function* readZip(
	archive: Uint8Array | Blob | ZipSource,
	limits: ArchiveLimits,
	options: ZipOptions = {}
): AsyncGenerator<ZipEntry> {
	const source = sourceOf(archive);
	for (const entry of await readDirectory(source, limits, options)) {
		const zipEntry = toEntry(source, entry);
		if (entry.isSymlink && !linkStaysInside(entry.path, decode(await zipEntry.read()))) {
			throw new ArchiveRefused('symlink', 'the target leaves the archive', entry.path);
		}
		yield zipEntry;
	}
}

/** The one folder every entry sits under, or undefined when there is none. */
export function stripTopDirectory(
	entries: readonly { path: string; isDir: boolean }[]
): string | undefined {
	let top: string | undefined;
	for (const { path, isDir } of entries) {
		if (!path.includes('/') && !isDir) return undefined;
		const first = path.split('/')[0]!;
		if (top !== undefined && first !== top) return undefined;
		top = first;
	}
	return top;
}

/**
 * Reads the files of an archive, dropping directories, with the leading folders named by `strip`.
 * `auto` strips the one folder everything sits under. Every file must have a path left after
 * stripping, or the call refuses before it yields anything.
 */
export async function* readZipTree(
	archive: Uint8Array | Blob,
	limits: ArchiveLimits,
	options: {
		strip?: number | 'auto';
		links?: 'refuse' | 'keep';
		/** Reads only the files it accepts, by position; the rest are never inflated. */
		select?: (index: number) => boolean;
		/** Also yields the raw member of each deflated file, after the usual checks. */
		deflated?: boolean;
	} = {}
): AsyncGenerator<ZipTreeFile> {
	const entries: ZipEntry[] = [];
	const { links = 'refuse' } = options;
	for await (const entry of readZip(archive, limits, { links })) entries.push(entry);
	const strip =
		options.strip === 'auto'
			? stripTopDirectory(entries) === undefined
				? 0
				: 1
			: (options.strip ?? 0);
	const files = entries.filter((entry) => !entry.isDir);
	for (const entry of files) {
		if (entry.path.split('/').length <= strip) {
			throw new ArchiveRefused(
				'layout',
				`${entry.path} sits outside the stripped folders`,
				entry.path
			);
		}
	}
	for (const [index, entry] of files.entries()) {
		if (options.select && !options.select(index)) continue;
		const bytes = await entry.read();
		const member = options.deflated ? await entry.deflated?.() : undefined;
		yield {
			path: entry.path.split('/').slice(strip).join('/'),
			bytes,
			mode: entry.mode,
			...(entry.isSymlink ? { target: new TextDecoder().decode(bytes) } : {}),
			...(member ? { deflated: member } : {})
		};
	}
}

function sourceOf(archive: Uint8Array | Blob | ZipSource): ZipSource {
	if (!(archive instanceof Uint8Array) && 'read' in archive) return archive;
	if (archive instanceof Uint8Array) {
		return {
			size: archive.byteLength,
			async read(start, end) {
				return archive.subarray(start, end);
			}
		};
	}
	return {
		size: archive.size,
		async read(start, end) {
			return new Uint8Array(await archive.slice(start, end).arrayBuffer());
		}
	};
}

function view(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function decode(bytes: Uint8Array): string {
	return new TextDecoder().decode(bytes);
}

function u64(data: DataView, at: number): number {
	const high = data.getUint32(at + 4, true);
	if (high > 0x1fffff) throw new ArchiveRefused('not-a-zip', 'a size or offset is past 2^53');
	return high * 0x100000000 + data.getUint32(at, true);
}

async function readDirectory(
	source: ZipSource,
	limits: ArchiveLimits,
	options: ZipOptions
): Promise<Entry[]> {
	if (source.size > limits.archiveBytes) {
		throw new ArchiveRefused(
			'archive-too-large',
			`${source.size} bytes, the cap is ${limits.archiveBytes}`
		);
	}
	if (source.size < EOCD_BYTES) throw new ArchiveRefused('not-a-zip', 'too short');
	const tailStart = Math.max(0, source.size - EOCD_BYTES - 0xffff);
	const tail = await source.read(tailStart, source.size);
	const at = findEnd(tail);
	if (at < 0) throw new ArchiveRefused('not-a-zip', 'no end-of-archive record');
	const end = tailStart + at;
	const eocd = view(tail);
	if (eocd.getUint16(at + 4, true) !== 0 || eocd.getUint16(at + 6, true) !== 0) {
		throw new ArchiveRefused('not-a-zip', 'the archive spans several disks');
	}

	let count = eocd.getUint16(at + 10, true);
	let size = eocd.getUint32(at + 12, true);
	let start = eocd.getUint32(at + 16, true);
	let directoryEnd = end;
	if (count === ZIP64_COUNT_MARK || size === ZIP64_MARK || start === ZIP64_MARK) {
		const record = await readZip64(source, end);
		count = record.count;
		size = record.size;
		start = record.start;
		directoryEnd = record.at;
	}
	if (count > limits.entries) {
		throw new ArchiveRefused(
			'too-many-entries',
			`${count} entries, the cap is ${limits.entries}`
		);
	}
	if (start + size > directoryEnd) {
		throw new ArchiveRefused('not-a-zip', 'the directory runs past its end');
	}
	const entries = parseDirectory(await source.read(start, start + size), count, limits, options);
	checkNames(entries, options.allowCaseCollision === true);
	checkOverlap(entries);

	const files = entries.filter((entry) => !entry.directory);
	const declared = files.reduce((total, entry) => total + entry.expanded, 0);
	if (declared > limits.expandedBytes) {
		throw new ArchiveRefused(
			'expanded-too-large',
			`${declared} bytes, the cap is ${limits.expandedBytes}`
		);
	}
	if (declared > Math.max(source.size, 1) * limits.ratio) {
		throw new ArchiveRefused(
			'ratio',
			`the archive expands ${Math.round(declared / source.size)} to 1`
		);
	}
	for (const entry of files) {
		if (entry.method === 0 && entry.compressed !== entry.expanded) {
			throw new ArchiveRefused('size-mismatch', 'a stored entry has two sizes', entry.path);
		}
		if (
			entry.method === 8 &&
			entry.expanded > limits.ratioFloorBytes &&
			entry.expanded > Math.max(entry.compressed, 1) * limits.ratio
		) {
			throw new ArchiveRefused(
				'ratio',
				`the file expands ${Math.round(entry.expanded / entry.compressed)} to 1`,
				entry.path
			);
		}
	}
	return entries;
}

/** Position of the end-of-archive record in the tail, searching back from the end. */
function findEnd(tail: Uint8Array): number {
	const data = view(tail);
	for (let at = tail.byteLength - EOCD_BYTES; at >= 0; at--) {
		if (data.getUint32(at, true) === EOCD) return at;
	}
	return -1;
}

async function readZip64(
	source: ZipSource,
	end: number
): Promise<{ count: number; size: number; start: number; at: number }> {
	if (end < LOCATOR_BYTES)
		throw new ArchiveRefused('not-a-zip', 'zip64 fields without a locator');
	const locator = view(await source.read(end - LOCATOR_BYTES, end));
	if (locator.getUint32(0, true) !== EOCD64_LOCATOR) {
		throw new ArchiveRefused('not-a-zip', 'zip64 fields without a zip64 locator');
	}
	const at = u64(locator, 8);
	if (at + EOCD64_BYTES > end - LOCATOR_BYTES) {
		throw new ArchiveRefused('not-a-zip', 'the zip64 record is misplaced');
	}
	const record = view(await source.read(at, at + EOCD64_BYTES));
	if (record.getUint32(0, true) !== EOCD64) {
		throw new ArchiveRefused('not-a-zip', 'the zip64 record is missing');
	}
	return { count: u64(record, 32), size: u64(record, 40), start: u64(record, 48), at };
}

function parseDirectory(
	bytes: Uint8Array,
	count: number,
	limits: ArchiveLimits,
	options: ZipOptions
): Entry[] {
	const data = view(bytes);
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
	const entries: Entry[] = [];
	let at = 0;
	for (let i = 0; i < count; i++) {
		if (at + CENTRAL_BYTES > bytes.byteLength || data.getUint32(at, true) !== CENTRAL) {
			throw new ArchiveRefused('not-a-zip', `directory entry ${i} is malformed`);
		}
		const made = data.getUint16(at + 4, true);
		const flags = data.getUint16(at + 8, true);
		const method = data.getUint16(at + 10, true);
		const crc = data.getUint32(at + 16, true);
		const nameLength = data.getUint16(at + 28, true);
		const extraLength = data.getUint16(at + 30, true);
		const commentLength = data.getUint16(at + 32, true);
		const external = data.getUint32(at + 38, true);
		const nameAt = at + CENTRAL_BYTES;
		const extraAt = nameAt + nameLength;
		const next = extraAt + extraLength + commentLength;
		if (next > bytes.byteLength) {
			throw new ArchiveRefused('not-a-zip', `directory entry ${i} runs past the end`);
		}
		let name: string;
		try {
			name = decoder.decode(bytes.subarray(nameAt, extraAt));
		} catch {
			throw new ArchiveRefused('invalid-name', `entry ${i} is not valid UTF-8`);
		}
		const sizes = withZip64(bytes.subarray(extraAt, extraAt + extraLength), {
			expanded: data.getUint32(at + 24, true),
			compressed: data.getUint32(at + 20, true),
			offset: data.getUint32(at + 42, true)
		});
		const directory = name.endsWith('/');
		const path = directory ? name.slice(0, -1) : name;
		checkName(path);
		if ((flags & 1) !== 0)
			throw new ArchiveRefused('encrypted', 'the entry is encrypted', path);
		if (method !== 0 && method !== 8) {
			throw new ArchiveRefused('unsupported-compression', `method ${method}`, path);
		}

		const unix = made >> 8 === UNIX_HOST;
		const type = unix ? (external >>> 16) & S_IFMT : 0;
		const isSymlink = type === S_IFLNK;
		if (isSymlink && options.links !== 'keep') {
			throw new ArchiveRefused('symlink', 'the entry is a symlink', path);
		}
		if (DEVICE_TYPES.has(type)) {
			throw new ArchiveRefused('device-entry', 'the entry is a device, pipe or socket', path);
		}
		if (directory && sizes.expanded !== 0) {
			throw new ArchiveRefused('size-mismatch', 'a directory entry carries data', path);
		}
		if (sizes.expanded > limits.entryBytes) {
			throw new ArchiveRefused(
				'entry-too-large',
				`${sizes.expanded} bytes, the cap is ${limits.entryBytes}`,
				path
			);
		}
		const unixMode = unix ? (external >>> 16) & 0o7777 : 0;
		entries.push({
			path,
			directory,
			method,
			flags,
			crc,
			compressed: sizes.compressed,
			expanded: sizes.expanded,
			offset: sizes.offset,
			mode: unixMode || (directory ? 0o755 : 0o644),
			isSymlink
		});
		at = next;
	}
	return entries;
}

/** Swaps each 0xffffffff size or offset for its value from the zip64 extra field, in header order. */
function withZip64(
	extra: Uint8Array,
	sizes: { expanded: number; compressed: number; offset: number }
): { expanded: number; compressed: number; offset: number } {
	const wanted: ('expanded' | 'compressed' | 'offset')[] = [];
	if (sizes.expanded === ZIP64_MARK) wanted.push('expanded');
	if (sizes.compressed === ZIP64_MARK) wanted.push('compressed');
	if (sizes.offset === ZIP64_MARK) wanted.push('offset');
	const out = { ...sizes };
	if (wanted.length === 0) return out;
	const data = view(extra);
	let at = 0;
	while (at + 4 <= extra.byteLength) {
		const id = data.getUint16(at, true);
		const length = data.getUint16(at + 2, true);
		const fieldAt = at + 4;
		if (fieldAt + length > extra.byteLength) {
			throw new ArchiveRefused('not-a-zip', 'an extra field runs past the entry');
		}
		if (id === ZIP64_FIELD) {
			let p = fieldAt;
			for (const key of wanted) {
				if (p + 8 > fieldAt + length) {
					throw new ArchiveRefused('not-a-zip', 'the zip64 extra field is too short');
				}
				out[key] = u64(data, p);
				p += 8;
			}
			return out;
		}
		at = fieldAt + length;
	}
	return out;
}

function checkName(path: string): void {
	if (path === '' || /[\u0000-\u001f\u007f]/.test(path)) {
		throw new ArchiveRefused(
			'invalid-name',
			'the name is empty or holds a control character',
			path
		);
	}
	if (path.includes('\\'))
		throw new ArchiveRefused('backslash', 'the name holds a backslash', path);
	if (path.startsWith('/'))
		throw new ArchiveRefused('absolute-path', 'the name is absolute', path);
	if (/^[A-Za-z]:/.test(path)) {
		throw new ArchiveRefused('drive-letter', 'the name starts with a drive letter', path);
	}
	const parts = path.split('/');
	if (parts.includes('..')) {
		throw new ArchiveRefused('path-traversal', 'the name climbs out of the archive', path);
	}
	if (parts.some((part) => part === '' || part === '.')) {
		throw new ArchiveRefused('invalid-name', 'the name has an empty or . segment', path);
	}
}

function checkNames(entries: Entry[], allowCaseCollision: boolean): void {
	const exact = new Set<string>();
	const folded = new Map<string, string>();
	for (const { path } of entries) {
		if (exact.has(path))
			throw new ArchiveRefused('duplicate-name', 'the name appears twice', path);
		exact.add(path);
		const key = path.toLowerCase();
		const first = folded.get(key);
		if (first !== undefined && !allowCaseCollision) {
			throw new ArchiveRefused('case-collision', `differs from ${first} only in case`, path);
		}
		folded.set(key, first ?? path);
	}
}

/** The local header is at least 30 bytes, so this bound never refuses a valid archive. */
function checkOverlap(entries: Entry[]): void {
	const sorted = [...entries].sort((a, b) => a.offset - b.offset);
	for (let i = 1; i < sorted.length; i++) {
		const previous = sorted[i - 1]!;
		const current = sorted[i]!;
		if (previous.offset + LOCAL_BYTES + previous.compressed > current.offset) {
			throw new ArchiveRefused('overlap', 'two entries share bytes', current.path);
		}
	}
}

/** Whether a symlink target, relative to the link's folder, resolves to a path inside the archive. */
function linkStaysInside(path: string, target: string): boolean {
	if (target === '' || target.startsWith('/') || target.includes('\\')) return false;
	if (/^[A-Za-z]:/.test(target)) return false;
	const depth = path.split('/').slice(0, -1);
	for (const part of target.split('/')) {
		if (part === '..') {
			if (depth.pop() === undefined) return false;
		} else if (part !== '' && part !== '.') {
			depth.push(part);
		}
	}
	return true;
}

function toEntry(source: ZipSource, entry: Entry): ZipEntry {
	return {
		path: entry.path,
		mode: entry.mode,
		size: entry.expanded,
		isDir: entry.directory,
		isSymlink: entry.isSymlink,
		read: () => readAll(source, entry),
		stream: () => dataStream(source, entry),
		...(entry.method === 8 && !entry.directory && !entry.isSymlink
			? { deflated: () => compressedBytes(source, entry) }
			: {})
	};
}

/** The member's bytes as the archive holds them, before any inflate. */
async function compressedBytes(source: ZipSource, entry: Entry): Promise<Uint8Array> {
	const at = await dataStart(source, entry);
	return source.read(at, at + entry.compressed);
}

/** Where an entry's data starts, read from its local header, which must sit inside the archive. */
async function dataStart(source: ZipSource, entry: Entry): Promise<number> {
	if (entry.offset + LOCAL_BYTES > source.size) {
		throw new ArchiveRefused('not-a-zip', 'a local header is missing', entry.path);
	}
	const header = view(await source.read(entry.offset, entry.offset + LOCAL_BYTES));
	if (header.getUint32(0, true) !== LOCAL) {
		throw new ArchiveRefused('not-a-zip', 'a local header is missing', entry.path);
	}
	const start =
		entry.offset + LOCAL_BYTES + header.getUint16(26, true) + header.getUint16(28, true);
	if (start + entry.compressed > source.size) {
		throw new ArchiveRefused('not-a-zip', 'the data runs past the archive', entry.path);
	}
	return start;
}

function dataStream(source: ZipSource, entry: Entry): ReadableStream<Uint8Array> {
	if (entry.directory) return new ReadableStream<Uint8Array>({ start: (c) => c.close() });
	let at = -1;
	let end = 0;
	const raw = new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (at < 0) {
				at = await dataStart(source, entry);
				end = at + entry.compressed;
			}
			if (at >= end) return controller.close();
			const to = Math.min(end, at + CHUNK_BYTES);
			controller.enqueue(await source.read(at, to));
			at = to;
		}
	});
	const inflated =
		entry.method === 8
			? raw.pipeThrough(bytePair(new DecompressionStream('deflate-raw')))
			: raw;
	return inflated.pipeThrough(verify(entry));
}

/** Holds the output to the declared size and checks the CRC once the stream ends. */
function verify(entry: Entry): TransformStream<Uint8Array, Uint8Array> {
	let seen = 0;
	let crc = -1;
	return new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			seen += chunk.byteLength;
			if (seen > entry.expanded) {
				throw new ArchiveRefused(
					'size-mismatch',
					`the data runs past the ${entry.expanded} bytes the header declares`,
					entry.path
				);
			}
			crc = crc32(crc, chunk);
			controller.enqueue(chunk);
		},
		flush() {
			if (seen !== entry.expanded) {
				throw new ArchiveRefused(
					'size-mismatch',
					`the header says ${entry.expanded} bytes and the data says ${seen}`,
					entry.path
				);
			}
			if (checksum(crc) !== entry.crc) {
				throw new ArchiveRefused(
					'crc-mismatch',
					`expected crc ${entry.crc.toString(16)}`,
					entry.path
				);
			}
		}
	});
}

async function readAll(source: ZipSource, entry: Entry): Promise<Uint8Array> {
	if (entry.directory) return new Uint8Array(0);
	if (entry.method === 0 || entry.expanded <= SYNC_INFLATE_BYTES) {
		const raw = await compressedBytes(source, entry);
		const bytes = entry.method === 0 ? raw : inflate(raw, entry);
		if (checksum(crc32(-1, bytes)) !== entry.crc) {
			throw new ArchiveRefused(
				'crc-mismatch',
				`expected crc ${entry.crc.toString(16)}`,
				entry.path
			);
		}
		return bytes;
	}
	const reader = dataStream(source, entry).getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read().catch((error: unknown) => {
			// the platform reports bad deflate data as a TypeError
			if (error instanceof TypeError) {
				throw new ArchiveRefused('size-mismatch', 'the data does not inflate', entry.path);
			}
			throw error;
		});
		if (done) break;
		chunks.push(value);
		total += value.byteLength;
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

// node:zlib is native; runtimes without getBuiltinModule (workerd, browsers) take fflate.
const nodeZlib = (
	globalThis as { process?: { getBuiltinModule?(id: string): unknown } }
).process?.getBuiltinModule?.('node:zlib') as
	| { inflateRawSync(raw: Uint8Array, options: { maxOutputLength: number }): Uint8Array }
	| undefined;

// a zlib refusal goes to fflate, so the refusal code is the same on every runtime
function inflateNative(raw: Uint8Array, entry: Entry): Uint8Array | undefined {
	if (!nodeZlib) return undefined;
	let native: Uint8Array;
	try {
		native = nodeZlib.inflateRawSync(raw, { maxOutputLength: entry.expanded + 1 });
	} catch {
		return undefined;
	}
	if (native.byteLength !== entry.expanded) return undefined;
	// a copy when the Buffer views Node's shared pool, so the pool is never kept
	return native.byteLength === native.buffer.byteLength ? native : new Uint8Array(native);
}

/** Inflates into a buffer one byte over the declared size, so a longer output shows as a mismatch. */
function inflate(raw: Uint8Array, entry: Entry): Uint8Array {
	const native = inflateNative(raw, entry);
	if (native) return native;
	let bytes: Uint8Array;
	try {
		bytes = inflateSync(raw, { out: new Uint8Array(entry.expanded + 1) });
	} catch {
		throw new ArchiveRefused('size-mismatch', 'the data does not inflate', entry.path);
	}
	if (bytes.length !== entry.expanded) {
		throw new ArchiveRefused(
			'size-mismatch',
			`the header says ${entry.expanded} bytes and the data says otherwise`,
			entry.path
		);
	}
	return bytes;
}

function crc32(state: number, bytes: Uint8Array): number {
	let crc = state;
	for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
	return crc;
}

function checksum(state: number): number {
	return (state ^ -1) >>> 0;
}
