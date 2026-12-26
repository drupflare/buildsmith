import { TarLimitError, untarStream } from '@drupflare/untarl';
import { gunzip, sniffCompression } from '../archive/gzip';
import { defaultLimits, type ArchiveLimits } from '../archive/limits';
import { readZipTree } from '../archive/zip';
import { drain } from '../composer/http';
import type { BudgetMeter } from '../core/budget';
import { BuildsmithError, isBuildsmithError } from '../core/errors';
import type { Host, TreeEntry, TreeManifest } from '../core/types';
import { putBytes } from '../storage/cas';
import { assertSafePath } from '../storage/manifest';

const NESTED = /\.(zip|tar\.gz|tgz|tar)$/i;

interface Sink {
	host: Pick<Host, 'blobs'>;
	budget: BudgetMeter;
	limits: ArchiveLimits;
	entries: Map<string, TreeEntry>;
}

/**
 * Stores a zip, tar or gzip tar as a tree and returns its manifest. The archive is held in memory
 * so the zip central directory can be read; each file is written to the blob store as it is read.
 * One archive nested at the top level expands into a folder named after it. Paths keep the
 * archive's own layout; `detect` finds the webroot and the database dump.
 */
export async function readSiteArchive(
	source: Uint8Array | ReadableStream<Uint8Array>,
	host: Pick<Host, 'blobs' | 'trees'>,
	budget: BudgetMeter
): Promise<TreeManifest> {
	const archive = await archiveBytes(source, budget);
	const sink: Sink = { host, budget, limits: defaultLimits(budget.budget), entries: new Map() };
	budget.reserve(archive.byteLength);
	try {
		await expand(archive, '', sink, true);
	} finally {
		budget.release(archive.byteLength);
	}
	return host.trees.put([...sink.entries.values()]);
}

async function archiveBytes(
	source: Uint8Array | ReadableStream<Uint8Array>,
	budget: BudgetMeter
): Promise<Uint8Array> {
	if (source instanceof Uint8Array) {
		budget.spend('transfer', source.byteLength);
		return source;
	}
	const reader = source.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			budget.spend('transfer', next.value.byteLength);
			chunks.push(next.value);
			total += next.value.byteLength;
		}
	} catch (error) {
		await reader.cancel();
		throw error;
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

async function expand(
	archive: Uint8Array,
	prefix: string,
	sink: Sink,
	nest: boolean
): Promise<void> {
	try {
		switch (sniffCompression(archive.subarray(0, 262))) {
			case 'zip':
				for await (const file of readZipTree(archive, sink.limits, {
					strip: 0,
					links: 'keep'
				})) {
					if (file.target !== undefined)
						await addLink(sink, prefix + file.path, file.target);
					else await addFile(sink, prefix + file.path, file.bytes, file.mode, nest);
				}
				return;
			case 'gzip':
				await expandTar(
					gunzip(streamOf(archive), { maxBytes: sink.limits.expandedBytes }),
					prefix,
					sink,
					nest
				);
				return;
			case 'tar':
				await expandTar(streamOf(archive), prefix, sink, nest);
				return;
			case 'none':
				throw new BuildsmithError(
					'UnsupportedFeature',
					'the upload is not a zip, tar or tar.gz archive',
					{
						stage: 'extract',
						remedy: 'upload the site as a zip, a tar or a gzipped tar'
					}
				);
		}
	} catch (error) {
		throw archiveError(error);
	}
}

async function expandTar(
	plain: ReadableStream<Uint8Array>,
	prefix: string,
	sink: Sink,
	nest: boolean
): Promise<void> {
	for await (const entry of untarStream(plain, {
		links: 'keep',
		maxEntries: sink.limits.entries,
		maxEntryBytes: sink.limits.entryBytes,
		maxTotalBytes: sink.limits.expandedBytes
	})) {
		const path = prefix + entry.path;
		if (entry.type === 'file') {
			await addFile(sink, path, await drain(entry.body), entry.mode, nest);
		} else if (entry.type === 'symlink' && entry.linkTarget !== undefined) {
			await addLink(sink, path, entry.linkTarget);
		} else if (entry.type === 'hardlink' && entry.linkTarget !== undefined) {
			const first = sink.entries.get(prefix + entry.linkTarget);
			if (first?.digest === undefined) {
				throw new BuildsmithError(
					'PolicyDenied',
					`${path} links to ${entry.linkTarget}, which is not an earlier file`,
					{
						stage: 'extract',
						remedy: 'keep the hard link target earlier in the archive'
					}
				);
			}
			sink.budget.spend('files');
			store(sink, { ...first, path });
		}
	}
}

async function addFile(
	sink: Sink,
	path: string,
	bytes: Uint8Array,
	mode: number,
	nest: boolean
): Promise<void> {
	if (nest && NESTED.test(path) && sniffCompression(bytes.subarray(0, 262)) !== 'none') {
		const stem = path.replace(NESTED, '');
		assertSafePath(stem);
		const folder = `${stem}/`;
		sink.budget.reserve(bytes.byteLength);
		try {
			await expand(bytes, folder, sink, false);
		} finally {
			sink.budget.release(bytes.byteLength);
		}
		return;
	}
	sink.budget.spend('files');
	sink.budget.spend('expanded', bytes.byteLength);
	sink.budget.reserve(bytes.byteLength);
	try {
		const digest = await putBytes(sink.host.blobs, bytes);
		store(sink, {
			path,
			mode: (mode & 0o111) !== 0 ? '100755' : '100644',
			size: bytes.byteLength,
			digest
		});
	} finally {
		sink.budget.release(bytes.byteLength);
	}
}

async function addLink(sink: Sink, path: string, target: string): Promise<void> {
	sink.budget.spend('files');
	const size = new TextEncoder().encode(target).byteLength;
	store(sink, { path, mode: '120000', size, target });
}

function store(sink: Sink, entry: TreeEntry): void {
	assertSafePath(entry.path);
	if (sink.entries.has(entry.path)) {
		throw new BuildsmithError('PolicyDenied', `${JSON.stringify(entry.path)} appears twice`, {
			stage: 'extract',
			remedy: 'keep one entry for each path in the archive'
		});
	}
	sink.entries.set(entry.path, entry);
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}

function archiveError(error: unknown): unknown {
	if (isBuildsmithError(error)) return error;
	if (error instanceof TarLimitError) {
		return new BuildsmithError('BudgetExhausted', error.message, {
			stage: 'extract',
			remedy: 'raise the budget or narrow the archive'
		});
	}
	return new BuildsmithError(
		'PolicyDenied',
		error instanceof Error ? error.message : String(error),
		{
			stage: 'extract',
			remedy: 'use a plain zip, tar or gzipped tar of the site',
			cause: error
		}
	);
}
