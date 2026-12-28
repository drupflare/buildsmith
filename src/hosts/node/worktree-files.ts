import { constants, type Dirent } from 'node:fs';
import {
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	rmdir,
	symlink,
	unlink
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BuildsmithError } from '../../core/errors';
import { walk } from './store';

/** A file mode a working copy writes. Submodules are directories, made with `mkdir`. */
export type FileMode = '100644' | '100755' | '120000';

/**
 * The files under one directory. Paths are relative to the root and use `/`. A git working copy
 * runs on this seam, so a consumer can drive it from memory.
 */
export interface WorktreeFiles {
	/** The bytes of a file, or a link's target; null when nothing is there. */
	read(path: string): Promise<Uint8Array | null>;
	/** Writes a file, or a link whose bytes are its target, creating parent directories. */
	write(path: string, bytes: Uint8Array, mode: FileMode): Promise<void>;
	/** Creates an empty directory. */
	mkdir(path: string): Promise<void>;
	/** Removes a file or link, or an empty directory, and any parents the removal leaves empty. */
	remove(path: string): Promise<void>;
	/** Every file and link under the root, recursively. Directories are not listed. */
	list(): Promise<{ path: string; mode: FileMode }[]>;
	/** Up to length bytes from offset; shorter at the end of the file. Optional: without it, `read` is used. */
	readAt?(path: string, offset: number, length: number): Promise<Uint8Array | null>;
	/** The size in bytes of a file, or of a link's target. Optional: without it, `read` is used. */
	size?(path: string): Promise<number | null>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * Refuses a path segment that a checkout could turn into `.git`: an empty name, `.`, `..`, a
 * separator, or `.git` or `git~N` once HFS+ and NTFS fold it (ignorable code points, trailing dots
 * and spaces, case, and anything from a colon on, which NTFS reads as a stream name).
 */
export function assertSafeName(name: string): void {
	const folded = name
		.replace(IGNORABLE, '')
		.split(':')[0]!
		.replace(/[. ]+$/, '')
		.toLowerCase();
	if (
		name === '' ||
		name === '.' ||
		name === '..' ||
		/[\/\\\u0000]/.test(name) ||
		folded === '.git' ||
		/^git~\d+$/.test(folded)
	)
		throw new BuildsmithError('PolicyDenied', `unsafe path segment ${JSON.stringify(name)}`, {
			remedy: 'rename the entry; a checkout must not create git metadata or escape its root'
		});
}

/**
 * The seam on a local directory. Links are never followed: a link in the middle of a path is
 * refused, and a link at the end is read, written and removed as a link.
 */
export function createNodeWorktreeFiles(root: string): WorktreeFiles {
	const at = (path: string) => {
		const parts = path.split('/');
		if (parts.some((p) => p === '' || p === '.' || p === '..' || /[\\\0]/.test(p)))
			throw new BuildsmithError('PolicyDenied', `unsafe path ${JSON.stringify(path)}`, {
				remedy: 'use a relative path with no empty, "." or ".." segments and no backslash'
			});
		return join(root, ...parts);
	};

	return {
		async read(path) {
			const file = at(path);
			if ((await walk(root, dirname(file), false)) === null) return null;
			const stat = await orNull(lstat(file));
			if (stat === null) return null;
			if (stat.isSymbolicLink()) return encoder.encode(await readlink(file));
			return new Uint8Array(await readFile(file));
		},
		async readAt(path, offset, length) {
			const file = at(path);
			if ((await walk(root, dirname(file), false)) === null) return null;
			const stat = await orNull(lstat(file));
			if (stat === null) return null;
			if (stat.isSymbolicLink())
				return encoder.encode(await readlink(file)).subarray(offset, offset + length);
			const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
			try {
				const out = new Uint8Array(length);
				const { bytesRead } = await handle.read(out, 0, length, offset);
				return out.subarray(0, bytesRead);
			} finally {
				await handle.close();
			}
		},
		async size(path) {
			const file = at(path);
			if ((await walk(root, dirname(file), false)) === null) return null;
			const stat = await orNull(lstat(file));
			if (stat === null) return null;
			if (stat.isSymbolicLink()) return encoder.encode(await readlink(file)).byteLength;
			return stat.size;
		},
		async write(path, bytes, mode) {
			const file = at(path);
			await walk(root, dirname(file), true);
			if (mode === '120000') {
				if ((await orNull(lstat(file))) !== null) await unlink(file);
				await symlink(decoder.decode(bytes), file);
				return;
			}
			const handle = await open(
				file,
				constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
				0o644
			).catch((error: unknown) => {
				throw linkInTheWay(file, error);
			});
			try {
				await handle.chmod(mode === '100755' ? 0o755 : 0o644);
				await handle.writeFile(bytes);
			} finally {
				await handle.close();
			}
		},
		async mkdir(path) {
			const dir = at(path);
			await walk(root, dirname(dir), true);
			await mkdir(dir).catch((error: unknown) => {
				if (code(error) !== 'EEXIST') throw error;
			});
		},
		async remove(path) {
			const file = at(path);
			if ((await walk(root, dirname(file), false)) === null) return;
			const stat = await orNull(lstat(file));
			if (stat?.isDirectory()) await rmdir(file).catch(() => undefined);
			else if (stat !== null) await unlink(file);
			let dir = dirname(file);
			while (dir !== root && dir.startsWith(root)) {
				try {
					await rmdir(dir);
				} catch {
					break;
				}
				dir = dirname(dir);
			}
		},
		async list() {
			const found: { path: string; mode: FileMode }[] = [];
			const visit = async (dir: string, prefix: string): Promise<void> => {
				for (const entry of await entriesOf(dir)) {
					const path = prefix ? `${prefix}/${entry.name}` : entry.name;
					const full = join(dir, entry.name);
					if (entry.isSymbolicLink()) found.push({ path, mode: '120000' });
					else if (entry.isDirectory()) await visit(full, path);
					else if (entry.isFile()) {
						const executable = (await lstat(full)).mode & 0o111;
						found.push({ path, mode: executable ? '100755' : '100644' });
					}
				}
			};
			await visit(root, '');
			return found;
		}
	};
}

async function entriesOf(dir: string): Promise<Dirent[]> {
	try {
		return await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if (code(error) === 'ENOENT') return [];
		throw error;
	}
}

function linkInTheWay(file: string, error: unknown): unknown {
	if (code(error) !== 'ELOOP') return error;
	return new BuildsmithError('PolicyDenied', `${file} is a symbolic link`, {
		remedy: 'remove the link; the working copy writes only real files and directories'
	});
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
