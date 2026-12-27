import { BuildsmithError } from '../core/errors';
import type { BlobStore, TreeEntry, TreeManifest } from '../core/types';
import { putBytes, readBytes } from './cas';
import { assertSafePath, buildManifest, sortByPath, type BuildManifestOptions } from './manifest';

type Change =
	| { kind: 'whiteout' }
	| { kind: 'pending'; executable: boolean; bytes: Uint8Array }
	| { kind: 'stored'; entry: TreeEntry };

/**
 * A writable view over a pinned {@link TreeManifest}. Edits stay in memory until `commit`, which
 * stores each new blob once and returns a new manifest. Unchanged entries are never read.
 */
export class Vfs {
	#base: TreeManifest;
	#index: Map<string, TreeEntry>;
	readonly #blobs: BlobStore;
	readonly #changes = new Map<string, Change>();
	readonly #caseCollisions: NonNullable<BuildManifestOptions['caseCollisions']>;

	/** `caseCollisions` is passed to `buildManifest` at `commit`: `refuse` (default) or `allow`. */
	constructor(
		base: TreeManifest,
		blobs: BlobStore,
		options: Pick<BuildManifestOptions, 'caseCollisions'> = {}
	) {
		this.#caseCollisions = options.caseCollisions ?? 'refuse';
		this.#base = base;
		this.#index = new Map(base.entries.map((e) => [e.path, e]));
		this.#blobs = blobs;
	}

	/** The bytes at `path`, or null when there is no file or it has no content. */
	async read(path: string): Promise<Uint8Array | null> {
		const change = this.#changes.get(path);
		if (change?.kind === 'pending') return change.bytes;
		const digest = this.#current(path)?.digest;
		return digest ? readBytes(this.#blobs, digest) : null;
	}

	/** The UTF-8 text at `path`, or null when absent. Throws a TypeError for bytes that are not UTF-8. */
	async readText(path: string): Promise<string | null> {
		const bytes = await this.read(path);
		return bytes
			? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
			: null;
	}

	/**
	 * Sets the file at `path`. `executable` defaults to the current mode, so an overwrite keeps the
	 * executable bit. Throws `PolicyDenied` for an unsafe path.
	 */
	write(path: string, bytes: Uint8Array, options: { executable?: boolean } = {}): void {
		assertSafePath(path);
		const executable = options.executable ?? this.#current(path)?.mode === '100755';
		this.#changes.set(path, { kind: 'pending', executable, bytes: bytes.slice() });
	}

	/**
	 * Stores the bytes now and records only the entry, so nothing stays in memory after the call.
	 * Use it instead of `write` when many or large files are written before a commit. Throws
	 * `PolicyDenied` for an unsafe path.
	 */
	async put(
		path: string,
		bytes: Uint8Array,
		options: { executable?: boolean } = {}
	): Promise<void> {
		assertSafePath(path);
		const executable = options.executable ?? this.#current(path)?.mode === '100755';
		const digest = await putBytes(this.#blobs, bytes);
		this.#changes.set(path, {
			kind: 'stored',
			entry: {
				path,
				mode: executable ? '100755' : '100644',
				size: bytes.byteLength,
				digest
			}
		});
	}

	/**
	 * Records an entry whose bytes are already in the store, so nothing is read or written. Throws
	 * `PolicyDenied` for an unsafe path.
	 */
	adopt(entry: TreeEntry): void {
		assertSafePath(entry.path);
		this.#changes.set(entry.path, { kind: 'stored', entry });
	}

	/**
	 * Sets a symbolic link at `path`. The target is recorded as given; whether it stays inside the
	 * tree is checked where trees are built (`assertLinksStayInside`). Throws `PolicyDenied` for an
	 * unsafe path or an empty target.
	 */
	symlink(path: string, target: string): void {
		assertSafePath(path);
		if (target === '' || target.includes('\0')) {
			throw new BuildsmithError(
				'PolicyDenied',
				`empty or invalid link target for ${JSON.stringify(path)}`
			);
		}
		this.#changes.set(path, {
			kind: 'stored',
			entry: {
				path,
				mode: '120000',
				size: new TextEncoder().encode(target).byteLength,
				target
			}
		});
	}

	/** Removes `path`. Removing an absent path does nothing. */
	delete(path: string): void {
		if (this.#index.has(path)) this.#changes.set(path, { kind: 'whiteout' });
		else this.#changes.delete(path);
	}

	/**
	 * Moves the file at `from` to `to`, replacing whatever was at `to`. Throws `Unsatisfiable` when
	 * `from` is absent and `PolicyDenied` when `to` is unsafe.
	 */
	rename(from: string, to: string): void {
		const source = this.#current(from);
		if (!source) {
			throw new BuildsmithError('Unsatisfiable', `no file at ${JSON.stringify(from)}`, {
				remedy: 'check the path with exists() before renaming'
			});
		}
		assertSafePath(to);
		if (from === to) return;
		const pending = this.#changes.get(from);
		this.delete(from);
		if (pending?.kind === 'pending') this.#changes.set(to, pending);
		else this.#changes.set(to, { kind: 'stored', entry: { ...source, path: to } });
	}

	/**
	 * Sets or clears the executable bit of a regular file. Throws `Unsatisfiable` when `path` is
	 * absent, a symlink or a gitlink.
	 */
	chmod(path: string, executable: boolean): void {
		const source = this.#current(path);
		if (!source) {
			throw new BuildsmithError('Unsatisfiable', `no file at ${JSON.stringify(path)}`, {
				remedy: 'check the path with exists() before changing its mode'
			});
		}
		if (source.mode !== '100644' && source.mode !== '100755') {
			throw new BuildsmithError(
				'Unsatisfiable',
				`${JSON.stringify(path)} is not a regular file`,
				{
					remedy: 'chmod applies to regular files only'
				}
			);
		}
		const pending = this.#changes.get(path);
		if (pending?.kind === 'pending') {
			this.#changes.set(path, { ...pending, executable });
		} else {
			this.#changes.set(path, {
				kind: 'stored',
				entry: { ...source, mode: executable ? '100755' : '100644' }
			});
		}
	}

	exists(path: string): boolean {
		return this.#current(path) !== undefined;
	}

	/** The entry at `path` with its current mode and size. A new file has no digest until `commit`. */
	entry(path: string): TreeEntry | undefined {
		return this.#current(path);
	}

	/**
	 * Lists the paths under `prefix` in path order. A prefix names a directory: `dir` matches
	 * `dir/...` and not `dirx`.
	 */
	list(prefix = ''): string[] {
		const dir = prefix === '' || prefix.endsWith('/') ? prefix : `${prefix}/`;
		return sortByPath(this.#visible().filter((e) => e.path.startsWith(dir))).map((e) => e.path);
	}

	/**
	 * Stores new blobs and returns the manifest of the current state. Each new blob is written once;
	 * a later commit reuses it. Returns the base manifest when nothing changed. Throws whatever
	 * `buildManifest` throws, and keeps the base as it was.
	 */
	async commit(): Promise<TreeManifest> {
		if (this.#changes.size === 0) return this.#base;
		for (const [path, change] of this.#changes) {
			if (change.kind !== 'pending') continue;
			const digest = await putBytes(this.#blobs, change.bytes);
			const entry: TreeEntry = {
				path,
				mode: change.executable ? '100755' : '100644',
				size: change.bytes.byteLength,
				digest
			};
			this.#changes.set(path, { kind: 'stored', entry });
		}
		const manifest = await buildManifest(this.#visible(), {
			caseCollisions: this.#caseCollisions
		});
		this.#base = manifest;
		this.#index = new Map(manifest.entries.map((e) => [e.path, e]));
		this.#changes.clear();
		return manifest;
	}

	#current(path: string): TreeEntry | undefined {
		const change = this.#changes.get(path);
		if (!change) return this.#index.get(path);
		switch (change.kind) {
			case 'whiteout':
				return undefined;
			case 'pending':
				return {
					path,
					mode: change.executable ? '100755' : '100644',
					size: change.bytes.byteLength
				};
			case 'stored':
				return change.entry;
		}
	}

	#visible(): TreeEntry[] {
		const out: TreeEntry[] = [];
		for (const entry of this.#index.values()) {
			if (!this.#changes.has(entry.path)) out.push(entry);
		}
		for (const path of this.#changes.keys()) {
			const entry = this.#current(path);
			if (entry) out.push(entry);
		}
		return out;
	}
}
