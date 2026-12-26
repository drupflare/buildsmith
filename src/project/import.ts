import { untarResumable, type TarCheckpoint } from '@drupflare/untarl';
import { readZip } from '../archive/zip';
import { drain } from '../composer/http';
import { BuildsmithError } from '../core/errors';
import type { Digest } from '../core/hash';
import type { Host, TreeEntry } from '../core/types';
import { putBytes, readBytes } from '../storage/cas';
import { assertSafePath } from '../storage/manifest';
import {
	LIMITS,
	sniff,
	STEP_BYTES,
	zipSource,
	type ArchiveFormat,
	type ArchiveSource,
	type Totals
} from './inspect';

/** A file of an upload, as `divert` sees it. */
export interface ImportEntry {
	/** The archive's own path, checked against traversal. */
	path: string;
	/** Expanded bytes. For a `sql.gz` source, the compressed size, which is what the sink gets. */
	size: number;
	/** The format of the source the file came from. */
	format: ArchiveFormat;
	/** The `sites/<dir>/` folder the file sits under, except `sites/all`. */
	siteDir?: string;
}

/**
 * Takes one file's bytes. A step that fails is run again, so the same entry reaches its sink again
 * with the same bytes, and writing it twice must leave what writing it once does.
 */
export type ImportSink = (body: ReadableStream<Uint8Array>) => Promise<void>;

type Member = TreeEntry | { path: string; hardTo: string };

/** Where an import stopped. Plain data, so it survives `structuredClone`. */
export interface ImportState {
	format: ArchiveFormat;
	/** For a tar, the member to continue at. */
	checkpoint?: TarCheckpoint;
	/** For a zip, the files already taken. */
	index?: number;
	/** Blobs holding the tree entries each finished step added. */
	parts: Digest[];
	diverted: Totals;
}

export type ImportStep =
	| { done: false; state: ImportState; read: number; total: number }
	| { done: true; tree: Digest; files: number; diverted: Totals };

export interface ImportOptions {
	from?: ImportState;
	/** Bytes one call takes before it returns: of the archive for a tar, expanded for a zip. */
	stepBytes?: number;
	/** Files one call takes before it returns; a sink's writes are requests. Default 5000. */
	stepFiles?: number;
	/** Answers a sink for a file that must not enter the tree, such as an upload or a dump. */
	divert?: (entry: ImportEntry) => ImportSink | undefined;
}

const encoder = new TextEncoder();
const STEP_FILES = 5000;
const SITE_FOLDER = /(?:^|\/)sites\/([^/]+)\/[^/]+/;
// a worker holds six connections open and the archive read is one of them
const WRITES = 4;
const BUFFERED_WRITE = 1024 * 1024;

/**
 * Unpacks an upload into a tree, in steps: while `done` is false, call again with `from: state`.
 * Files `divert` claims go to their sink and stay out of the tree; every other file is streamed
 * into the blob store, so one over the store's blob limit has to be diverted. Archives inside the
 * upload are kept as files. A bare `sql` or `sql.gz` upload is one entry.
 */
export async function importArchive(
	source: ArchiveSource,
	host: Pick<Host, 'blobs' | 'trees'>,
	options: ImportOptions = {}
): Promise<ImportStep> {
	const format = options.from?.format ?? (await sniff(source));
	const diverted = { ...(options.from?.diverted ?? { entries: 0, bytes: 0 }) };
	const parts = [...(options.from?.parts ?? [])];
	const step = options.stepBytes ?? STEP_BYTES;
	const files = options.stepFiles ?? STEP_FILES;
	const added: Member[] = [];
	const writing = new Map<string, Promise<void>>();
	let failed: { error: unknown } | undefined;
	const settle = async () => {
		await Promise.all(writing.values());
		if (failed) throw failed.error;
	};

	const take = async (
		path: string,
		size: number,
		mode: number,
		body: () => Promise<ReadableStream<Uint8Array>>
	) => {
		assertSafePath(path);
		const siteDir = SITE_FOLDER.exec(path)?.[1];
		const sink = options.divert?.({
			path,
			size,
			format,
			...(siteDir !== undefined && siteDir !== 'all' ? { siteDir } : {})
		});
		if (sink) {
			diverted.entries++;
			diverted.bytes += size;
			// a repeated path is written in archive order
			await writing.get(path);
			if (size > BUFFERED_WRITE) return sink(await body());
			const bytes = (await drain(await body())) as Uint8Array<ArrayBuffer>;
			if (writing.size >= WRITES) await Promise.race(writing.values());
			if (failed) throw failed.error;
			const done = () => void writing.delete(path);
			writing.set(
				path,
				sink(new Response(bytes).body!).then(done, (error: unknown) => {
					failed ??= { error };
					done();
				})
			);
			return;
		}
		added.push({
			path,
			mode: (mode & 0o111) !== 0 ? '100755' : '100644',
			size,
			digest: await host.blobs.putVerified(undefined, await body())
		});
	};
	const link = (path: string, target: string) => {
		assertSafePath(path);
		added.push({ path, mode: '120000', size: encoder.encode(target).byteLength, target });
	};
	const stop = async (at: Pick<ImportState, 'checkpoint' | 'index'>, read: number) => {
		await settle();
		parts.push(await putBytes(host.blobs, encoder.encode(JSON.stringify(added))));
		return {
			done: false as const,
			state: { format, ...at, parts, diverted },
			read,
			total: source.size
		};
	};

	if (format === 'sql' || format === 'sql.gz') {
		const path = format === 'sql' ? 'database.sql' : 'database.sql.gz';
		await take(path, source.size, 0o644, () => source.read(0));
	} else if (format === 'zip') {
		const first = options.from?.index ?? 0;
		let index = 0;
		let taken = 0;
		let count = 0;
		let read = 0;
		for await (const entry of readZip(zipSource(source), LIMITS, { links: 'keep' })) {
			if (entry.isDir) continue;
			if (index >= first) {
				if (count > 0 && (taken >= step || count >= files)) {
					return stop({ index }, Math.min(read, source.size));
				}
				count++;
				if (entry.isSymlink) link(entry.path, new TextDecoder().decode(await entry.read()));
				else await take(entry.path, entry.size, entry.mode, async () => entry.stream());
				taken += entry.size;
			}
			read += entry.size;
			index++;
		}
	} else {
		const from = options.from?.checkpoint;
		const at = (c: TarCheckpoint) => (c.gzip ? Math.floor(c.gzip.bit / 8) : c.offset);
		const start = from ? at(from) : 0;
		let taken = 0;
		const listing = untarResumable((offset) => source.read(offset), {
			...(from ? { from } : {}),
			links: 'keep'
		});
		for await (const entry of listing) {
			const position = at(entry.checkpoint);
			if (taken > 0 && (position - start >= step || taken >= files)) {
				return stop({ checkpoint: entry.checkpoint }, position);
			}
			taken++;
			if (entry.type === 'file') {
				await take(entry.path, entry.size, entry.mode, async () => entry.body);
			} else if (entry.type === 'symlink' && entry.linkTarget !== undefined) {
				link(entry.path, entry.linkTarget);
			} else if (entry.type === 'hardlink' && entry.linkTarget !== undefined) {
				assertSafePath(entry.path);
				added.push({ path: entry.path, hardTo: entry.linkTarget });
			}
		}
	}

	await settle();
	const members: Member[] = [];
	for (const part of parts) {
		const bytes = await readBytes(host.blobs, part);
		if (bytes === null) {
			throw new BuildsmithError('IntegrityMismatch', `the import part ${part} is gone`, {
				stage: 'extract',
				remedy: 'start the import again without a state'
			});
		}
		for (const member of JSON.parse(new TextDecoder().decode(bytes)) as Member[]) {
			members.push(member);
		}
	}
	for (const member of added) members.push(member);

	const entries = new Map<string, TreeEntry>();
	for (const member of members) {
		const entry = 'hardTo' in member ? entries.get(member.hardTo) : member;
		if (entry === undefined || entries.has(member.path)) {
			throw new BuildsmithError(
				'PolicyDenied',
				entry === undefined
					? `${member.path} links to a file that is not earlier in the tree`
					: `${JSON.stringify(member.path)} appears twice`,
				{ stage: 'extract', remedy: 'keep one entry for each path in the archive' }
			);
		}
		entries.set(member.path, { ...entry, path: member.path });
	}
	const tree = await host.trees.put([...entries.values()]);
	return { done: true, tree: tree.digest, files: entries.size, diverted };
}
