import { guardedFetch, type CachedDocument, type DocumentCache } from '../composer/http';
import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import type { Host } from '../core/types';
import { publicHttpsRemote } from '../git/transport/http';

/** The default registry. */
export const NPM_REGISTRY = 'https://registry.npmjs.org';

const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const ABBREVIATED = 'application/vnd.npm.install-v1+json';
const DOCUMENT_CAP = 16 * 1024 * 1024;

/**
 * Returns the npm registry URL for a package, including scoped packages.
 *
 * @param name - npm package name.
 * @param registry - Registry base URL. Default `https://registry.npmjs.org`.
 * @returns The npm registry metadata URL.
 * @throws {TypeError} If the name contains unsupported characters.
 * @since 1.0.0
 */
export function npmMetadataUrl(name: string, registry: string = NPM_REGISTRY): string {
	if (!NAME.test(name) || name.length > 214) throw new TypeError('Invalid npm package name');
	return `${registry.replace(/\/+$/, '')}/${encodeURIComponent(name)}`;
}

/** Where a package comes from. `npmrc` is an `.npmrc` already read into a map by the caller. */
export interface NpmRegistryConfig {
	/** Default registry. Falls back to the `registry` key of `npmrc`, then npmjs.org. */
	registry?: string;
	/** Keys `registry` and `@scope:registry` set registries; every other key is ignored. */
	npmrc?: Readonly<Record<string, string>>;
}

/** The registry base URL that serves a package, honoring a `@scope:registry` entry. */
export function registryFor(name: string, config: NpmRegistryConfig = {}): string {
	const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')) : undefined;
	const scoped = scope === undefined ? undefined : config.npmrc?.[`${scope}:registry`];
	return scoped ?? config.registry ?? config.npmrc?.registry ?? NPM_REGISTRY;
}

/**
 * Wraps a host's `fetch` so each request asks `credentials.lease` for its own host and sends the
 * lease as an `authorization` header. A redirect to another host asks again, so one host's lease
 * never goes to another. The lease value is never logged or returned.
 */
export function leasedFetch(host: Pick<Host, 'fetch' | 'credentials'>): typeof fetch {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
		const lease = await host.credentials.lease({ host: url.host, purpose: 'read' });
		if (!lease) return host.fetch(input as string, init);
		const headers = new Headers(init?.headers);
		headers.set(
			'authorization',
			lease.scheme === 'bearer' ? `Bearer ${lease.value}` : `Basic ${btoa(lease.value)}`
		);
		return host.fetch(input as string, { ...init, headers });
	}) as typeof fetch;
}

/** One version of a package, from the abbreviated metadata. */
export interface NpmVersion {
	version: string;
	dependencies: Record<string, string>;
	optionalDependencies: Record<string, string>;
	peerDependencies: Record<string, string>;
	/** Names in `peerDependencies` marked optional. */
	optionalPeers: string[];
	os: string[];
	cpu: string[];
	libc: string[];
	bin: Record<string, string>;
	hasInstallScript: boolean;
	deprecated?: string;
	tarball: string;
	/** Subresource Integrity string, or a `sha1-` string made from the legacy `shasum`. */
	integrity?: string;
}

/** The abbreviated metadata of a package. */
export interface NpmPackument {
	name: string;
	distTags: Record<string, string>;
	versions: Record<string, NpmVersion>;
}

/** Reads packages from a registry. */
export interface NpmRegistry {
	/** The package's metadata, or null when the registry has none. Each name is fetched once. */
	packument(name: string, signal?: AbortSignal): Promise<NpmPackument | null>;
}

/** Options for {@link npmRegistry}. */
export interface NpmRegistryOptions extends NpmRegistryConfig {
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	/** Decides which hosts a request may use. Default `publicHttpsRemote`. */
	allowRemote?: (url: URL) => boolean;
	/** Bodies and validators by URL, shared to reuse them. */
	cache?: DocumentCache;
	/** Largest metadata document accepted, in bytes. Default 16 MiB. */
	maxDocumentBytes?: number;
}

/**
 * Fetches abbreviated package metadata (`application/vnd.npm.install-v1+json`). Requests go through
 * the guarded fetch, so each hop must pass `allowRemote`, the body is capped and counted on the
 * meter, and a stored copy is revalidated with a conditional request. A scope can name its own
 * registry in `npmrc`; credentials come only from `host.credentials.lease`. Throws `PolicyDenied`
 * for a refused host, `NetworkFailure` for a failed or malformed answer, and `BudgetExhausted` past
 * a limit.
 */
export function npmRegistry(options: NpmRegistryOptions): NpmRegistry {
	const { meter } = options;
	const host = {
		fetch: leasedFetch(options.host),
		blobs: options.host.blobs
	};
	const allowRemote = options.allowRemote ?? publicHttpsRemote;
	const cache = options.cache ?? new Map<string, CachedDocument>();
	const maxBytes = options.maxDocumentBytes ?? DOCUMENT_CAP;
	const memo = new Map<string, Promise<NpmPackument | null>>();

	const load = async (name: string, signal?: AbortSignal): Promise<NpmPackument | null> => {
		const url = npmMetadataUrl(name, registryFor(name, options));
		const doc = await guardedFetch(host, url, {
			meter,
			allowRemote,
			maxBytes,
			cache,
			accept: ABBREVIATED,
			...(signal ? { signal } : {})
		});
		return doc ? packumentOf(doc.bytes, name) : null;
	};

	return {
		packument(name, signal) {
			let pending = memo.get(name);
			if (!pending) {
				pending = load(name, signal);
				memo.set(name, pending);
				pending.catch(() => memo.delete(name));
			}
			return pending;
		}
	};
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

function malformed(message: string): BuildsmithError {
	return new BuildsmithError('NetworkFailure', message, {
		stage: 'resolve',
		remedy: 'check that the registry serves npm metadata'
	});
}

function strings(value: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (!isObject(value)) return out;
	for (const [key, item] of Object.entries(value)) if (typeof item === 'string') out[key] = item;
	return out;
}

function list(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function packumentOf(bytes: Uint8Array, name: string): NpmPackument {
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bytes));
	} catch (cause) {
		throw new BuildsmithError('NetworkFailure', `metadata for ${name} is not JSON`, {
			stage: 'resolve',
			remedy: 'check that the registry serves npm metadata',
			cause
		});
	}
	if (!isObject(parsed) || !isObject(parsed.versions)) {
		throw malformed(`metadata for ${name} has no versions`);
	}
	const versions: Record<string, NpmVersion> = {};
	for (const [version, raw] of Object.entries(parsed.versions)) {
		if (!isObject(raw)) throw malformed(`${name}@${version} is not an object`);
		const dist = isObject(raw.dist) ? raw.dist : {};
		if (typeof dist.tarball !== 'string') throw malformed(`${name}@${version} has no tarball`);
		const meta = isObject(raw.peerDependenciesMeta) ? raw.peerDependenciesMeta : {};
		const shasum = typeof dist.shasum === 'string' ? /^[0-9a-f]{40}$/i.exec(dist.shasum) : null;
		const integrity =
			typeof dist.integrity === 'string'
				? dist.integrity
				: shasum
					? `sha1-${hexToBase64(shasum[0])}`
					: undefined;
		const bin = isObject(raw.bin)
			? strings(raw.bin)
			: typeof raw.bin === 'string'
				? { [name.split('/').pop() ?? name]: raw.bin }
				: {};
		versions[version] = {
			version,
			dependencies: strings(raw.dependencies),
			optionalDependencies: strings(raw.optionalDependencies),
			peerDependencies: strings(raw.peerDependencies),
			optionalPeers: Object.entries(meta)
				.filter(([, value]) => isObject(value) && value.optional === true)
				.map(([peer]) => peer),
			os: list(raw.os),
			cpu: list(raw.cpu),
			libc: list(raw.libc),
			bin,
			hasInstallScript: raw.hasInstallScript === true,
			...(typeof raw.deprecated === 'string' ? { deprecated: raw.deprecated } : {}),
			tarball: dist.tarball,
			...(integrity ? { integrity } : {})
		};
	}
	return { name, distTags: strings(parsed['dist-tags']), versions };
}

/** Base64 of a hex string's bytes, for turning a legacy `shasum` into an SRI value. */
function hexToBase64(hex: string): string {
	let binary = '';
	for (let i = 0; i < hex.length; i += 2)
		binary += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
	return btoa(binary);
}
