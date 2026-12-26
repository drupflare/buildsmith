import { BudgetMeter, defaultBudget } from '../core/budget';
import { isBuildsmithError } from '../core/errors';
import type { Budget, Host, Provenance, TreeEntry } from '../core/types';
import { publicHttpsRemote } from '../git/transport/http';
import { putBytes } from '../storage/cas';
import { assertSafePath } from '../storage/manifest';
import {
	assertLibraryName,
	discoverLibraries,
	type LibraryDeclaration,
	type LibrarySource
} from './declare';
import { resolveSource } from './sources';

export interface PrepareLibrariesOptions {
	host: Pick<Host, 'fetch' | 'blobs'>;
	/** The tree as it stands. A file already present is never replaced. */
	entries: readonly TreeEntry[];
	/** Reads one file of the tree. Used for `*.libraries.yml` and `composer.libraries.json`. */
	read(path: string): Promise<Uint8Array>;
	/** Tree directory the libraries go in. Default `libraries`. */
	libraries?: string;
	/** Libraries to place even when no file names them. Each overrides a composer declaration of the same name. */
	declared?: readonly LibraryDeclaration[];
	/** Makes no request. Libraries that would need one become warnings. */
	offline?: boolean;
	budget?: Budget;
	allowRemote?: (url: URL) => boolean;
	signal?: AbortSignal;
}

export interface LibraryAdded {
	name: string;
	source: LibrarySource['kind'];
	pin: string;
	provenance: Provenance;
	/** SRI of each body fetched. */
	artifacts: string[];
	/** Tree paths written. */
	files: string[];
}

export interface LibraryWarning {
	library: string;
	/** Tree path of the file the warning is about, when one is. */
	file?: string;
	reason: string;
}

export interface LibraryResult {
	/** New tree entries. The caller merges them into the tree and publishes it. */
	entries: TreeEntry[];
	added: LibraryAdded[];
	warnings: LibraryWarning[];
}

/**
 * Places the frontend libraries a tree needs. A library is needed when a `/libraries/<name>/`
 * reference names a file the tree lacks, or when it is declared explicitly. Each needed library is
 * fetched from its declaration, pinned, checked against any digest, and written as tree entries.
 * A library that cannot be fetched becomes a warning that names the missing file.
 */
export async function prepareLibraries(options: PrepareLibrariesOptions): Promise<LibraryResult> {
	const root = options.libraries ?? 'libraries';
	assertSafePath(root);
	const meter = new BudgetMeter(options.budget ?? defaultBudget('economy'));
	const present = new Set(options.entries.map((entry) => entry.path));
	const discovery = await discoverLibraries(options.entries, options.read);
	const explicit = new Map((options.declared ?? []).map((d) => [d.name, d] as const));
	const sources = new Map(
		[...discovery.declared, ...(options.declared ?? [])].map((d) => [d.name, d] as const)
	);
	const ctx = {
		host: options.host,
		meter,
		allowRemote: options.allowRemote ?? publicHttpsRemote,
		...(options.signal ? { signal: options.signal } : {})
	};
	const entries: TreeEntry[] = [];
	const added: LibraryAdded[] = [];
	const warnings: LibraryWarning[] = [...discovery.warnings];

	for (const name of new Set([...discovery.needed.keys(), ...explicit.keys()])) {
		assertLibraryName(name);
		const dir = `${root}/${name}`;
		const refs = discovery.needed.get(name) ?? [];
		for (const file of refs) assertSafePath(file);
		const missing = refs.map((file) => `${dir}/${file}`).filter((path) => !present.has(path));
		const dirPresent = [...present].some((path) => path.startsWith(`${dir}/`));
		if (missing.length === 0 && (!explicit.has(name) || dirPresent)) continue;

		const report = (reason: string) => {
			if (missing.length === 0) warnings.push({ library: name, reason });
			for (const file of missing) warnings.push({ library: name, file, reason });
		};
		const declaration = sources.get(name);
		if (declaration === undefined) {
			report('no source declares this library');
			continue;
		}
		if (options.offline) {
			report('offline; the library was not fetched');
			continue;
		}

		let resolved: Awaited<ReturnType<typeof resolveSource>>;
		try {
			resolved = await resolveSource(declaration.source, ctx);
		} catch (error) {
			if (!(
				isBuildsmithError(error, 'NetworkFailure') ||
				isBuildsmithError(error, 'Unsatisfiable')
			)) {
				throw error;
			}
			report(error.message);
			continue;
		}

		const size = resolved.files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
		const written: string[] = [];
		meter.reserve(size);
		try {
			for (const file of resolved.files) {
				assertSafePath(file.path);
				const path = `${dir}/${file.path}`;
				if (present.has(path)) continue;
				meter.spend('files');
				meter.spend('expanded', file.bytes.byteLength);
				const digest = await putBytes(options.host.blobs, file.bytes);
				entries.push({ path, mode: file.mode, size: file.bytes.byteLength, digest });
				present.add(path);
				written.push(path);
			}
		} finally {
			meter.release(size);
		}

		for (const file of missing) {
			if (!present.has(file)) {
				warnings.push({
					library: name,
					file,
					reason: 'the source does not provide this file'
				});
			}
		}
		if (written.length > 0) {
			added.push({
				name,
				source: declaration.source.kind,
				pin: resolved.pin,
				provenance: resolved.provenance,
				artifacts: resolved.artifacts,
				files: written
			});
		}
	}
	return { entries, added, warnings };
}
