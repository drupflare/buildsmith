import { defaultLimits, readZipTree } from '../../archive';
import { guardedFetch } from '../../composer/http';
import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import { digestOf, parseDigest, type Digest } from '../../core/hash';
import type { Host, Provenance } from '../../core/types';
import { fetchTree } from '../../git/fetch';
import { publicHttpsRemote } from '../../git/transport/http';
import { readBytes } from '../../storage/cas';
import { assertSafePath } from '../../storage/manifest';
import { compareVersions, parseVersion } from '../../utils/version';

export type WordPressPackageType = 'plugin' | 'theme';

/** A file of a package, relative to the package folder. */
export interface WordPressFile {
	path: string;
	bytes: Uint8Array;
	mode: '100644' | '100755';
}

/**
 * Where a plugin or theme comes from. `wporg` names a WordPress.org slug, with a version to pin or
 * the latest one it publishes. `url` is an archive at any https address. `local` is files the host
 * has already read. `git` is a repository whose root is the package folder.
 */
export type WordPressSource =
	| {
			from: 'wporg';
			type: WordPressPackageType;
			slug: string;
			version?: string;
			digest?: Digest;
	  }
	| { from: 'url'; type: WordPressPackageType; slug: string; url: string; digest?: Digest }
	| { from: 'local'; type: WordPressPackageType; slug: string; files: WordPressFile[] }
	| {
			from: 'git';
			type: WordPressPackageType;
			slug: string;
			remote: string;
			ref: string;
	  };

/** A resolved plugin or theme, with its headers read and its files in hand. */
export interface WordPressPackage {
	type: WordPressPackageType;
	slug: string;
	version: string;
	/** The digest of the archive, or the commit of a git source. */
	pin?: string;
	provenance: Provenance;
	/** The main file, relative to the package folder: the one whose header names the package. */
	main: string;
	files: WordPressFile[];
	requires: { php?: string; wordpress?: string; plugins: string[] };
}

/** What the resolver reaches the network through. */
export interface WordPressFetchContext {
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	allowRemote: (url: URL) => boolean;
	signal?: AbortSignal;
}

const SLUG = /^[a-z0-9][a-z0-9-]*$/;

/** A WordPress.org extension archive at a pinned version. */
export function wordpressArchiveUrl(
	kind: WordPressPackageType,
	slug: string,
	version: string
): string {
	if (
		(kind !== 'plugin' && kind !== 'theme') ||
		!SLUG.test(slug) ||
		!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version) ||
		version.includes('..')
	)
		throw new TypeError('Invalid WordPress package');
	return `https://downloads.wordpress.org/${kind}/${slug}.${version}.zip`;
}

/** A WordPress core release: its version, the tarball it comes in, and that tarball's digest. */
export interface WordPressCore {
	version: string;
	tarball: string;
	/** Without one the tarball is trusted on first use. */
	digest?: Digest;
}

/**
 * The core release the worker pins (`config/wordpress.lock.json` in the worker): tag 7.1.4 at the
 * commit below, served as a GitHub source tarball. The tarball's top folder is stripped on read.
 */
export const WORDPRESS_CORE: WordPressCore = {
	version: '7.1.4',
	tarball:
		'https://codeload.github.com/WordPress/WordPress/tar.gz/db96f5eaa77a8d3e8eec8923a518fa2326f0d46a',
	digest: 'sha256:050814351b0dd7c57a6753e1f02d56774349cfcaa55dc5164583f67b316d705c'
};

/**
 * The SQLite drop-in the worker pins in `config/wp-plugins.yml`. Its `db.copy` becomes
 * `wp-content/db.php`.
 */
export const SQLITE_DROPIN: WordPressSource = {
	from: 'wporg',
	type: 'plugin',
	slug: 'sqlite-database-integration',
	version: '3.1.3',
	digest: 'sha256:f6ce35e8419d0b9326221a907627d905e25c2a5ba2afc86492811f14c851efe0'
};

/** The WordPress.org document that names a slug's latest version. */
export function wordpressMetadataUrl(kind: WordPressPackageType, slug: string): string {
	if (!SLUG.test(slug)) throw new TypeError('Invalid WordPress package');
	if (kind === 'plugin') return `https://api.wordpress.org/plugins/info/1.0/${slug}.json`;
	const url = new URL('https://api.wordpress.org/themes/info/1.2/');
	url.searchParams.set('action', 'theme_information');
	url.searchParams.set('request[slug]', slug);
	return url.toString();
}

/** One header of a plugin or theme main file, read from its first 8 KiB. */
export function readHeader(source: string, name: string): string | undefined {
	const head = source.slice(0, 8192);
	const found = new RegExp(`^[ \\t/*#@]*${name}:[ \\t]*(.+)$`, 'mi').exec(head);
	return found?.[1]?.replace(/\s*(\*\/|\?>).*$/, '').trim();
}

export function assertSlug(slug: string): void {
	if (!SLUG.test(slug)) {
		throw new BuildsmithError('PolicyDenied', `${slug} is not a WordPress slug`, {
			stage: 'plan',
			remedy: 'use the lowercase slug from the extension URL'
		});
	}
}

/**
 * Compares two dotted WordPress or PHP versions. Returns undefined when either is not numeric, in
 * which case no requirement can be checked.
 */
export function versionAtLeast(have: string, need: string): boolean | undefined {
	const a = parseVersion(have);
	const b = parseVersion(need);
	if (a === undefined || b === undefined) return undefined;
	return compareVersions(a, b) >= 0;
}

/** Fetches, pins and reads the headers of every source, then the plugins they require. */
export async function resolvePackages(
	sources: readonly WordPressSource[],
	catalog: Readonly<Record<string, WordPressSource>>,
	ctx: WordPressFetchContext
): Promise<WordPressPackage[]> {
	const loaded = new Map<string, WordPressPackage>();
	for (const source of sources) {
		assertSlug(source.slug);
		if (loaded.has(source.slug)) {
			throw new BuildsmithError('Conflict', `${source.slug} is named twice`, {
				stage: 'plan',
				remedy: 'name each package once'
			});
		}
		loaded.set(source.slug, await loadSource(source, ctx));
	}
	const queue = [...loaded.values()];
	for (let pkg = queue.shift(); pkg !== undefined; pkg = queue.shift()) {
		for (const dep of pkg.requires.plugins) {
			assertSlug(dep);
			if (loaded.has(dep)) continue;
			const source = catalog[dep];
			if (source === undefined || source.type !== 'plugin' || source.slug !== dep) {
				throw new BuildsmithError(
					'Unsatisfiable',
					`${pkg.slug} requires the plugin ${dep}, and no source supplies it`,
					{ stage: 'resolve', remedy: `add a catalog source for ${dep}` }
				);
			}
			const next = await loadSource(source, ctx);
			loaded.set(dep, next);
			queue.push(next);
		}
	}
	return dependencyOrder([...loaded.values()]);
}

/** Plugins a plugin requires come first. A cycle is refused. */
function dependencyOrder(packages: WordPressPackage[]): WordPressPackage[] {
	const byName = new Map(packages.map((p) => [p.slug, p]));
	const out: WordPressPackage[] = [];
	const state = new Map<string, 'visiting' | 'done'>();
	const visit = (pkg: WordPressPackage) => {
		const mark = state.get(pkg.slug);
		if (mark === 'done') return;
		if (mark === 'visiting') {
			throw new BuildsmithError('Unsatisfiable', `${pkg.slug} requires itself`, {
				stage: 'resolve',
				remedy: 'remove the Requires Plugins cycle'
			});
		}
		state.set(pkg.slug, 'visiting');
		for (const dep of pkg.requires.plugins) {
			const next = byName.get(dep);
			if (next !== undefined) visit(next);
		}
		state.set(pkg.slug, 'done');
		out.push(pkg);
	};
	for (const pkg of packages) visit(pkg);
	return out;
}

async function loadSource(
	source: WordPressSource,
	ctx: WordPressFetchContext
): Promise<WordPressPackage> {
	switch (source.from) {
		case 'wporg': {
			const version = source.version ?? (await latestVersion(source.type, source.slug, ctx));
			const url = wordpressArchiveUrl(source.type, source.slug, version);
			const bytes = await fetchBytes(ctx, url);
			verifyDigest(bytes, source.digest, url);
			return packageOf(source, version, await readArchive(bytes, ctx), source.digest);
		}
		case 'url': {
			const bytes = await fetchBytes(ctx, source.url);
			verifyDigest(bytes, source.digest, source.url);
			return packageOf(source, undefined, await readArchive(bytes, ctx), source.digest);
		}
		case 'local':
			return packageOf(source, undefined, source.files);
		case 'git': {
			const tree = await fetchTree({
				remote: source.remote,
				ref: source.ref,
				host: ctx.host,
				meter: ctx.meter,
				allowRemote: ctx.allowRemote,
				...(ctx.signal ? { signal: ctx.signal } : {})
			});
			const files: WordPressFile[] = [];
			for (const entry of tree.manifest.entries) {
				if (entry.mode === '120000' || entry.mode === '160000') {
					throw new BuildsmithError(
						'PolicyDenied',
						`${source.remote} holds the link or submodule ${entry.path}, which a WordPress tree does not take`,
						{
							stage: 'fetch',
							remedy: 'remove the link or submodule from the repository'
						}
					);
				}
				const bytes = entry.digest ? await readBytes(ctx.host.blobs, entry.digest) : null;
				if (bytes === null) {
					throw new BuildsmithError(
						'IntegrityMismatch',
						`${entry.path} is not in the store`,
						{
							stage: 'fetch'
						}
					);
				}
				files.push({ path: entry.path, bytes, mode: entry.mode });
			}
			return packageOf(source, undefined, files, undefined, tree.commit);
		}
	}
}

async function latestVersion(
	type: WordPressPackageType,
	slug: string,
	ctx: WordPressFetchContext
): Promise<string> {
	const url = wordpressMetadataUrl(type, slug);
	const bytes = await fetchBytes(ctx, url);
	let version: unknown;
	try {
		version = (JSON.parse(new TextDecoder().decode(bytes)) as { version?: unknown }).version;
	} catch (error) {
		throw new BuildsmithError('NetworkFailure', `${url} did not return JSON`, {
			stage: 'fetch',
			cause: error
		});
	}
	if (typeof version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version)) {
		throw new BuildsmithError('Unsatisfiable', `${slug} names no usable version`, {
			stage: 'resolve',
			remedy: 'pin a version the source publishes'
		});
	}
	return version;
}

async function fetchBytes(ctx: WordPressFetchContext, url: string): Promise<Uint8Array> {
	const doc = await guardedFetch(ctx.host, url, {
		meter: ctx.meter,
		allowRemote: ctx.allowRemote ?? publicHttpsRemote,
		...(ctx.signal ? { signal: ctx.signal } : {}),
		maxBytes: ctx.meter.budget.maxTransferBytes
	});
	if (doc === null) {
		throw new BuildsmithError('Unsatisfiable', `${url} is not published`, {
			stage: 'resolve',
			remedy: 'pin a version the source publishes'
		});
	}
	return doc.bytes;
}

export function verifyDigest(bytes: Uint8Array, digest: Digest | undefined, url: string): void {
	if (digest === undefined) return;
	const { algorithm } = parseDigest(digest);
	const actual = digestOf(algorithm, bytes);
	if (actual !== digest) {
		throw new BuildsmithError('IntegrityMismatch', `${url} does not match its pinned digest`, {
			stage: 'verify',
			remedy: 'fetch the archive again or update the pin',
			detail: { expected: digest, actual }
		});
	}
}

async function readArchive(
	bytes: Uint8Array,
	ctx: WordPressFetchContext
): Promise<WordPressFile[]> {
	const files: WordPressFile[] = [];
	for await (const file of readZipTree(bytes, defaultLimits(ctx.meter.budget), {
		strip: 'auto'
	})) {
		files.push({
			path: file.path,
			bytes: file.bytes,
			mode: (file.mode & 0o111) !== 0 ? '100755' : '100644'
		});
	}
	return files;
}

function packageOf(
	source: WordPressSource,
	version: string | undefined,
	files: WordPressFile[],
	digest?: Digest,
	commit?: string
): WordPressPackage {
	for (const file of files) assertSafePath(file.path);
	const main = mainFile(source.type, source.slug, files);
	const head = new TextDecoder().decode(main.bytes.subarray(0, 8192));
	const plugins = (readHeader(head, 'Requires Plugins') ?? '')
		.split(',')
		.map((s) => s.trim().toLowerCase())
		.filter((s) => s !== '');
	const pin = commit ?? digest;
	return {
		type: source.type,
		slug: source.slug,
		version: version ?? readHeader(head, 'Version') ?? 'unversioned',
		...(pin !== undefined ? { pin } : {}),
		provenance:
			commit !== undefined
				? 'pinned-commit'
				: digest !== undefined
					? 'lock-digest'
					: 'trust-on-first-use',
		main: main.path,
		files,
		requires: {
			...(readHeader(head, 'Requires PHP') ? { php: readHeader(head, 'Requires PHP') } : {}),
			...(readHeader(head, 'Requires at least')
				? { wordpress: readHeader(head, 'Requires at least') }
				: {}),
			plugins
		}
	};
}

/**
 * The file whose header names the package: the plugin file with `Plugin Name:` (the slug's own
 * file first), or the theme's `style.css`.
 */
function mainFile(type: WordPressPackageType, slug: string, files: WordPressFile[]): WordPressFile {
	const top = files.filter((f) => !f.path.includes('/'));
	if (type === 'theme') {
		const style = top.find((f) => f.path === 'style.css');
		if (
			style !== undefined &&
			readHeader(new TextDecoder().decode(style.bytes.subarray(0, 8192)), 'Theme Name') !==
				undefined
		) {
			return style;
		}
	} else {
		const candidates = top
			.filter((f) => f.path.endsWith('.php'))
			.sort((a, b) => Number(b.path === `${slug}.php`) - Number(a.path === `${slug}.php`));
		const found = candidates.find((f) =>
			/^[ \t*#@]*Plugin Name:/m.test(new TextDecoder().decode(f.bytes.subarray(0, 8192)))
		);
		if (found !== undefined) return found;
	}
	throw new BuildsmithError('UnsupportedFeature', `${slug} has no ${type} header`, {
		stage: 'extract',
		remedy:
			type === 'theme'
				? 'the theme needs a style.css with a Theme Name header'
				: 'the plugin needs a main file with a Plugin Name header'
	});
}
