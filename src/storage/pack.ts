import { canonicalJson } from '../core/canonical';
import { BuildsmithError } from '../core/errors';
import { digestOf, parseDigest, type Digest } from '../core/hash';
import type { BlobStore, CompressionPolicy } from '../core/types';
import { putBytes, readBytes } from './cas';
import {
	collect,
	decodeRecord,
	encodeContent,
	type HostCodecs,
	type StoredRecord
} from './compress';

/** Members are packed into cells of this many stored bytes, each cell one blob. */
export const DEFAULT_CELL_BYTES = 4 * 1024 * 1024;

export interface PackFile {
	path: string;
	bytes: Uint8Array;
}

/** A member's record plus where its stored bytes sit in a cell. */
export interface PackMember extends StoredRecord {
	path: string;
	/** Index into `PackIndex.cells`. */
	cell: number;
	offset: number;
}

export interface PackIndex {
	version: 1;
	cellBytes: number;
	cells: Digest[];
	members: PackMember[];
}

export interface OpenPack {
	index: PackIndex;
	members: Map<string, PackMember>;
}

export interface WritePackOptions {
	policy: CompressionPolicy;
	host?: HostCodecs;
	cellBytes?: number;
	signal?: AbortSignal;
}

/**
 * Writes files as one pack: each member is encoded on its own, members fill cells in order, and
 * a member larger than a cell takes a cell alone. The index is a blob; its digest names the pack.
 */
export async function writePack(
	blobs: BlobStore,
	files: Iterable<PackFile>,
	options: WritePackOptions
): Promise<{ digest: Digest; index: PackIndex }> {
	const { policy, host, signal } = options;
	const cellBytes = options.cellBytes ?? DEFAULT_CELL_BYTES;
	const cells: Digest[] = [];
	const members: PackMember[] = [];
	const seen = new Set<string>();
	let pending: Uint8Array[] = [];
	let pendingBytes = 0;

	const flush = async () => {
		if (pending.length === 0) return;
		const cell = new Uint8Array(pendingBytes);
		let offset = 0;
		for (const part of pending) {
			cell.set(part, offset);
			offset += part.byteLength;
		}
		cells.push(await putBytes(blobs, cell, 'sha256'));
		pending = [];
		pendingBytes = 0;
	};

	for (const file of files) {
		signal?.throwIfAborted();
		if (seen.has(file.path)) {
			throw new BuildsmithError('Conflict', `pack has two files at ${file.path}`, {
				remedy: 'rename one of the files or drop the duplicate'
			});
		}
		seen.add(file.path);
		const encoded = await encodeContent(file.bytes, { policy, host, signal });
		if (pendingBytes > 0 && pendingBytes + encoded.bytes.length > cellBytes) await flush();
		members.push({
			path: file.path,
			digest: digestOf('sha256', file.bytes),
			stored: digestOf('sha256', encoded.bytes),
			codec: encoded.codec,
			codecVersion: encoded.codecVersion,
			size: file.bytes.length,
			storedSize: encoded.bytes.length,
			cell: cells.length,
			offset: pendingBytes
		});
		pending.push(encoded.bytes);
		pendingBytes += encoded.bytes.length;
	}
	await flush();

	const index: PackIndex = { version: 1, cellBytes, cells, members };
	const digest = await putBytes(blobs, new TextEncoder().encode(canonicalJson(index)), 'sha256');
	return { digest, index };
}

/** Reads a pack index and checks it against the pack digest. Members are read on demand. */
export async function openPack(blobs: BlobStore, digest: Digest): Promise<OpenPack> {
	const bytes = await readBytes(blobs, digest);
	if (!bytes) {
		throw new BuildsmithError('IntegrityMismatch', `pack index ${digest} is not in the store`, {
			remedy: 'write the pack again or check the store'
		});
	}
	const actual = digestOf(parseDigest(digest).algorithm, bytes);
	if (actual !== digest) {
		throw new BuildsmithError('IntegrityMismatch', `pack index hashes to ${actual}`, {
			remedy: 'write the pack again',
			detail: { expected: digest, actual }
		});
	}
	const index = JSON.parse(new TextDecoder().decode(bytes)) as PackIndex;
	if (index.version !== 1) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`pack version ${index.version} is unknown`,
			{
				remedy: 'read the pack with a release that knows its version'
			}
		);
	}
	return { index, members: new Map(index.members.map((m) => [m.path, m])) };
}

/** Reads one member by a range read of its stored bytes; other members stay unread. */
export async function readPackMember(
	blobs: BlobStore,
	pack: OpenPack,
	path: string,
	options: { host?: HostCodecs; signal?: AbortSignal } = {}
): Promise<Uint8Array | null> {
	const member = pack.members.get(path);
	if (!member) return null;
	const cell = pack.index.cells[member.cell];
	const stream =
		cell === undefined
			? null
			: await blobs.get(cell, { offset: member.offset, length: member.storedSize });
	if (!stream) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`the cell holding ${path} is not in the store`,
			{
				remedy: 'write the pack again or check the store'
			}
		);
	}
	return decodeRecord(member, await collect(stream, member.storedSize, options.signal), options);
}
