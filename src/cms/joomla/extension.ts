import { untarStream } from '@drupflare/untarl';
import { gunzip, sniffCompression } from '../../archive/gzip';
import { defaultLimits, readZipTree, type ArchiveLimits } from '../../archive/index';
import { stripTopDirectory } from '../../archive/zip';
import { drain, guardedFetch } from '../../composer/http';
import { installLock } from '../../composer/install';
import { readJsonLoose } from '../../composer/json';
import { parseLock } from '../../composer/lock';
import { defaultBudget, type BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import { digestOf } from '../../core/hash';
import type { Host, Policy } from '../../core/types';
import { fetchTree } from '../../git/fetch';
import { publicHttpsRemote } from '../../git/transport/http';
import { readBytes } from '../../storage/cas';
import { assertSafePath } from '../../storage/manifest';
import { parseJoomlaManifest, parseUpdateFeed, pickUpdate, type JoomlaManifest } from './manifest';

const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const LOCK_POLICY: Policy = {
	lock: 'frozen',
	objective: 'latency',
	compression: { mode: 'auto' },
	trustScope: 'buildsmith-extension',
	budget: defaultBudget('latency')
};

/** Where an extension package comes from. */
export type ExtensionSource =
	| { kind: 'archive'; url: string; sha256?: string }
	/** An update server feed. The newest release for the Joomla major is downloaded. */
	| { kind: 'update'; url: string }
	/** Files the host has already read from a local directory, with paths relative to it. */
	| { kind: 'directory'; files: readonly { path: string; bytes: Uint8Array }[] }
	| { kind: 'git'; remote: string; ref: string };

/** One file of an extension package. */
export interface PackageFile {
	path: string;
	bytes: Uint8Array;
	executable: boolean;
}

/** An extension ready to install: its manifest and every file under the package root. */
export interface ExtensionPackage {
	source: ExtensionSource['kind'];
	manifest: JoomlaManifest;
	files: PackageFile[];
	/** Reports from the source and the manifest. The package still resolves when there are notes. */
	notes: string[];
}

/** Where and how far a download may go. */
export interface DownloadOptions {
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	/** Hosts a download or git remote may use. Default `publicHttpsRemote`: https, no private names. */
	allowRemote?: (url: URL) => boolean;
	/** Largest download accepted. Default 64 MiB. */
	maxBytes?: number;
	signal?: AbortSignal;
}

export interface ResolveExtensionOptions extends DownloadOptions {
	/** The Joomla major version the package must target. Used to pick an update. */
	major: number;
	limits?: ArchiveLimits;
}

const MANIFEST_ROOTS = ['extension', 'install', 'mosinstall'];

/**
 * Resolves an extension source to a package. Archives and update downloads are checked against
 * their digest when one is pinned; a download with no pin is noted in the package. Archive layout
 * is read with the single top folder stripped, as Joomla's own unpacking does.
 *
 * @throws {BuildsmithError} `IntegrityMismatch` on a digest mismatch, `Unsatisfiable` when the
 *   source holds no extension manifest or no release for the Joomla major, `NetworkFailure` on a
 *   failed download, and the archive or XML error when either is refused.
 */
export async function resolveExtension(
	source: ExtensionSource,
	options: ResolveExtensionOptions
): Promise<ExtensionPackage> {
	const limits = options.limits ?? defaultLimits(defaultBudget());
	const notes: string[] = [];
	let files: PackageFile[];
	if (source.kind === 'archive') {
		const bytes = await download(source.url, source.sha256, options);
		if (source.sha256 === undefined) notes.push(`${source.url} is not pinned by a digest`);
		files = await unpack(bytes, limits);
	} else if (source.kind === 'update') {
		const feed = await download(source.url, undefined, options);
		const entry = pickUpdate(parseUpdateFeed(new TextDecoder().decode(feed)), options.major);
		if (entry === undefined) {
			throw new BuildsmithError(
				'Unsatisfiable',
				`the update feed at ${source.url} has no release for Joomla ${options.major}`,
				{ stage: 'resolve', remedy: 'choose a package that targets this Joomla major' }
			);
		}
		notes.push(`the update feed pins no digest for ${entry.version}`);
		files = await unpack(await download(entry.url, undefined, options), limits);
	} else if (source.kind === 'directory') {
		files = source.files.map((f) => ({ path: f.path, bytes: f.bytes, executable: false }));
	} else {
		const fetched = await fetchTree({
			remote: source.remote,
			ref: source.ref,
			host: options.host,
			meter: options.meter,
			allowRemote: options.allowRemote ?? publicHttpsRemote,
			signal: options.signal
		});
		files = [];
		for (const entry of fetched.manifest.entries) {
			if (entry.mode === '160000' || entry.mode === '120000' || entry.digest === undefined) {
				continue;
			}
			const bytes = await readBytes(options.host.blobs, entry.digest);
			if (bytes === null) {
				throw new BuildsmithError(
					'IntegrityMismatch',
					`${entry.path} is not in the store`,
					{
						stage: 'fetch'
					}
				);
			}
			files.push({ path: entry.path, bytes, executable: entry.mode === '100755' });
		}
	}
	for (const file of files) assertSafePath(file.path);
	files = await withVendor(files, options);
	const { manifest, notes: manifestNotes } = findManifest(files);
	return { source: source.kind, manifest, files, notes: [...notes, ...manifestNotes] };
}

/**
 * Fills `vendor/` for each composer.lock in the package whose folder has no vendor/ beside it, as
 * a Composer install would. Components ship their own lock in a subfolder, so every lock counts.
 * No scripts or plugins run; symlinks in the install (bin links) are dropped.
 *
 * @throws {BuildsmithError} the composer install's errors, for a package that cannot be fetched
 *   or whose digest does not match.
 */
async function withVendor(
	files: PackageFile[],
	options: ResolveExtensionOptions
): Promise<PackageFile[]> {
	let out = files;
	for (const lock of files) {
		if (!lock.path.endsWith('composer.lock') || lock.path.includes('vendor/')) continue;
		const dir = lock.path.slice(0, lock.path.length - 'composer.lock'.length);
		const json = files.find((f) => f.path === `${dir}composer.json`);
		if (!json || out.some((f) => f.path.startsWith(`${dir}vendor/`))) continue;
		const composerJson = readJsonLoose(new TextDecoder().decode(json.bytes), 'composer.json');
		const { manifest } = await installLock({
			lock: parseLock(new TextDecoder().decode(lock.bytes)),
			composerJson: composerJson.value as Record<string, unknown>,
			host: options.host,
			meter: options.meter,
			policy: LOCK_POLICY,
			allowRemote: options.allowRemote,
			signal: options.signal
		});
		const vendor: PackageFile[] = [];
		for (const entry of manifest.entries) {
			if (entry.mode === '120000' || entry.mode === '160000' || entry.digest === undefined) {
				continue;
			}
			const bytes = await readBytes(options.host.blobs, entry.digest);
			if (bytes === null) {
				throw new BuildsmithError(
					'IntegrityMismatch',
					`${entry.path} is not in the store`,
					{ stage: 'fetch' }
				);
			}
			const executable = entry.mode === '100755';
			vendor.push({ path: `${dir}${entry.path}`, bytes, executable });
		}
		out = [...out, ...vendor];
	}
	return out;
}

/**
 * Downloads a URL through the guarded fetch: https only, on a host `allowRemote` accepts at every
 * redirect hop. A pinned digest is checked before the bytes are used.
 *
 * @throws {BuildsmithError} `PolicyDenied` for a refused host, `NetworkFailure` for a missing URL,
 *   `IntegrityMismatch` for a digest mismatch.
 */
export async function download(
	url: string,
	sha256: string | undefined,
	options: DownloadOptions
): Promise<Uint8Array> {
	const document = await guardedFetch(options.host, url, {
		meter: options.meter,
		allowRemote: options.allowRemote ?? publicHttpsRemote,
		maxBytes: options.maxBytes ?? MAX_DOWNLOAD_BYTES,
		signal: options.signal
	});
	if (document === null) {
		throw new BuildsmithError('NetworkFailure', `${url} is not there`, {
			stage: 'fetch',
			remedy: 'check the URL in the manifest or the update feed'
		});
	}
	const bytes = document.bytes;
	if (sha256 !== undefined && digestOf('sha256', bytes) !== `sha256:${sha256}`) {
		throw new BuildsmithError('IntegrityMismatch', `${url} does not match its pinned digest`, {
			stage: 'verify',
			remedy: 'pin the digest of the archive the server actually serves'
		});
	}
	return bytes;
}

/**
 * Reads a ZIP or a gzipped tar into files. The one top folder is stripped, as Joomla's own
 * unpacking does. Links in a tar are refused.
 *
 * @throws {BuildsmithError} `UnsupportedFeature` when the bytes are neither a ZIP nor a gzipped tar.
 */
export async function unpack(bytes: Uint8Array, limits: ArchiveLimits): Promise<PackageFile[]> {
	const kind = sniffCompression(bytes.subarray(0, 512));
	if (kind === 'zip') {
		const files: PackageFile[] = [];
		for await (const file of readZipTree(bytes, limits, { strip: 'auto' })) {
			files.push({
				path: file.path,
				bytes: file.bytes,
				executable: (file.mode & 0o111) !== 0
			});
		}
		return files;
	}
	if (kind !== 'gzip') {
		throw new BuildsmithError(
			'UnsupportedFeature',
			'the download is neither a ZIP nor a gzipped tar',
			{
				stage: 'extract',
				remedy: 'point the source at a ZIP or a .tar.gz package'
			}
		);
	}
	const stored = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
	const files: PackageFile[] = [];
	for await (const entry of untarStream(gunzip(stored, { maxBytes: limits.expandedBytes }), {
		links: 'refuse',
		maxEntries: limits.entries,
		maxEntryBytes: limits.entryBytes,
		maxTotalBytes: limits.expandedBytes
	})) {
		const data = await drain(entry.body);
		if (entry.type === 'file') {
			files.push({ path: entry.path, bytes: data, executable: (entry.mode & 0o111) !== 0 });
		}
	}
	const top = stripTopDirectory(files.map((f) => ({ path: f.path, isDir: false })));
	if (top === undefined) return files;
	return files.map((f) => ({ ...f, path: f.path.slice(top.length + 1) }));
}

/** The first root-level XML file that parses as an extension manifest. */
function findManifest(files: readonly PackageFile[]): {
	manifest: JoomlaManifest;
	notes: string[];
} {
	let reason = 'the package has no XML file at its root';
	for (const file of files) {
		if (file.path.includes('/') || !file.path.endsWith('.xml')) continue;
		try {
			const manifest = parseJoomlaManifest(new TextDecoder().decode(file.bytes));
			if (MANIFEST_ROOTS.includes(manifest.root)) {
				return { manifest, notes: manifest.notes.map((n) => `${file.path}: ${n}`) };
			}
		} catch (error) {
			if (error instanceof BuildsmithError) reason = `${file.path}: ${error.message}`;
			else throw error;
		}
	}
	throw new BuildsmithError('Unsatisfiable', `no extension manifest found: ${reason}`, {
		stage: 'inspect',
		remedy: 'put the manifest XML at the package root'
	});
}
