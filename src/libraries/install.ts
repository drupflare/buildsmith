import type { DeliveryEntry, ListedPackage } from '../cms/drupal/delivery';
import { BudgetMeter, defaultBudget } from '../core/budget';
import { BuildsmithError, isBuildsmithError } from '../core/errors';
import { createEventSink } from '../core/events';
import type { BlobStore, Budget, BuildEvent, Host, Provenance, TreeEntry } from '../core/types';
import { publicHttpsRemote } from '../git/transport/http';
import { putBytes } from '../storage/cas';
import { assertSafePath } from '../storage/manifest';
import { assertLibraryName, type LibraryDeclaration, type LibrarySource } from './declare';
import { gatherEvidence, levelOf, wantsOf } from './evidence';
import {
	filesOf,
	refusalOf,
	resolveSource,
	sriOf,
	verify,
	type ResolvedLibrary,
	type SourceContext
} from './sources';

/** Largest single file an installed library may hold. */
export const LIBRARY_FILE_BYTES = 8 * 1024 * 1024;
/** Largest JSON file list of one installed library. */
export const LIBRARY_LIST_BYTES = 2 * 1024 * 1024;

export interface PrepareLibrariesOptions {
	host: Pick<Host, 'fetch' | 'blobs'>;
	/** The tree as it stands. A file already present is never replaced. */
	entries: readonly TreeEntry[];
	/** Reads one file of the tree. Used for `*.libraries.yml` and `composer.libraries.json`. */
	read(path: string): Promise<Uint8Array>;
	/** Tree directory the libraries go in. Default `libraries`. */
	libraries?: string;
	/** Libraries to place whether or not a file names them. Each overrides a composer declaration of the same name. */
	declared?: readonly LibraryDeclaration[];
	/** Optional libraries to place too. Required ones are placed without naming. */
	include?: readonly string[];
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
 * Places the frontend libraries a tree needs. A required library is one a wanting module the tree
 * enables wants, or any wanting module when the tree shows no enablement. An optional one is placed
 * only when it is declared, named in `include`, or the caller lists it. Each library placed is
 * fetched from its declaration, pinned, checked against any digest, and written as tree entries. A
 * library that cannot be fetched becomes a warning that names the missing file.
 */
export async function prepareLibraries(options: PrepareLibrariesOptions): Promise<LibraryResult> {
	const root = options.libraries ?? 'libraries';
	assertSafePath(root);
	const meter = new BudgetMeter(options.budget ?? defaultBudget('economy'));
	const present = new Set(options.entries.map((entry) => entry.path));
	const evidence = await gatherEvidence(options.entries, options.read);
	const discovery = evidence.discovery;
	const explicit = new Map((options.declared ?? []).map((d) => [d.name, d] as const));
	const include = new Set(options.include ?? []);
	const sources = new Map(
		[...discovery.declared, ...(options.declared ?? [])].map((d) => [d.name, d] as const)
	);
	const ctx: SourceContext = {
		host: options.host,
		meter,
		allowRemote: options.allowRemote ?? publicHttpsRemote,
		...(options.signal ? { signal: options.signal } : {})
	};
	const entries: TreeEntry[] = [];
	const added: LibraryAdded[] = [];
	const warnings: LibraryWarning[] = [...discovery.warnings];

	for (const name of new Set([...discovery.needed.keys(), ...explicit.keys(), ...include])) {
		assertLibraryName(name);
		const automatic =
			explicit.has(name) ||
			include.has(name) ||
			levelOf(wantsOf(name, evidence)) === 'required';
		if (!automatic) continue;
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

		let resolved: ResolvedLibrary;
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

/**
 * A library the caller chose, from a listing or on its own. A listed `source` is fetched and
 * checked against its digest. Without one, `npm` names an exact `name@version` to install, and
 * `upload` is archive bytes checked against the SRI the caller gives.
 */
export interface ChosenLibrary {
	name: string;
	source?: LibrarySource | null;
	npm?: string;
	upload?: { bytes: Uint8Array; integrity: string };
}

export interface InstallLibrariesOptions {
	host: Pick<Host, 'fetch' | 'blobs'>;
	items: readonly ChosenLibrary[];
	/** Tree directory the libraries go in, which the package mounts use. Default `libraries`. */
	libraries?: string;
	budget?: Budget;
	allowRemote?: (url: URL) => boolean;
	signal?: AbortSignal;
	/** Receives progress, on the same `fetch` events an install emits. */
	onEvent?: (event: BuildEvent) => void;
	/** Overrides the per-library limits, for tests. Defaults: {@link LIBRARY_FILE_BYTES}, {@link LIBRARY_LIST_BYTES}. */
	limits?: { fileBytes?: number; listBytes?: number };
}

/** The outcome of one chosen library. `unavailable` carries the reason. */
export interface LibraryInstall {
	name: string;
	status: 'installed' | 'unavailable';
	reason?: string;
	where: string;
	version?: string;
	provenance?: Provenance;
	/** SRI of each body fetched. */
	artifacts?: string[];
	fileCount: number;
	bytes: number;
	largestFileBytes: number;
}

export interface LibraryInstallResult {
	/** One package per installed library, in the shape a delivery takes. */
	packages: ListedPackage[];
	results: LibraryInstall[];
}

/**
 * Fetches and checks the chosen libraries, one at a time, and returns each as a delivery package.
 * It needs no tree: the chosen items carry what they need. One failing item does not stop the rest.
 * Only npm sources and uploads are fetched; a URL, a commit or a digest-less source is refused.
 */
export async function installLibraries(
	options: InstallLibrariesOptions
): Promise<LibraryInstallResult> {
	const root = options.libraries ?? 'libraries';
	assertSafePath(root);
	const ctx: SourceContext = {
		host: options.host,
		meter: new BudgetMeter(options.budget ?? defaultBudget('economy')),
		allowRemote: options.allowRemote ?? publicHttpsRemote,
		...(options.signal ? { signal: options.signal } : {})
	};
	const events = createEventSink(options.onEvent);
	const limits = {
		fileBytes: options.limits?.fileBytes ?? LIBRARY_FILE_BYTES,
		listBytes: options.limits?.listBytes ?? LIBRARY_LIST_BYTES
	};
	const packages: ListedPackage[] = [];
	const results: LibraryInstall[] = [];
	const total = options.items.length;
	for (const [index, item] of options.items.entries()) {
		events.emit({
			task: 'libraries',
			stage: 'fetch',
			severity: 'info',
			message: `fetching ${item.name}`,
			step: { done: index, total },
			progress: index / Math.max(total, 1)
		});
		const bar = (done: number, total?: number) =>
			events.emit({
				task: 'libraries',
				stage: 'fetch',
				severity: 'debug',
				message: `${item.name}: ${total === undefined ? 'fetching' : `${done} files`}`,
				sub: {
					key: `library:${item.name}`,
					label: item.name,
					done,
					...(total === undefined ? {} : { total }),
					unit: 'files'
				}
			});
		bar(0);
		const outcome = await installOne(item, { root, ctx, blobs: options.host.blobs, limits });
		const files = outcome.package?.entries.length ?? 0;
		bar(files, files);
		results.push(outcome.result);
		if (outcome.package) packages.push(outcome.package);
	}
	events.emit({
		task: 'libraries',
		stage: 'fetch',
		severity: 'info',
		message: `${packages.length} of ${total} libraries installed`,
		step: { done: total, total },
		progress: 1
	});
	events.flush();
	return { packages, results };
}

interface InstallContext {
	root: string;
	ctx: SourceContext;
	blobs: BlobStore;
	limits: { fileBytes: number; listBytes: number };
}

async function installOne(
	item: ChosenLibrary,
	c: InstallContext
): Promise<{ result: LibraryInstall; package?: ListedPackage }> {
	const where = `${c.root}/${item.name}`;
	const unavailable = (reason: string) => ({
		result: {
			name: item.name,
			status: 'unavailable' as const,
			reason,
			where,
			fileCount: 0,
			bytes: 0,
			largestFileBytes: 0
		}
	});
	try {
		assertLibraryName(item.name);
		const fetched = await fetchChosen(item, c.ctx);
		for (const file of fetched.files) {
			assertSafePath(file.path);
			if (file.bytes.byteLength > c.limits.fileBytes) {
				return unavailable(
					`${file.path} is ${file.bytes.byteLength} bytes, over the ${c.limits.fileBytes}-byte file limit`
				);
			}
		}
		const entries: DeliveryEntry[] = [];
		for (const file of fetched.files) {
			const digest = await putBytes(c.blobs, file.bytes);
			entries.push({ path: `${where}/${file.path}`, digest, size: file.bytes.byteLength });
		}
		const listBytes = new TextEncoder().encode(JSON.stringify(entries)).byteLength;
		if (listBytes > c.limits.listBytes) {
			return unavailable(
				`the file list is ${listBytes} bytes, over the ${c.limits.listBytes}-byte limit`
			);
		}
		const sizes = fetched.files.map((file) => file.bytes.byteLength);
		return {
			result: {
				name: item.name,
				status: 'installed',
				where,
				version: fetched.pin,
				provenance: fetched.provenance,
				artifacts: fetched.artifacts,
				fileCount: sizes.length,
				bytes: sizes.reduce((sum, size) => sum + size, 0),
				largestFileBytes: Math.max(0, ...sizes)
			},
			package: {
				name: item.name,
				version: fetched.pin,
				modifyName: item.name,
				mount: where,
				outsideWebroot: false,
				autoload: {},
				omitted: [],
				entries
			}
		};
	} catch (error) {
		if (isBuildsmithError(error)) return unavailable(error.message);
		throw error;
	}
}

async function fetchChosen(item: ChosenLibrary, ctx: SourceContext): Promise<ResolvedLibrary> {
	if (item.upload) {
		verify(item.upload.bytes, item.upload.integrity, item.name);
		const files = await filesOf(item.upload.bytes, ctx);
		if (files === undefined) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${item.name} upload is not an archive`,
				{
					stage: 'extract',
					remedy: 'upload a zip, gzip or tar archive of the library'
				}
			);
		}
		return {
			pin: item.upload.integrity,
			provenance: 'lock-digest',
			artifacts: [sriOf(item.upload.bytes)],
			files
		};
	}
	const source = item.npm !== undefined ? npmSpec(item.npm) : item.source;
	if (!source) {
		throw new BuildsmithError('Unsatisfiable', `${item.name} has no source`, {
			stage: 'resolve',
			remedy: 'supply an npm name@version or an upload'
		});
	}
	const refused = refusalOf(source);
	if (refused !== undefined) {
		throw new BuildsmithError('PolicyDenied', refused, {
			stage: 'resolve',
			remedy: 'supply an npm name@version or an upload'
		});
	}
	const resolved = await resolveSource(source, ctx);
	if (resolved.provenance === 'trust-on-first-use') {
		throw new BuildsmithError('Unsatisfiable', `${item.name} has no digest to verify`, {
			stage: 'verify',
			remedy: 'pin an exact version the registry publishes a digest for'
		});
	}
	return resolved;
}

/** Reads `name@version`, which must name an exact version. */
function npmSpec(spec: string): LibrarySource {
	const match = /^((?:@[^/@]+\/)?[^@]+)@(.+)$/.exec(spec);
	if (!match || !/^\d+\.\d+\.\d+$/.test(match[2]!)) {
		throw new BuildsmithError('Unsatisfiable', `${spec} needs an exact version`, {
			stage: 'resolve',
			remedy: 'write the package as name@1.2.3'
		});
	}
	return { kind: 'npm', package: match[1]!, version: match[2]! };
}
