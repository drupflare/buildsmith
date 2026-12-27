import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { BuildsmithError } from '../../core/errors';
import { hashingStream, parseDigest, type Digest } from '../../core/hash';
import type { BlobStore, Host, TreeStore } from '../../core/types';
import { createTreeOverBlobs } from '../../storage/blob-helpers';

/**
 * A blob store on a local directory. Blobs sit at `root/<algorithm>/<2 hex>/<rest>`. Writes go to a
 * temp file under `root/tmp` and are renamed into place once the digest matches. Every directory
 * below the root and every file is opened without following a link.
 */
export function createFsBlobStore(root: string): BlobStore {
	// directories this store has checked; a put would otherwise walk the same few levels every time
	const walked = new Set<string>();
	const locate = (digest: Digest) => {
		const { algorithm, hex } = parseDigest(digest);
		return { dir: join(root, algorithm, hex.slice(0, 2)), name: hex.slice(2) };
	};

	return {
		async has(key) {
			const { dir, name } = locate(key);
			const found = await walk(root, dir, false, walked);
			if (found === null) return false;
			const stat = await orNull(lstat(join(found, name)));
			return stat?.isFile() ?? false;
		},
		async get(key, range) {
			const { dir, name } = locate(key);
			const found = await walk(root, dir, false, walked);
			if (found === null) return null;
			const handle = await openBlob(join(found, name));
			if (handle === null) return null;
			const { size } = await handle.stat();
			const start = range?.offset ?? 0;
			const length = range?.length ?? size;
			if (start < 0 || length < 0 || start + length > size) {
				await handle.close();
				throw outsideBlob(start, length, size);
			}
			if (length === 0) {
				await handle.close();
				return emptyStream();
			}
			const nodeStream = handle.createReadStream({ start, end: start + length - 1 });
			return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
		},
		async putVerified(expected, input, options) {
			const algorithm = options?.algorithm ?? 'sha256';
			const tmpDir = await walk(root, join(root, 'tmp'), true, walked);
			const tmp = join(tmpDir!, randomUUID());
			let handle: FileHandle | undefined;
			try {
				handle = await open(
					tmp,
					constants.O_WRONLY |
						constants.O_CREAT |
						constants.O_EXCL |
						constants.O_NOFOLLOW,
					0o644
				);
				const hashing = hashingStream(algorithm);
				const reader = input.pipeThrough(hashing.stream).getReader();
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					await writeAll(handle, value);
				}
				await handle.close();

				const digest = hashing.digest();
				if (expected !== undefined && expected !== digest) {
					throw new BuildsmithError(
						'IntegrityMismatch',
						`expected ${expected} but the content hashes to ${digest}`,
						{
							remedy: 'fetch the content again or fix the expected digest',
							detail: { expected, actual: digest }
						}
					);
				}
				const { dir, name } = locate(digest);
				const target = await walk(root, dir, true, walked);
				await rename(tmp, join(target!, name));
				return digest;
			} catch (error) {
				await handle?.close().catch(() => undefined);
				await unlink(tmp).catch(() => undefined);
				// a directory removed behind the store is checked again on the next call
				if (code(error) === 'ENOENT') walked.clear();
				throw error;
			}
		},
		async delete(key) {
			const { dir, name } = locate(key);
			const found = await walk(root, dir, false, walked);
			if (found === null) return;
			await orNull(unlink(join(found, name)));
		}
	};
}

/** A tree store on a local directory. Manifests sit in the same layout as blobs. */
export function createFsTreeStore(root: string): TreeStore {
	return createTreeOverBlobs(createFsBlobStore(root));
}

/**
 * A host on a local directory with the global `fetch` and no credentials. Any part can be replaced
 * with `overrides`.
 */
export function createNodeHost({ root, ...overrides }: { root: string } & Partial<Host>): Host {
	const wrapped = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> =>
		globalThis.fetch(input, init);
	return {
		fetch: wrapped as typeof fetch,
		blobs: createFsBlobStore(root),
		trees: createFsTreeStore(root),
		credentials: { lease: async () => null },
		...overrides
	};
}

/**
 * Walks the directories between root and dir, refusing any link. Creates them when `create` is
 * set. Returns null when one is missing and `create` is not set.
 */
export async function walk(
	root: string,
	dir: string,
	create: boolean,
	checked = new Set<string>()
): Promise<string | null> {
	if (create && !checked.has(root)) {
		await mkdir(root, { recursive: true });
		checked.add(root);
	}
	let at = root;
	for (const part of relative(root, dir).split(sep)) {
		at = join(at, part);
		if (checked.has(at)) continue;
		if (create) {
			await mkdir(at).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== 'EEXIST') throw error;
			});
		}
		const stat = await orNull(lstat(at));
		if (stat === null) return null;
		if (stat.isSymbolicLink()) {
			throw new BuildsmithError('PolicyDenied', `${at} is a symbolic link inside the store`, {
				remedy: 'remove the link; the store writes only real directories and files'
			});
		}
		checked.add(at);
	}
	return at;
}

async function openBlob(file: string): Promise<FileHandle | null> {
	try {
		return await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		if (code(error) === 'ENOENT') return null;
		if (code(error) === 'ELOOP') {
			throw new BuildsmithError(
				'PolicyDenied',
				`${file} is a symbolic link inside the store`,
				{
					remedy: 'remove the link; the store writes only real directories and files'
				}
			);
		}
		throw error;
	}
}

async function writeAll(handle: FileHandle, bytes: Uint8Array): Promise<void> {
	for (let at = 0; at < bytes.byteLength;) {
		const { bytesWritten } = await handle.write(bytes, at, bytes.byteLength - at);
		at += bytesWritten;
	}
}

function orNull<T>(promise: Promise<T>): Promise<T | null> {
	return promise.catch((error: unknown) => {
		if (code(error) === 'ENOENT') return null;
		throw error;
	});
}

function code(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException).code;
}

function emptyStream(): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.close();
		}
	});
}

function outsideBlob(start: number, length: number, size: number): RangeError {
	return new RangeError(`range ${start}+${length} is outside a blob of ${size} bytes`);
}
