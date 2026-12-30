import { tarStream, untarStream, type TarWriteEntry } from '@drupflare/untarl';
import { inflateSync } from 'fflate';
import { gunzip, gzip } from '../archive/gzip';
import { BuildsmithError } from '../core/errors';
import { sha256Hex } from '../core/hash';
import type { Framework } from '../frameworks/index';
import type { BakedFile } from './types';

/** the manifest name every payload carries */
export const PAYLOAD_NAME = 'drupflare-worker-payload';

/** the only directories a payload file may sit under */
export const PAYLOAD_ROOTS = ['assets/', '.interp/'] as const;

const MANIFEST_PATH = 'manifest.json';
const MANIFEST_VERSION = 1;

/** the expanded size a payload may reach; the cut payload is about 51 MB */
const MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const MAX_PATH_BYTES = 1024;

export const PAYLOAD_DOWNLOAD_ATTEMPTS = 3;
export const PAYLOAD_DOWNLOAD_TIMEOUT_MS = 120_000;
export const PAYLOAD_PROBE_TIMEOUT_MS = 30_000;

/** one entry of the payload plan: a file, or every file under a directory */
export interface PlanEntry {
	readonly path: string;
	readonly dir?: boolean;
	/** an optional entry may be absent from the build */
	readonly optional?: boolean;
}

/** the CMSes a payload can carry; each has its own plan */
export type PayloadCms = Framework;

/** the worker's own assets, shipped with every CMS */
const SHARED_ASSETS: readonly PlanEntry[] = [
	{ path: 'assets/robots.txt' },
	{ path: 'assets/anachron.json', optional: true },
	{ path: 'assets/bootimage', dir: true, optional: true },
	{ path: 'assets/spool-sw.js' },
	{ path: 'assets/.spool', dir: true }
];

/** what each CMS bake writes and its runtime reads: the files a payload of that CMS carries */
export const PAYLOAD_PLANS: Record<PayloadCms, readonly PlanEntry[]> = {
	drupal: [
		...SHARED_ASSETS,
		{ path: 'assets/driver.json' },
		{ path: 'assets/prefill.json' },
		{ path: 'assets/core', dir: true },
		{ path: 'assets/modules', dir: true },
		{ path: 'assets/themes', dir: true, optional: true },
		{ path: 'assets/agg', dir: true, optional: true },
		{ path: 'assets/drupal-pf/core.pf.json' },
		{ path: 'assets/drupal-pf/core.pf.bin' },
		{ path: 'assets/drupal-opc', dir: true, optional: true },
		{ path: 'assets/drupal-sql', dir: true },
		{ path: 'assets/drupal/twig-bake.json' }
	],
	wordpress: [
		...SHARED_ASSETS,
		{ path: 'assets/wordpress/driver.json' },
		{ path: 'assets/wordpress/pf/core.pf.json' },
		{ path: 'assets/wordpress/pf/core.pf.bin' },
		{ path: 'assets/wordpress/sql', dir: true },
		{ path: 'assets/wordpress-site', dir: true, optional: true }
	],
	joomla: [
		...SHARED_ASSETS,
		{ path: 'assets/joomla/driver.json' },
		{ path: 'assets/joomla/pf/core.pf.json' },
		{ path: 'assets/joomla/pf/core.pf.bin' },
		{ path: 'assets/joomla/sql', dir: true },
		{ path: 'assets/joomla-site', dir: true, optional: true }
	],
	laravel: [
		...SHARED_ASSETS,
		{ path: 'assets/laravel/pf/core.pf.json' },
		{ path: 'assets/laravel/pf/core.pf.bin' }
	],
	symfony: [
		...SHARED_ASSETS,
		{ path: 'assets/symfony/app/core.pf.json' },
		{ path: 'assets/symfony/app/core.pf.bin' }
	],
	phpbb: []
};

/**
 * The plan one payload carries for a set of CMSes: each plan's entries, one per path.
 *
 * @throws {BuildsmithError} Conflict when the list is empty.
 */
export function payloadPlanFor(cms: PayloadCms | readonly PayloadCms[]): PlanEntry[] {
	const list = typeof cms === 'string' ? [cms] : [...cms];
	if (list.length === 0) throw refuse('a payload names no CMS', 'plan');
	const unknown = list.filter((c) => !(c in PAYLOAD_PLANS));
	if (unknown.length) throw refuse(`no payload plan for ${unknown.join(', ')}`, 'plan');
	return [...new Map(list.flatMap((c) => PAYLOAD_PLANS[c]).map((e) => [e.path, e])).values()];
}

/** every path any CMS plan ships; a load owns these and writes only the ones a payload holds */
export const PAYLOAD_PLAN: readonly PlanEntry[] = [
	...new Map(
		Object.values(PAYLOAD_PLANS)
			.flat()
			.map((entry) => [entry.path, entry])
	).values()
];

/** the CDN origins payloads are read from, in order; the last two are legacy names */
export const WORKER_CDN_ORIGINS: readonly string[] = [
	'https://cdn.drupflare.com',
	'https://cdn.drupflare.app',
	'https://drupflare-cdn.gmitch215.dev',
	'https://drupflare-cdn.gmitch215.xyz'
];

/** the repository whose GitHub releases carry the same payload bytes */
export const WORKER_REPO = 'drupflare/worker';

/** the key prefix every payload lives under, apart from the backup set */
export const PAYLOAD_PREFIX = 'payloads';

export interface PayloadFile {
	path: string;
	bytes: number;
	sha256: string;
}

export interface PayloadManifest {
	name: string;
	version: number;
	release: string;
	commit: string;
	interpreter: string[];
	files: PayloadFile[];
	totals: { files: number; bytes: number };
}

/** the file a payload is named by, for one release version without its leading v */
export function payloadName(release: string): string {
	return `drupflare-worker-${release}.tar.gz`;
}

/** whether a payload path is safe to write under a checkout */
export function isSafePayloadPath(path: string): boolean {
	if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false;
	const parts = path.split('/');
	if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
	return PAYLOAD_ROOTS.some((root) => path.startsWith(root));
}

/** the tarball and digest a SHA256SUMS line names; the name is read back, not derived */
export function parseSums(text: string): { sha256: string; name: string } {
	const line = text
		.split('\n')
		.map((l) => l.trim())
		.find((l) => l !== '');
	if (line === undefined) throw refuse('SHA256SUMS is empty', 'fetch');
	const [digest, name] = line.split(/\s+/);
	if (digest === undefined || !/^[0-9a-f]{64}$/.test(digest)) {
		throw refuse(`SHA256SUMS does not open with a sha256: ${line.slice(0, 40)}`, 'fetch');
	}
	if (name === undefined || !/^[A-Za-z0-9._-]+\.tar\.gz$/.test(name)) {
		throw refuse(`SHA256SUMS names no tarball: ${line.slice(0, 80)}`, 'fetch');
	}
	return { sha256: digest, name };
}

/** the SHA256SUMS text a tarball is published with */
export function formatSums(name: string, sha256: string): string {
	return `${sha256}  ${name}\n`;
}

/** a branch name as it appears in a key; `/` would nest the key, so it is flattened to a dash */
export function devLabel(branch: string): string {
	const clean = branch
		.trim()
		.replace(/^refs\/heads\//, '')
		.replace(/[^A-Za-z0-9._/-]/g, '-')
		.replace(/\//g, '-')
		.replace(/^-+|-+$/g, '');
	return `dev-${clean === '' ? 'unknown' : clean}`;
}

/** the key prefix a released payload is published under */
export function releaseKeyBase(tag: string): string {
	return `${PAYLOAD_PREFIX}/${tag.startsWith('v') ? tag : `v${tag}`}`;
}

/** the key prefix a branch's rolling payload is published under */
export function devKeyBase(branch: string): string {
	return `${PAYLOAD_PREFIX}/${devLabel(branch)}`;
}

/** the URL a key prefix is served from, for one origin */
export function payloadBaseUrl(origin: string, keyBase: string): string {
	return `${origin.replace(/\/+$/, '')}/${keyBase}`;
}

/** which host answered: a CDN origin, the GitHub release, or a branch tip on the CDN */
export type PayloadVia = 'cdn' | 'github' | 'cdn-dev';

export interface PayloadSource {
	via: PayloadVia;
	base: string;
}

interface PayloadScope {
	/** the GitHub repository that carries the release assets */
	repo?: string;
	/** the CDN origins to try, in order */
	origins?: readonly string[];
}

/** a release, with the branch tips to fall back to; or a branch tip alone */
export type PayloadTarget =
	| (PayloadScope & { tag: string; branches?: readonly string[] })
	| (PayloadScope & { dev: string });

/** every base URL a target may answer from, in the order they are tried */
export function payloadBases(target: PayloadTarget): PayloadSource[] {
	const origins = target.origins ?? WORKER_CDN_ORIGINS;
	if ('dev' in target) {
		return origins.map((o) => ({
			via: 'cdn-dev',
			base: payloadBaseUrl(o, devKeyBase(target.dev))
		}));
	}
	const tag = target.tag.startsWith('v') ? target.tag : `v${target.tag}`;
	const repo = target.repo ?? WORKER_REPO;
	const bases: PayloadSource[] = origins.map((o) => ({
		via: 'cdn',
		base: payloadBaseUrl(o, releaseKeyBase(tag))
	}));
	bases.push({ via: 'github', base: `https://github.com/${repo}/releases/download/${tag}` });
	for (const branch of new Set(target.branches ?? ['master'])) {
		for (const o of origins) {
			bases.push({ via: 'cdn-dev', base: payloadBaseUrl(o, devKeyBase(branch)) });
		}
	}
	return bases;
}

/** the first base whose SHA256SUMS the probe reaches, or undefined when none answers */
export async function resolvePayloadSource(
	target: PayloadTarget,
	probe: (url: string) => Promise<boolean>
): Promise<PayloadSource | undefined> {
	for (const source of payloadBases(target)) {
		if (await probe(`${source.base}/SHA256SUMS`)) return source;
	}
	return undefined;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface PayloadFetchOptions {
	/** the transport; defaults to the global fetch */
	fetch?: FetchLike;
	/** receives one progress or retry line at a time */
	log?: (line: string) => void;
}

/** the files and manifest of a payload that has been checked against its own manifest */
export interface OpenedPayload {
	manifest: PayloadManifest;
	files: BakedFile[];
}

/**
 * Finds a payload on the network, downloads it, checks it against SHA256SUMS, and opens it.
 *
 * @throws {BuildsmithError} Unsatisfiable when no host answers, NetworkFailure when a download
 *   fails every attempt, IntegrityMismatch when the bytes or the manifest disagree.
 */
export async function fetchPayload(
	target: PayloadTarget,
	options: PayloadFetchOptions = {}
): Promise<OpenedPayload & { source: PayloadSource }> {
	const transport = options.fetch ?? globalThis.fetch;
	const log = options.log ?? (() => {});
	const source = await resolvePayloadSource(target, (url) => probe(transport, url));
	if (source === undefined) {
		const what = 'dev' in target ? `the ${devLabel(target.dev)} line` : target.tag;
		throw new BuildsmithError('Unsatisfiable', `no payload for ${what} at any origin`, {
			stage: 'resolve',
			remedy: 'cut the release, name a branch that has a rolling payload, or build from source'
		});
	}

	const sums = parseSums(
		new TextDecoder().decode(await download(transport, `${source.base}/SHA256SUMS`, log))
	);
	const versioned = `${source.base}/${sums.name}?sha256=${sums.sha256}`;
	log(`fetching ${source.base}/${sums.name} (${source.via})`);
	let tarball = await download(transport, versioned, log);
	let actual = sha256Hex(tarball);
	if (actual !== sums.sha256) {
		log(`hydrate: ${actual} is not ${sums.sha256}; refetching without the cache`);
		tarball = await download(transport, `${versioned}&fresh=${Date.now()}`, log, true);
		actual = sha256Hex(tarball);
	}
	if (actual !== sums.sha256) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`SHA256SUMS says ${sums.sha256}, the download is ${actual}`,
			{
				stage: 'verify',
				remedy: 'retry; a repeat mismatch means the host is serving other bytes'
			}
		);
	}
	log(`tarball sha256 ${actual} matches SHA256SUMS`);
	if (source.via === 'cdn-dev') {
		const line = source.base.slice(source.base.lastIndexOf('/') + 1);
		log(
			`this is the ${line} BRANCH TIP rather than a cut release: the next push to that branch ` +
				'replaces these bytes'
		);
	}
	return { source, ...(await openPayload(tarball)) };
}

/**
 * Opens a payload tarball the caller already holds, and checks every file against its manifest.
 *
 * @throws {BuildsmithError} IntegrityMismatch for a tarball that does not read, a manifest it does
 *   not understand, a path outside the payload roots, or a file that disagrees with the manifest.
 */
export async function openPayload(tarball: Uint8Array): Promise<OpenedPayload> {
	const entries = new Map<string, Uint8Array>();
	try {
		const members = untarStream(
			gunzip(bytesStream(tarball), { maxBytes: MAX_EXPANDED_BYTES }),
			{
				links: 'refuse',
				maxEntries: MAX_ENTRIES,
				maxEntryBytes: MAX_EXPANDED_BYTES,
				maxTotalBytes: MAX_EXPANDED_BYTES,
				maxPathBytes: MAX_PATH_BYTES
			}
		);
		for await (const entry of members) {
			if (entry.type !== 'file') continue;
			if (entries.has(entry.path)) {
				throw refuse(`the payload lists ${entry.path} twice`, 'extract');
			}
			entries.set(entry.path, await readAll(entry.body));
		}
	} catch (cause) {
		if (cause instanceof BuildsmithError) throw cause;
		throw new BuildsmithError(
			'IntegrityMismatch',
			`the payload tarball does not read: ${(cause as Error).message}`,
			{ stage: 'extract', cause, remedy: 're-fetch the payload or cut it again' }
		);
	}

	const raw = entries.get(MANIFEST_PATH);
	if (raw === undefined) throw refuse('the payload has no manifest.json', 'extract');
	const manifest = parseManifest(new TextDecoder().decode(raw));
	const problems = payloadProblems(manifest, entries);
	if (problems.length) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`the payload does not match its manifest:\n  ${problems.join('\n  ')}`,
			{ stage: 'verify', remedy: 're-fetch the payload or cut it again' }
		);
	}
	const files = manifest.files.map((f) => ({ path: f.path, bytes: entries.get(f.path)! }));
	return { manifest, files };
}

/** reads and checks a manifest's shape, version and paths; it does not touch any file */
export function parseManifest(text: string): PayloadManifest {
	let manifest: PayloadManifest;
	try {
		manifest = JSON.parse(text) as PayloadManifest;
	} catch (cause) {
		throw new BuildsmithError('IntegrityMismatch', 'payload manifest is not JSON', {
			stage: 'verify',
			cause
		});
	}
	if (manifest.version !== MANIFEST_VERSION) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`payload manifest version ${manifest.version} is not supported`,
			{ stage: 'verify', remedy: 'use a payload cut by this version of the builder' }
		);
	}
	if (!Array.isArray(manifest.files)) {
		throw refuse('payload manifest lists no files', 'verify');
	}
	const interpreter = manifest.interpreter ?? [];
	const unsafe = [...manifest.files.map((f) => f.path), ...interpreter].filter(
		(p) => !isSafePayloadPath(p)
	);
	if (unsafe.length) {
		throw refuse(
			`payload names paths outside ${PAYLOAD_ROOTS.join(' and ')}: ${unsafe.join(', ')}`,
			'verify'
		);
	}
	return { ...manifest, interpreter };
}

/** every way the bytes in a payload disagree with its manifest, named one per line */
export function payloadProblems(
	manifest: PayloadManifest,
	entries: ReadonlyMap<string, Uint8Array>
): string[] {
	const problems: string[] = [];
	const declared = new Set(manifest.files.map((f) => f.path));
	for (const file of manifest.files) {
		const bytes = entries.get(file.path);
		if (bytes === undefined) {
			problems.push(`${file.path} is missing from the payload`);
			continue;
		}
		if (bytes.byteLength !== file.bytes) {
			problems.push(
				`${file.path} is ${bytes.byteLength} bytes, the manifest says ${file.bytes}`
			);
			continue;
		}
		const digest = sha256Hex(bytes);
		if (digest !== file.sha256)
			problems.push(`${file.path} sha256 ${digest} != ${file.sha256}`);
	}
	for (const path of entries.keys()) {
		if (path !== MANIFEST_PATH && !declared.has(path)) {
			problems.push(`${path} is in the payload and not in its manifest`);
		}
	}
	return problems;
}

/** the paths a payload owns in a checkout: every plan entry, and each interpreter file it names */
export function payloadOwnership(
	interpreter: readonly string[]
): { path: string; dir?: boolean }[] {
	return [
		...PAYLOAD_PLAN.map((e) => ({ path: e.path, ...(e.dir ? { dir: true } : {}) })),
		...interpreter.map((path) => ({ path }))
	];
}

/**
 * The files of a build the plan ships, sorted by path.
 *
 * @throws {BuildsmithError} Unsatisfiable naming every required path the build lacks.
 */
export function selectPayloadFiles(
	files: readonly BakedFile[],
	plan: readonly PlanEntry[]
): Map<string, BakedFile> {
	const byPath = new Map<string, BakedFile>();
	for (const file of files) {
		if (byPath.has(file.path)) throw refuse(`the build lists ${file.path} twice`, 'layout');
		byPath.set(file.path, file);
	}
	const picked = new Map<string, BakedFile>();
	const missing: string[] = [];
	for (const entry of plan) {
		if (entry.dir) {
			const under = [...byPath.values()].filter((f) => f.path.startsWith(`${entry.path}/`));
			if (under.length === 0 && !entry.optional) missing.push(entry.path);
			for (const file of under) picked.set(file.path, file);
			continue;
		}
		const file = byPath.get(entry.path);
		if (file !== undefined) picked.set(file.path, file);
		else if (!entry.optional) missing.push(entry.path);
	}
	if (missing.length) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`the payload is incomplete; ${missing.length} path(s) are not built:\n  ${missing.join('\n  ')}`,
			{ stage: 'layout', remedy: 'build the missing paths, then pack again' }
		);
	}
	return new Map([...picked].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export interface PayloadBuildInput {
	release: string;
	commit: string;
	/** the CMSes the payload carries, one tarball for all of them; their plans decide what ships */
	cms: PayloadCms | readonly PayloadCms[];
	/** the interpreter files the payload carries, as paths under `.interp/` */
	interpreter: readonly string[];
	/** the built tree; the plan decides what ships */
	files: readonly BakedFile[];
	/** the seeded-credential gate refuses by default; a caller may pass true to publish anyway */
	allowSeededCredentials?: boolean;
}

export interface BuiltPayload {
	/** the tarball's file name */
	name: string;
	manifest: PayloadManifest;
	tarball: Uint8Array;
	/** the SHA256SUMS text that names the tarball */
	sums: string;
}

/**
 * Packs a built tree into a payload tarball, its manifest, and the SHA256SUMS that names it.
 *
 * @throws {BuildsmithError} for an incomplete build, an interpreter file the build lacks, a path
 *   outside the payload roots, or a credential in a file the payload would publish.
 */
export async function buildPayload(input: PayloadBuildInput): Promise<BuiltPayload> {
	if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(input.release)) {
		throw refuse(`release ${input.release} is not a version`, 'plan');
	}
	const picked = selectPayloadFiles(input.files, payloadPlanFor(input.cms));
	const byPath = new Map(input.files.map((f) => [f.path, f]));
	for (const path of input.interpreter) {
		const file = byPath.get(path);
		if (file === undefined)
			throw refuse(`interpreter file ${path} is not in the build`, 'layout');
		picked.set(path, file);
	}
	const sorted = new Map([...picked].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
	const unsafe = [...sorted.keys()].filter((p) => !isSafePayloadPath(p));
	if (unsafe.length) {
		throw refuse(
			`the payload would name paths outside its roots: ${unsafe.join(', ')}`,
			'plan'
		);
	}

	const seeded = findSeededCredentials([...sorted.values()]);
	if (seeded.length && !input.allowSeededCredentials) {
		const lines = seeded.map((s) => `  ${s.path}  ${s.kind}`).join('\n');
		throw new BuildsmithError(
			'PolicyDenied',
			`the payload carries credentials that Workers assets serve publicly:\n${lines}`,
			{
				stage: 'plan',
				remedy: 'strip the rows or rotate the secret on first boot; allowSeededCredentials publishes anyway'
			}
		);
	}

	const files = [...sorted.values()].map((f) => ({
		path: f.path,
		bytes: f.bytes.byteLength,
		sha256: sha256Hex(f.bytes)
	}));
	const manifest: PayloadManifest = {
		name: PAYLOAD_NAME,
		version: MANIFEST_VERSION,
		release: input.release,
		commit: input.commit,
		interpreter: [...input.interpreter].sort(),
		files,
		totals: { files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0) }
	};
	const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, '\t') + '\n');
	const entries: TarWriteEntry[] = [
		{ path: MANIFEST_PATH, size: manifestBytes.byteLength, body: manifestBytes, mode: 0o644 },
		...[...sorted.values()].map((f) => ({
			path: f.path,
			size: f.bytes.byteLength,
			body: f.bytes,
			mode: 0o644
		}))
	];
	const tarball = await readAll(gzip(tarStream(entries)));
	const name = payloadName(input.release);
	return { name, manifest, tarball, sums: formatSums(name, sha256Hex(tarball)) };
}

/** why a file's pack digest differs from the one the source pins, or undefined when it matches */
export function checkPackPin(
	files: readonly BakedFile[],
	pin: { digest: string; length: number } | undefined
): string | undefined {
	const bin = files.find((f) => f.path === 'assets/drupal-pf/core.pf.bin');
	if (pin === undefined || bin === undefined) return undefined;
	const digest = sha256Hex(bin.bytes);
	if (bin.bytes.byteLength === pin.length && digest === pin.digest) return undefined;
	return (
		`assets/drupal-pf/core.pf.bin is ${bin.bytes.byteLength} bytes (sha256 ${digest}); ` +
		`the source pins ${pin.length} bytes (sha256 ${pin.digest}). ` +
		'The payload carries a different pack from the one this source was built against.'
	);
}

export interface SeededCredential {
	path: string;
	kind: string;
}

/**
 * Patterns that match a value, never an identifier. Workers assets are public, so a seeded hash or
 * key in every payload would be one secret shared by every site deployed from it.
 */
const CREDENTIAL_PATTERNS: readonly { kind: string; re: RegExp }[] = [
	{ kind: 'bcrypt password hash', re: /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/ },
	{ kind: 'system.private_key', re: /system\.private_key[\s\S]{0,120}s:\d{2,}:/ },
	{ kind: 'hash salt', re: /\$settings\['hash_salt'\]\s*=\s*'[^']+'/ }
];

/**
 * Scans the JSON files and the members of every per-file pack for a seeded credential. It names the
 * file and the kind of match, never the matched bytes.
 */
export function findSeededCredentials(files: readonly BakedFile[]): SeededCredential[] {
	const byPath = new Map(files.map((f) => [f.path, f]));
	const found: SeededCredential[] = [];
	for (const file of files) {
		if (/\.pf\.bin$/.test(file.path)) {
			const index = byPath.get(file.path.replace(/[^/]+$/, 'core.pf.json'));
			if (index !== undefined) found.push(...scanPack(file, index));
			continue;
		}
		if (/\.pf\.json$/.test(file.path) || !/\.json$/.test(file.path)) continue;
		found.push(...matchCredentials(file.path, decodeLatin1(file.bytes)));
	}
	return found;
}

interface PackEntry {
	p: string;
	o: number;
	c: number;
	s: number;
}

function scanPack(bin: BakedFile, index: BakedFile): SeededCredential[] {
	const members = JSON.parse(decodeLatin1(index.bytes)) as Record<string, PackEntry>;
	const found: SeededCredential[] = [];
	for (const entry of Object.values(members)) {
		const slice = bin.bytes.subarray(entry.o, entry.o + entry.c);
		// s = 1 is stored verbatim; anything else is raw deflate
		const body = entry.s === 1 ? slice : inflateSync(slice);
		found.push(...matchCredentials(`${bin.path}:${entry.p}`, decodeLatin1(body)));
	}
	return found;
}

function matchCredentials(path: string, body: string): SeededCredential[] {
	return CREDENTIAL_PATTERNS.filter(({ re }) => re.test(body)).map(({ kind }) => ({
		path,
		kind
	}));
}

function decodeLatin1(bytes: Uint8Array): string {
	return new TextDecoder('windows-1252').decode(bytes);
}

/** downloads one URL, retrying a failed attempt; a fresh request skips the edge cache */
async function download(
	transport: FetchLike,
	url: string,
	log: (line: string) => void,
	fresh = false
): Promise<Uint8Array> {
	let last = 'no attempt was made';
	for (let attempt = 1; attempt <= PAYLOAD_DOWNLOAD_ATTEMPTS; attempt++) {
		const started = Date.now();
		try {
			const res = await transport(url, {
				signal: AbortSignal.timeout(PAYLOAD_DOWNLOAD_TIMEOUT_MS),
				...(fresh ? { cache: 'no-store' as const } : {})
			});
			if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
			const declared = Number(res.headers.get('content-length') ?? 0);
			const body = new Uint8Array(await res.arrayBuffer());
			if (declared > 0 && body.byteLength !== declared) {
				throw new Error(`read ${body.byteLength} bytes of a declared ${declared}`);
			}
			return body;
		} catch (cause) {
			const secs = Math.round((Date.now() - started) / 1000);
			last = `${(cause as Error).message}, after ${secs}s`;
			log(`attempt ${attempt}/${PAYLOAD_DOWNLOAD_ATTEMPTS} for ${url} failed: ${last}`);
		}
	}
	throw new BuildsmithError('NetworkFailure', `could not download ${url}: ${last}`, {
		stage: 'fetch',
		retrySafe: true,
		remedy: 'retry, or open a payload tarball already on disk with openPayload'
	});
}

async function probe(transport: FetchLike, url: string): Promise<boolean> {
	try {
		const res = await transport(url, {
			method: 'HEAD',
			redirect: 'follow',
			signal: AbortSignal.timeout(PAYLOAD_PROBE_TIMEOUT_MS)
		});
		return res.ok;
	} catch {
		return false;
	}
}

/** a refusal about bytes or paths; a plan or layout problem is a conflict, not a mismatch */
function refuse(message: string, stage: 'plan' | 'layout' | 'fetch' | 'verify' | 'extract') {
	const code = stage === 'plan' || stage === 'layout' ? 'Conflict' : 'IntegrityMismatch';
	return new BuildsmithError(code, message, { stage });
}

function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	return new Uint8Array(await new Response(stream).arrayBuffer());
}
