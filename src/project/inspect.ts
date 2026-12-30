import { untarResumable, type TarCheckpoint } from '@drupflare/untarl';
import type { ArchiveLimits } from '../archive/limits';
import { readZip, type ZipSource } from '../archive/zip';
import { drain } from '../composer/http';
import { BuildsmithError } from '../core/errors';
import type { Digest } from '../core/hash';
import type { Host, TreeEntry } from '../core/types';
import type { Framework } from '../frameworks/index';
import { putBytes, readBytes } from '../storage/cas';
import {
	detect,
	unrecognized,
	unrecognizedOf,
	type Detection,
	type UnrecognizedDetection
} from './detect';

/** An archive read by range, such as an R2 object. */
export interface ArchiveSource {
	size: number;
	/** The bytes from `offset`: `length` of them, or all that follow. */
	read(offset: number, length?: number): Promise<ReadableStream<Uint8Array>>;
}

export type ArchiveFormat = 'zip' | 'tar' | 'tar.gz' | 'sql' | 'sql.gz';

/** A count of files and their expanded bytes. */
export interface Totals {
	entries: number;
	bytes: number;
}

/** What an archive holds. Paths are the archive's own. */
export interface ArchiveReport extends Omit<Detection, 'dbDumpPath' | 'hasLock' | 'kind' | 'cms'> {
	format: ArchiveFormat;
	/** Unset when no framework was recognized. */
	cms?: Framework;
	kind: Detection['kind'];
	entries: number;
	/** Expanded bytes of every file. For `sql.gz`, the compressed size: the rest is not read. */
	bytes: number;
	composer: { json: boolean; lock: boolean; vendor: boolean; packages: number | null };
	/** Files under `sites/{site}/files` or `wp-content/uploads`. */
	uploads: Totals;
	/** Everything that is not an upload or a dump. */
	code: Totals;
	dumps: { path: string; bytes: number }[];
	/** The dump detection chose as the site's database. Absent when no SQL file holds a table. */
	database?: { path: string; bytes: number };
	/** Archives inside this one. They are listed, not opened. */
	nested: { path: string; bytes: number }[];
	largestBytes: number;
}

interface Tally {
	entries: number;
	bytes: number;
	largestBytes: number;
	uploads: Totals;
	images: Totals;
	dumps: { path: string; bytes: number }[];
	nested: { path: string; bytes: number }[];
	/** Files detection reads, by path. */
	markers: [path: string, size: number, digest: Digest][];
	/** One path for each top folder and files directory, so their shape is known. */
	samples: Record<string, string>;
	vendor: boolean;
}

/** Where a tar listing stopped. Plain data, so it survives `structuredClone`. */
export interface InspectState {
	format: 'tar' | 'tar.gz';
	checkpoint: TarCheckpoint;
	tally: Tally;
}

export type InspectStep =
	| { done: false; state: InspectState; read: number; total: number }
	| { done: true; report: ArchiveReport };

export interface InspectOptions {
	from?: InspectState;
	/** Bytes of the archive one call reads of a tar before it returns. Default 256 MiB. */
	stepBytes?: number;
}

/** @internal */
export const STEP_BYTES = 256 * 1024 * 1024;
const MARKER_BYTES = 4 * 1024 * 1024;
const READ_AHEAD = 8 * 1024 * 1024;
const MARKERS = 2000;
const DUMP_HEAD = 256 * 1024;
const LISTED = 100;
const SAMPLES = 200;

// nothing is expanded here but the marker files, so the counts are only bounded against a hang
/** @internal */
export const LIMITS: ArchiveLimits = {
	archiveBytes: Number.MAX_SAFE_INTEGER,
	entries: 2_000_000,
	entryBytes: Number.MAX_SAFE_INTEGER,
	expandedBytes: Number.MAX_SAFE_INTEGER,
	ratio: Number.MAX_SAFE_INTEGER,
	ratioFloorBytes: Number.MAX_SAFE_INTEGER
};

const NESTED = /\.(zip|tar|tar\.gz|tgz)$/i;
const DUMP = /\.sql(\.gz)?$/i;
const UPLOAD = /(?:^|\/)(sites\/[^/]+\/files|wp-content\/uploads)\//;
const IMAGES = /(?:^|\/)images\//;
const CORE_MARKER =
	/(?:^|\/)(core\/lib\/Drupal\.php|includes\/bootstrap\.inc|wp-includes\/version\.php|libraries\/src\/Version\.php)$/;
const BUNDLED = /(?:^|\/)(vendor|node_modules|core|contrib|tests?)\//;

/** Whether detection reads or looks for this path. */
function isMarker(path: string): boolean {
	if (CORE_MARKER.test(path)) return true;
	if (BUNDLED.test(path)) return false;
	const parts = path.split('/');
	const name = parts.at(-1)!;
	if (name === 'composer.json' || name === 'composer.lock' || name === 'core.extension.yml') {
		return true;
	}
	if (parts.length > 6) return false;
	if (name === 'sites.php' && parts.at(-2) === 'sites') return true;
	if (name === 'settings.php' && parts.at(-3) === 'sites') return true;
	if (/\.(info|info\.yml|profile|module)$/.test(name)) return true;
	if (parts.length > 4) return false;
	// a theme's stylesheet, a plugin's main file or a joomla manifest
	return (
		name === 'style.css' ||
		(name.endsWith('.php') && (parts.length === 1 || name === `${parts.at(-2)}.php`)) ||
		/^((mod_|plg_|com_|tpl_).*|templateDetails)\.xml$/.test(name)
	);
}

/** @internal */
export async function sniff(source: ArchiveSource): Promise<ArchiveFormat> {
	const head = await drain(await source.read(0, Math.min(source.size, 64 * 1024)));
	const tar = (bytes: Uint8Array) =>
		new TextDecoder().decode(bytes.subarray(257, 262)) === 'ustar';
	const sql = (bytes: Uint8Array) =>
		/^\s*(--|\/\*|#|(CREATE|INSERT|SET|DROP|BEGIN|PRAGMA)\b)/i.test(
			new TextDecoder().decode(bytes.subarray(0, 512))
		);
	if (head[0] === 0x50 && head[1] === 0x4b) return 'zip';
	if (head[0] === 0x1f && head[1] === 0x8b) {
		const reader = new Blob([head as Uint8Array<ArrayBuffer>])
			.stream()
			.pipeThrough(new DecompressionStream('gzip'))
			.getReader();
		const first = new Uint8Array(512);
		let filled = 0;
		while (filled < 512) {
			const next = await reader.read();
			if (next.done) break;
			const part = next.value.subarray(0, 512 - filled);
			first.set(part, filled);
			filled += part.length;
		}
		await reader.cancel().catch(() => undefined);
		if (tar(first)) return 'tar.gz';
		if (sql(first.subarray(0, filled))) return 'sql.gz';
	} else if (tar(head)) return 'tar';
	else if (sql(head)) return 'sql';
	throw new BuildsmithError('UnsupportedFeature', 'the upload is not a zip, tar or sql file', {
		stage: 'inspect',
		remedy: 'upload a zip, tar, tar.gz, sql or sql.gz file'
	});
}

function emptyTally(): Tally {
	return {
		entries: 0,
		bytes: 0,
		largestBytes: 0,
		uploads: { entries: 0, bytes: 0 },
		images: { entries: 0, bytes: 0 },
		dumps: [],
		nested: [],
		markers: [],
		samples: {},
		vendor: false
	};
}

function add(totals: Totals, size: number): void {
	totals.entries++;
	totals.bytes += size;
}

/** Counts one file, and stores it when detection will read it. */
async function note(
	tally: Tally,
	host: Pick<Host, 'blobs'>,
	path: string,
	size: number,
	body: () => Promise<ReadableStream<Uint8Array>>
): Promise<void> {
	tally.entries++;
	tally.bytes += size;
	tally.largestBytes = Math.max(tally.largestBytes, size);
	const upload = UPLOAD.exec(path);
	const top = path.includes('/') ? path.slice(0, path.indexOf('/')) : '';
	for (const key of [top, upload ? path.slice(0, upload.index + upload[0].length) : top]) {
		if (Object.keys(tally.samples).length < SAMPLES) tally.samples[key] ??= path;
	}
	if (upload) add(tally.uploads, size);
	else if (IMAGES.test(path)) add(tally.images, size);
	if (/(^|\/)vendor\/autoload\.php$/.test(path)) tally.vendor = true;
	if (upload) return;
	if (NESTED.test(path) && tally.nested.length < LISTED) {
		tally.nested.push({ path, bytes: size });
	}

	const dump = DUMP.test(path);
	if (dump && tally.dumps.length < LISTED) tally.dumps.push({ path, bytes: size });
	const wanted = dump || (isMarker(path) && size <= MARKER_BYTES);
	if (!wanted || tally.markers.length >= MARKERS) return;
	// a dump is judged by its head, and the rest of it is never held
	const bytes = await headOf(await body(), dump ? DUMP_HEAD : MARKER_BYTES);
	tally.markers.push([path, size, await putBytes(host.blobs, bytes)]);
}

async function headOf(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (total < limit) {
		const next = await reader.read();
		if (next.done) break;
		const part = next.value.subarray(0, limit - total);
		chunks.push(part.slice());
		total += part.byteLength;
	}
	await reader.cancel().catch(() => undefined);
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

async function reportOf(
	format: ArchiveFormat,
	tally: Tally,
	host: Pick<Host, 'blobs'>
): Promise<ArchiveReport> {
	const empty = await putBytes(host.blobs, new Uint8Array(0));
	const entries = new Map<string, TreeEntry>();
	for (const path of Object.values(tally.samples)) {
		entries.set(path, { path, mode: '100644', size: 0, digest: empty });
	}
	for (const [path, size, digest] of tally.markers) {
		entries.set(path, { path, mode: '100644', size, digest });
	}
	const tree = { digest: empty, entries: [...entries.values()] };
	let detected: Detection | UnrecognizedDetection;
	try {
		detected = await detect(tree, host);
	} catch (error) {
		const known = unrecognizedOf(error);
		if (known === undefined) throw error;
		// a dump or a files folder alone still gets its report
		const report = await reportFrom(format, tally, host, entries, known.detection);
		throw unrecognized(known.detection, report);
	}
	return reportFrom(format, tally, host, entries, detected);
}

async function reportFrom(
	format: ArchiveFormat,
	tally: Tally,
	host: Pick<Host, 'blobs'>,
	entries: Map<string, TreeEntry>,
	detected: Detection | UnrecognizedDetection
): Promise<ArchiveReport> {
	const { dbDumpPath, hasLock, ...found } = detected;
	const cms = 'cms' in found ? found.cms : undefined;

	const lockPath = found.root === '' ? 'composer.lock' : `${found.root}/composer.lock`;
	const lock = entries.get(lockPath)?.digest;
	let packages: number | null = null;
	if (hasLock && lock) {
		try {
			const bytes = await readBytes(host.blobs, lock);
			const parsed = JSON.parse(new TextDecoder().decode(bytes!)) as { packages?: unknown };
			if (Array.isArray(parsed.packages)) packages = parsed.packages.length;
		} catch {
			// detection already reports a file it could not parse
		}
	}

	const uploads = cms === 'joomla' ? { ...tally.images } : { ...tally.uploads };
	const dumped = tally.dumps.reduce((sum, dump) => sum + dump.bytes, 0);
	// the dump detection chose goes first
	const dumps = [...tally.dumps].sort(
		(a, b) => Number(b.path === dbDumpPath) - Number(a.path === dbDumpPath)
	);
	const chosen = tally.markers.find(([path]) => path === dbDumpPath);
	return {
		...found,
		...(chosen ? { database: { path: chosen[0], bytes: chosen[1] } } : {}),
		format,
		entries: tally.entries,
		bytes: tally.bytes,
		composer: {
			json: entries.has(found.root === '' ? 'composer.json' : `${found.root}/composer.json`),
			lock: hasLock,
			vendor: tally.vendor,
			packages
		},
		uploads,
		code: {
			entries: tally.entries - uploads.entries - tally.dumps.length,
			bytes: tally.bytes - uploads.bytes - dumped
		},
		dumps,
		nested: tally.nested,
		largestBytes: tally.largestBytes
	};
}

/** @internal */
export function zipSource(source: ArchiveSource): ZipSource {
	// a zip reader asks for a header, then each 64 KiB of a file; a window saves a request each time
	let from = 0;
	let held: Uint8Array = new Uint8Array(0);
	return {
		size: source.size,
		async read(start, end) {
			if (end <= start) return new Uint8Array(0);
			if (start < from || end > from + held.byteLength) {
				const length = Math.min(Math.max(end - start, READ_AHEAD), source.size - start);
				held = await drain(await source.read(start, length));
				from = start;
			}
			return held.subarray(start - from, end - from);
		}
	};
}

/**
 * Says what an uploaded archive or dump holds, without unpacking it. A zip answers in one call from
 * its directory, read by range. A tar or tar.gz needs one pass, taken in steps: while `done` is
 * false, call again with `from: state`. Only the files detection reads are stored.
 */
export async function inspectArchive(
	source: ArchiveSource,
	host: Pick<Host, 'blobs'>,
	options: InspectOptions = {}
): Promise<InspectStep> {
	const format = options.from?.format ?? (await sniff(source));
	const tally = options.from ? structuredClone(options.from.tally) : emptyTally();

	if (format === 'sql' || format === 'sql.gz') {
		const path = format === 'sql' ? 'database.sql' : 'database.sql.gz';
		await note(tally, host, path, source.size, () => source.read(0, DUMP_HEAD));
	} else if (format === 'zip') {
		for await (const entry of readZip(zipSource(source), LIMITS, { links: 'keep' })) {
			if (entry.isDir || entry.isSymlink) continue;
			await note(tally, host, entry.path, entry.size, async () => entry.stream());
		}
	} else {
		const from = options.from?.checkpoint;
		const step = options.stepBytes ?? STEP_BYTES;
		const at = (c: TarCheckpoint) => (c.gzip ? Math.floor(c.gzip.bit / 8) : c.offset);
		const start = from ? at(from) : 0;
		let taken = 0;
		const listing = untarResumable((offset) => source.read(offset), {
			...(from ? { from } : {}),
			links: 'keep'
		});
		for await (const entry of listing) {
			const position = at(entry.checkpoint);
			if (taken > 0 && position - start >= step) {
				return {
					done: false,
					state: { format, checkpoint: entry.checkpoint, tally },
					read: position,
					total: source.size
				};
			}
			taken++;
			if (entry.type !== 'file') continue;
			await note(tally, host, entry.path, entry.size, async () => entry.body);
		}
	}
	return { done: true, report: await reportOf(format, tally, host) };
}
