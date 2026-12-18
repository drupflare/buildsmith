import { tarStream, type TarWriteEntry } from '@drupflare/untarl';
import { sha1 } from '@noble/hashes/legacy.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { gzip } from '../../src/archive/gzip';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import type { CredentialProvider, Policy } from '../../src/core/types';
import type { NpmInstallOptions, NpmInstallResult } from '../../src/npm/install';
import { lockedPackage, type NpmLockedPackage, type ParsedNpmLock } from '../../src/npm/lock';
import { createMemoryBlobStore, readBytes } from '../../src/storage/cas';

export const enc = (text: string) => new TextEncoder().encode(text);

export interface FileSpec {
	text?: string;
	bytes?: Uint8Array;
	mode?: number;
	link?: string;
}

/** A gzip tarball whose members sit under `package/` unless a path says otherwise. */
export async function tgz(
	files: Record<string, FileSpec>,
	prefix = 'package/'
): Promise<Uint8Array> {
	const entries: TarWriteEntry[] = Object.entries(files).map(([path, spec]) => {
		if (spec.link !== undefined) {
			return { path: `${prefix}${path}`, type: 'symlink', linkTarget: spec.link };
		}
		const body = spec.bytes ?? enc(spec.text ?? '');
		return { path: `${prefix}${path}`, mode: spec.mode ?? 0o644, size: body.byteLength, body };
	});
	return new Uint8Array(await new Response(gzip(tarStream(entries))).arrayBuffer());
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
export const sri512 = (bytes: Uint8Array) => `sha512-${b64(sha512(bytes))}`;
export const sri1 = (bytes: Uint8Array) => `sha1-${b64(sha1(bytes))}`;

export interface Fake {
	fetch: typeof fetch;
	hits: string[];
	headers: Headers[];
	served: Map<string, Uint8Array | string>;
	/** Requests in flight now and the most at once. */
	gauge: { now: number; max: number };
}

export function fakeHost(delayMs = 0): Fake {
	const served = new Map<string, Uint8Array | string>();
	const hits: string[] = [];
	const headers: Headers[] = [];
	const gauge = { now: 0, max: 0 };
	const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		hits.push(url);
		headers.push(new Headers(init?.headers));
		gauge.now++;
		gauge.max = Math.max(gauge.max, gauge.now);
		try {
			if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
			const item = served.get(url);
			if (item === undefined) return new Response('missing', { status: 404 });
			if (typeof item === 'string') {
				return new Response(null, { status: 302, headers: { location: item } });
			}
			return new Response(item as BodyInit, { status: 200 });
		} finally {
			gauge.now--;
		}
	};
	return { fetch: fetchFn as unknown as typeof fetch, hits, headers, served, gauge };
}

export const policyFor = (
	patches?: Policy['patches'],
	budget = defaultBudget('latency')
): Policy => ({
	lock: 'prefer',
	objective: 'latency',
	compression: { mode: 'auto' },
	trustScope: 'test',
	budget,
	...(patches ? { patches } : {})
});

export const noCredentials: CredentialProvider = { lease: async () => null };

export function installOptions(
	packages: NpmLockedPackage[],
	fake: Fake,
	overrides: Partial<NpmInstallOptions> & {
		blobs?: ReturnType<typeof createMemoryBlobStore>;
	} = {}
): NpmInstallOptions {
	const { blobs = createMemoryBlobStore(), ...rest } = overrides;
	const lock: ParsedNpmLock = {
		format: 'package-lock',
		lockfileVersion: 3,
		root: {
			dependencies: {},
			devDependencies: {},
			optionalDependencies: {},
			peerDependencies: {}
		},
		packages,
		workspaces: []
	};
	return {
		lock,
		host: { fetch: fake.fetch, blobs, credentials: noCredentials },
		meter: new BudgetMeter(defaultBudget('latency')),
		policy: policyFor(),
		target: { os: 'linux', arch: 'x64', abi: 'gnu' },
		...rest
	};
}

/** A tarball package of the lock, served by `fake` at its URL with its real sha512. */
export async function servedPackage(
	fake: Fake,
	location: string,
	version: string,
	files: Record<string, FileSpec>,
	extra: Partial<NpmLockedPackage> = {}
): Promise<NpmLockedPackage> {
	const name = location.split('node_modules/').pop()!;
	const packageName = extra.packageName ?? name;
	const bytes = await tgz(files);
	const url = `https://registry.example.com/${packageName}/-/${packageName.split('/').pop()}-${version}.tgz`;
	fake.served.set(url, bytes);
	return lockedPackage({
		location,
		name,
		packageName,
		version,
		kind: 'tarball',
		resolved: url,
		integrity: sri512(bytes),
		...extra
	});
}

export async function fileText(
	result: NpmInstallResult,
	blobs: ReturnType<typeof createMemoryBlobStore>,
	path: string
): Promise<string | undefined> {
	const entry = result.manifest.entries.find((e) => e.path === path);
	if (!entry?.digest) return undefined;
	const bytes = await readBytes(blobs, entry.digest);
	return bytes ? new TextDecoder().decode(bytes) : undefined;
}

export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error('expected the call to reject');
}

export const codeOf = (error: unknown) => (isBuildsmithError(error) ? error.code : undefined);
