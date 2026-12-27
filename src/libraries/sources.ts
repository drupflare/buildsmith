import { TarLimitError, untarStream } from '@drupflare/untarl';
import { sha1 } from '@noble/hashes/legacy.js';
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
import {
	defaultLimits,
	gunzip,
	readZipTree,
	sniffCompression,
	type ArchiveLimits
} from '../archive';
import { drain, guardedFetch } from '../composer/http';
import type { BudgetMeter } from '../core/budget';
import { BuildsmithError, isBuildsmithError } from '../core/errors';
import type { Host, Provenance } from '../core/types';
import { parseIntegrity } from '../npm/lock';
import { assertSafePath } from '../storage/manifest';
import type { LibrarySource } from './declare';

export const NPM_REGISTRY = 'https://registry.npmjs.org';
const HASHES = { sha1, sha256, sha384, sha512 } as const;

/** A file a library holds, relative to its directory. */
export interface LibraryFile {
	path: string;
	bytes: Uint8Array;
	mode: '100644' | '100755';
}

/** What a source resolved to: the identity it was pinned at, and its files. */
export interface ResolvedLibrary {
	pin: string;
	provenance: Provenance;
	/** SRI of each body fetched, in fetch order. */
	artifacts: string[];
	files: LibraryFile[];
}

export interface SourceContext {
	host: Pick<Host, 'fetch' | 'blobs'>;
	meter: BudgetMeter;
	allowRemote(url: URL): boolean;
	signal?: AbortSignal;
}

/** Fetches a library and pins it. Throws `NetworkFailure` or `Unsatisfiable` when the source cannot supply it. */
export async function resolveSource(
	source: LibrarySource,
	ctx: SourceContext
): Promise<ResolvedLibrary> {
	switch (source.kind) {
		case 'npm':
			return fromNpm(source, ctx);
		case 'jsdelivr':
			return fromJsDelivr(source, ctx);
		case 'github':
			return fromGitHub(source.repo, source.ref, source.format ?? 'tar.gz', ctx);
		case 'gist':
			return fromGist(source.id, source.revision, ctx);
		case 'url':
			return fromUrl(source, ctx);
	}
}

/** The fields of a registry version document that a library listing reads. */
export interface NpmVersion {
	version: string;
	license?: string;
	homepage?: string;
	description?: string;
	dist?: { tarball?: string; integrity?: string; unpackedSize?: number; fileCount?: number };
}

async function fromNpm(
	source: Extract<LibrarySource, { kind: 'npm' }>,
	ctx: SourceContext
): Promise<ResolvedLibrary> {
	const { package: pkg, version } = source;
	const doc = await npmVersion(ctx, pkg, version, source.registry ?? NPM_REGISTRY);
	const tarball = doc.dist?.tarball;
	if (tarball === undefined) throw unpublished(`${pkg}@${version} names no tarball`);
	const bytes = await fetchBody(ctx, tarball);
	const label = `${pkg}@${doc.version}`;
	for (const digest of [source.integrity, doc.dist?.integrity]) {
		if (digest !== undefined) verify(bytes, digest, label);
	}
	const all = await requireFiles(bytes, ctx, label);
	const files = source.files ? all.filter((file) => source.files!.includes(file.path)) : all;
	if (files.length === 0) throw unpublished(`${label} has none of the files the source names`);
	const provenance: Provenance =
		doc.dist?.integrity !== undefined
			? 'publisher-digest'
			: source.integrity !== undefined
				? 'lock-digest'
				: 'trust-on-first-use';
	return { pin: doc.version, provenance, artifacts: [sriOf(bytes)], files };
}

async function fromJsDelivr(
	source: Extract<LibrarySource, { kind: 'jsdelivr' }>,
	ctx: SourceContext
): Promise<ResolvedLibrary> {
	const { ecosystem, version, integrity } = source;
	const pkg = source.package;
	let pin: string;
	let base: string;
	if (ecosystem === 'npm') {
		pin = (await npmVersion(ctx, pkg, version, NPM_REGISTRY)).version;
		base = `https://cdn.jsdelivr.net/npm/${pkg}@${pin}`;
	} else {
		pin = await commitOf(ctx, pkg, version);
		base = `https://cdn.jsdelivr.net/gh/${pkg}@${pin}`;
	}
	const artifacts: string[] = [];
	const files: LibraryFile[] = [];
	for (const path of source.files) {
		assertSafePath(path);
		const bytes = await fetchBody(ctx, `${base}/${path}`);
		const declared = integrity?.[path];
		if (declared !== undefined) verify(bytes, declared, `${pkg}/${path}`);
		artifacts.push(sriOf(bytes));
		files.push({ path, bytes, mode: '100644' });
	}
	const declaredAll =
		source.files.length > 0 && source.files.every((p) => integrity?.[p] !== undefined);
	return {
		pin,
		provenance: declaredAll
			? 'lock-digest'
			: ecosystem === 'gh'
				? 'pinned-commit'
				: 'trust-on-first-use',
		artifacts,
		files
	};
}

async function fromGitHub(
	repo: string,
	ref: string,
	format: 'tar.gz' | 'zip',
	ctx: SourceContext
): Promise<ResolvedLibrary> {
	const pin = await commitOf(ctx, repo, ref);
	const bytes = await fetchBody(ctx, `https://codeload.github.com/${repo}/${format}/${pin}`);
	return {
		pin,
		provenance: 'pinned-commit',
		artifacts: [sriOf(bytes)],
		files: await requireFiles(bytes, ctx, `${repo}@${ref}`)
	};
}

interface GistDoc {
	history?: { version: string }[];
	files?: Record<string, { filename: string; raw_url: string }>;
}

async function fromGist(
	id: string,
	revision: string | undefined,
	ctx: SourceContext
): Promise<ResolvedLibrary> {
	const suffix = revision === undefined ? '' : `/${encodeURIComponent(revision)}`;
	const doc = await fetchJson<GistDoc>(
		ctx,
		`https://api.github.com/gists/${encodeURIComponent(id)}${suffix}`
	);
	const pin = revision ?? doc.history?.[0]?.version;
	if (pin === undefined) throw unpublished(`gist ${id} names no revision`);
	const artifacts: string[] = [];
	const files: LibraryFile[] = [];
	for (const file of Object.values(doc.files ?? {})) {
		assertSafePath(file.filename);
		const bytes = await fetchBody(ctx, file.raw_url);
		artifacts.push(sriOf(bytes));
		files.push({ path: file.filename, bytes, mode: '100644' });
	}
	return { pin, provenance: 'pinned-commit', artifacts, files };
}

async function fromUrl(
	source: Extract<LibrarySource, { kind: 'url' }>,
	ctx: SourceContext
): Promise<ResolvedLibrary> {
	const bytes = await fetchBody(ctx, source.url);
	if (source.integrity !== undefined) verify(bytes, source.integrity, source.url);
	const archive = await filesOf(bytes, ctx);
	let files: LibraryFile[];
	if (archive !== undefined) {
		files = archive;
	} else {
		if (source.path === undefined) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${source.url} is not an archive and names no path`,
				{
					stage: 'extract',
					remedy: 'name the path the file belongs at, or point at a zip, gzip or tar archive'
				}
			);
		}
		assertSafePath(source.path);
		files = [{ path: source.path, bytes, mode: '100644' }];
	}
	const pin = sriOf(bytes);
	return {
		pin,
		provenance: source.integrity !== undefined ? 'lock-digest' : 'trust-on-first-use',
		artifacts: [pin],
		files
	};
}

/** Files of an archive. A tar or gzip tar loses its top folder; a zip loses its top folder when it has one. */
export async function filesOf(
	bytes: Uint8Array,
	ctx: SourceContext
): Promise<LibraryFile[] | undefined> {
	const limits = defaultLimits(ctx.meter.budget);
	switch (sniffCompression(bytes)) {
		case 'zip': {
			const files: LibraryFile[] = [];
			for await (const file of readZipTree(bytes, limits, { strip: 'auto' })) {
				files.push({ path: file.path, bytes: file.bytes, mode: modeOf(file.mode) });
			}
			return files;
		}
		case 'gzip':
			return untar(gunzip(streamOf(bytes), { maxBytes: limits.expandedBytes }), limits);
		case 'tar':
			return untar(streamOf(bytes), limits);
		case 'none':
			return undefined;
	}
}

async function untar(
	stream: ReadableStream<Uint8Array>,
	limits: ArchiveLimits
): Promise<LibraryFile[]> {
	const files: LibraryFile[] = [];
	try {
		for await (const entry of untarStream(stream, {
			strip: 1,
			links: 'refuse',
			maxEntries: limits.entries,
			maxEntryBytes: limits.entryBytes,
			maxTotalBytes: limits.expandedBytes
		})) {
			if (entry.type !== 'file') continue;
			files.push({
				path: entry.path,
				bytes: await drain(entry.body),
				mode: modeOf(entry.mode)
			});
		}
	} catch (error) {
		throw archiveError(error);
	}
	return files;
}

async function requireFiles(
	bytes: Uint8Array,
	ctx: SourceContext,
	label: string
): Promise<LibraryFile[]> {
	const files = await filesOf(bytes, ctx);
	if (files === undefined) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`${label} is not a zip, gzip or tar archive`,
			{
				stage: 'extract',
				remedy: 'point the source at an archive of the library'
			}
		);
	}
	return files;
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
			remedy: 'use a plain tar or gzip tar of the library files',
			cause: error
		}
	);
}

/** The registry document of one version. Throws `Unsatisfiable` when the registry does not publish it. */
export async function npmVersion(
	ctx: SourceContext,
	pkg: string,
	version: string,
	registry: string
): Promise<NpmVersion> {
	return fetchJson<NpmVersion>(
		ctx,
		`${registry}/${encodeURIComponent(pkg)}/${encodeURIComponent(version)}`
	);
}

async function commitOf(ctx: SourceContext, repo: string, ref: string): Promise<string> {
	const doc = await fetchJson<{ sha?: string }>(
		ctx,
		`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(ref)}`
	);
	if (doc.sha === undefined || !/^[0-9a-f]{40}$/.test(doc.sha)) {
		throw unpublished(`${repo}@${ref} names no commit`);
	}
	return doc.sha;
}

async function fetchBody(ctx: SourceContext, url: string): Promise<Uint8Array> {
	const doc = await guardedFetch(ctx.host, url, {
		meter: ctx.meter,
		allowRemote: ctx.allowRemote,
		...(ctx.signal ? { signal: ctx.signal } : {}),
		maxBytes: ctx.meter.budget.maxTransferBytes
	});
	if (doc === null) throw unpublished(`${url} is not published`);
	return doc.bytes;
}

async function fetchJson<T>(ctx: SourceContext, url: string): Promise<T> {
	const bytes = await fetchBody(ctx, url);
	try {
		return JSON.parse(new TextDecoder().decode(bytes)) as T;
	} catch (error) {
		throw new BuildsmithError('NetworkFailure', `${url} did not return JSON`, {
			stage: 'fetch',
			remedy: 'check that the source still serves this document',
			cause: error
		});
	}
}

/**
 * Why a source is refused, or undefined when it may be fetched. Only an npm source is fetched by
 * the install: its digest is the registry's or the one the listing stored. A URL is never fetched.
 */
export function refusalOf(source: LibrarySource): string | undefined {
	switch (source.kind) {
		case 'npm':
			return undefined;
		case 'url':
			return 'a URL source is not installed; supply an npm name@version or an upload';
		case 'jsdelivr':
			return source.ecosystem === 'npm'
				? 'jsDelivr files are not installed directly; use the npm package'
				: 'pins a commit, which is not a digest to verify';
		case 'github':
		case 'gist':
			return 'pins a commit or revision, which is not a digest to verify';
	}
}

/** Checks bytes against an SRI value. Throws `IntegrityMismatch` or `UnsupportedFeature`. */
export function verify(bytes: Uint8Array, integrity: string, label: string): void {
	const sri = parseIntegrity(integrity);
	if (sri === undefined) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`${label} has an integrity value that is not sha1, sha256, sha384 or sha512`,
			{
				stage: 'verify',
				remedy: 'write the digest as sha256-<base64>'
			}
		);
	}
	const expected = `${sri.algorithm}-${sri.base64}`;
	const actual = `${sri.algorithm}-${b64(HASHES[sri.algorithm](bytes))}`;
	if (actual !== expected) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`${label} does not match its ${sri.algorithm} integrity`,
			{
				stage: 'verify',
				remedy: 'fetch the content again or fix the declared digest',
				detail: { expected, actual }
			}
		);
	}
}

/** SRI (sha256) of bytes, the form every fetched artifact is recorded in. */
export function sriOf(bytes: Uint8Array): string {
	return `sha256-${b64(sha256(bytes))}`;
}

function unpublished(message: string): BuildsmithError {
	return new BuildsmithError('Unsatisfiable', message, {
		stage: 'resolve',
		remedy: 'pin a version, ref or file the source publishes'
	});
}

const modeOf = (mode: number): LibraryFile['mode'] => ((mode & 0o111) !== 0 ? '100755' : '100644');

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}

function b64(bytes: Uint8Array): string {
	let text = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(text);
}
