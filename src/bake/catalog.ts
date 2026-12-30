import { BuildsmithError } from '../core/errors';
import { sha256Hex } from '../core/hash';
import { FRAMEWORKS } from '../frameworks/index';
import {
	openPayload,
	PAYLOAD_DOWNLOAD_TIMEOUT_MS,
	WORKER_CDN_ORIGINS,
	type FetchLike,
	type OpenedPayload
} from './payload';

/** the manifest name every certified-build catalog carries */
export const CATALOG_NAME = 'drupflare-builds';
export const CATALOG_VERSION = 1;
/** the catalog file, and the key prefix it and its tarballs are served under */
export const CATALOG_FILE = 'builds.json';
export const CATALOG_PREFIX = 'builds';

const CMSES = FRAMEWORKS;
const BUILD_FIELDS = [
	'title',
	'description',
	'cmsVersion',
	'profile',
	'workerCommit',
	'driverDigest'
] as const;

/** One certified build: a payload tarball for one lane, described well enough to pick without opening it. */
export interface CertifiedBuild {
	id: string;
	cms: (typeof CMSES)[number];
	title: string;
	description: string;
	cmsVersion: string;
	/** the install profile the build ran */
	profile: string;
	/** the project template the profile's documentation creates, when the lane has one */
	template?: string;
	workerCommit: string;
	driverDigest: string;
	/** the tarball's file name under the catalog's key prefix */
	path: string;
	sha256: string;
	bytes: number;
	/** the day the tarball was cut, YYYY-MM-DD */
	built: string;
	/** the certification run that passed this build, when one is recorded */
	certified?: { passed: number; rows: number; date: string };
	/** `<id>-<first 12 of workerCommit>`, the name the build is stored under */
	releaseId?: string;
	/** the Drupal core pack the worker script is built with, from the checkout's core-pack module */
	corePack?: { digest: string; length: number };
	/** the WordPress core pack the worker script is built with, when the checkout pins one */
	wordpressPack?: { digest: string; length: number };
	/** the packed container digest the worker script is built with, from the container-digest module */
	containerDigest?: string;
	/**
	 * Rows the database replay inserts, counted from the baked SQL chunks. Index writes are not
	 * included; they are CREATE INDEX statements the replay runs without a row.
	 */
	installRows?: number;
	/** Size in bytes of the installed database the bake produced (`site.sqlite`). */
	databaseBytes?: number;
	/** Patches the install could not apply, and the build went on without them. */
	patchesFailed?: { package: string; patch: string }[];
}

/** The number of INSERT statements in one baked SQL chunk, the text of a `assets/drupal-sql/*.json`. */
export function installRowsOf(chunk: string): number {
	const parsed = JSON.parse(chunk) as { statements?: { s?: string }[] };
	return (parsed.statements ?? []).filter((statement) => /^INSERT\b/i.test(statement.s ?? ''))
		.length;
}

const RELEASE_ID = /^[A-Za-z0-9._-]{1,64}$/;

export interface BuildCatalog {
	name: typeof CATALOG_NAME;
	version: typeof CATALOG_VERSION;
	builds: CertifiedBuild[];
}

export interface CatalogFetchOptions {
	/** the transport; defaults to the global fetch */
	fetch?: FetchLike;
	/** receives one line per origin that fails */
	log?: (line: string) => void;
}

/** the problems a catalog holds, one line each; an empty list means it is valid */
function catalogProblems(raw: BuildCatalog): string[] {
	if (typeof raw !== 'object' || raw === null) return ['is not a JSON object'];
	if (raw.name !== CATALOG_NAME || raw.version !== CATALOG_VERSION) {
		return [`not a ${CATALOG_NAME} version ${CATALOG_VERSION} catalog`];
	}
	if (!Array.isArray(raw.builds)) return ['lists no builds'];
	const problems: string[] = [];
	const ids = new Set<string>();
	for (const build of raw.builds) {
		if (typeof build !== 'object' || build === null) {
			problems.push('a build is not an object');
			continue;
		}
		const at = String(build.id);
		const key = `${build.id}@${build.workerCommit}`;
		if (ids.has(key)) problems.push(`${at} at ${build.workerCommit} is listed twice`);
		ids.add(key);
		if (build.releaseId !== undefined && !RELEASE_ID.test(build.releaseId))
			problems.push(`${at}: releaseId ${build.releaseId} is not a release name`);
		if (!/^[a-z0-9][a-z0-9-]*$/.test(build.id ?? ''))
			problems.push(`id ${at} must be lowercase letters, digits and dashes`);
		if (!CMSES.includes(build.cms)) problems.push(`${at}: cms ${build.cms} is not a known CMS`);
		for (const field of BUILD_FIELDS) {
			if (typeof build[field] !== 'string' || build[field] === '')
				problems.push(`${at}: ${field} is missing`);
		}
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$/.test(build.path ?? ''))
			problems.push(`${at}: path ${build.path} is not a tarball name`);
		if (!/^[0-9a-f]{64}$/.test(build.sha256 ?? ''))
			problems.push(`${at}: sha256 is not a 64-digit hex digest`);
		if (!Number.isSafeInteger(build.bytes) || build.bytes <= 0)
			problems.push(`${at}: bytes must be a positive integer`);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(build.built ?? ''))
			problems.push(`${at}: built must be YYYY-MM-DD`);
		const c = build.certified;
		if (
			c !== undefined &&
			!(Number.isInteger(c.rows) && c.rows >= 0 && c.passed >= 0 && c.passed <= c.rows)
		)
			problems.push(`${at}: certified needs whole counts with passed <= rows`);
		if (build.installRows !== undefined && !Number.isSafeInteger(build.installRows))
			problems.push(`${at}: installRows must be a whole count`);
		if (build.databaseBytes !== undefined && !Number.isSafeInteger(build.databaseBytes))
			problems.push(`${at}: databaseBytes must be a whole count`);
		if (
			build.patchesFailed !== undefined &&
			!(
				Array.isArray(build.patchesFailed) &&
				build.patchesFailed.every(
					(p) => typeof p?.package === 'string' && typeof p?.patch === 'string'
				)
			)
		)
			problems.push(`${at}: patchesFailed must list a package and a patch for each`);
	}
	return problems;
}

/**
 * Reads and checks a catalog. It does not touch any tarball.
 *
 * @throws {BuildsmithError} IntegrityMismatch naming every problem, or when the text is not JSON.
 */
export function parseCatalog(text: string): BuildCatalog {
	let raw: BuildCatalog;
	try {
		raw = JSON.parse(text) as BuildCatalog;
	} catch (cause) {
		throw new BuildsmithError('IntegrityMismatch', 'builds.json is not JSON', {
			stage: 'verify',
			cause
		});
	}
	const problems = catalogProblems(raw);
	if (problems.length) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`builds.json does not validate:\n  ${problems.join('\n  ')}`,
			{ stage: 'verify', remedy: 'publish the catalog again with scripts/publish-builds.ts' }
		);
	}
	return raw;
}

/**
 * The catalog text for a set of builds: sorted by id, checked by `parseCatalog`, so a catalog this
 * writes always reads back.
 *
 * @throws {BuildsmithError} as `parseCatalog` does.
 */
export function formatCatalog(builds: readonly CertifiedBuild[]): string {
	const sorted = [...builds].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const text = `${JSON.stringify({ name: CATALOG_NAME, version: CATALOG_VERSION, builds: sorted }, null, '\t')}\n`;
	parseCatalog(text);
	return text;
}

/** tries each CDN origin in order and returns what `read` makes of the first body it accepts */
async function fromOrigins<T>(
	transport: FetchLike,
	path: string,
	log: (line: string) => void,
	read: (bytes: Uint8Array) => T
): Promise<T> {
	let last: BuildsmithError | undefined;
	for (const origin of WORKER_CDN_ORIGINS) {
		const url = `${origin}/${CATALOG_PREFIX}/${path}`;
		try {
			const res = await transport(url, {
				signal: AbortSignal.timeout(PAYLOAD_DOWNLOAD_TIMEOUT_MS)
			});
			if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
			return read(new Uint8Array(await res.arrayBuffer()));
		} catch (cause) {
			last =
				cause instanceof BuildsmithError
					? cause
					: new BuildsmithError('NetworkFailure', `${url}: ${(cause as Error).message}`, {
							stage: 'fetch',
							retrySafe: true,
							cause
						});
			log(`${last.message}; trying the next origin`);
		}
	}
	throw (
		last ??
		new BuildsmithError('Unsatisfiable', 'no CDN origin is configured', { stage: 'resolve' })
	);
}

/**
 * Downloads the catalog from the first CDN origin that serves a valid one.
 *
 * @throws {BuildsmithError} NetworkFailure or IntegrityMismatch when no origin serves a valid catalog.
 */
export async function fetchCatalog(options: CatalogFetchOptions = {}): Promise<BuildCatalog> {
	return fromOrigins(
		options.fetch ?? globalThis.fetch,
		CATALOG_FILE,
		options.log ?? (() => {}),
		(bytes) => parseCatalog(new TextDecoder().decode(bytes))
	);
}

/**
 * Downloads one certified build by id, checks its size and sha256 against the catalog before it is
 * opened, and checks the opened manifest names the same build and commit. With no `workerCommit`,
 * the newest build of the id is taken.
 *
 * @throws {BuildsmithError} Unsatisfiable for an id the catalog does not list (the message names the
 *   known ids), IntegrityMismatch when the bytes or the manifest disagree with the catalog.
 */
export async function fetchBuild(
	id: string,
	options: CatalogFetchOptions & { workerCommit?: string } = {}
): Promise<OpenedPayload & { build: CertifiedBuild }> {
	const transport = options.fetch ?? globalThis.fetch;
	const log = options.log ?? (() => {});
	const catalog = await fetchCatalog({ fetch: transport, log });
	const { workerCommit } = options;
	const matching = catalog.builds.filter(
		(b) => b.id === id && (workerCommit === undefined || b.workerCommit === workerCommit)
	);
	const build = matching.reduce<CertifiedBuild | undefined>(
		(newest, b) => (newest === undefined || b.built > newest.built ? b : newest),
		undefined
	);
	if (build === undefined) {
		const known = catalog.builds.map((b) => b.id).join(', ') || 'none';
		throw new BuildsmithError('Unsatisfiable', `no build ${id}; the catalog lists ${known}`, {
			stage: 'resolve',
			remedy: 'pick one of the listed ids'
		});
	}
	const tarball = await fromOrigins(transport, build.path, log, (bytes) => {
		if (bytes.byteLength !== build.bytes)
			throw mismatch(
				`${build.path} is ${bytes.byteLength} bytes, the catalog says ${build.bytes}`
			);
		const digest = sha256Hex(bytes);
		if (digest !== build.sha256)
			throw mismatch(`${build.path} sha256 ${digest} != ${build.sha256}`);
		return bytes;
	});
	const opened = await openPayload(tarball);
	if (opened.manifest.release !== build.id || opened.manifest.commit !== build.workerCommit) {
		throw mismatch(
			`${build.path} is release ${opened.manifest.release} at ${opened.manifest.commit}, ` +
				`the catalog says ${build.id} at ${build.workerCommit}`
		);
	}
	return { build, ...opened };
}

function mismatch(message: string): BuildsmithError {
	return new BuildsmithError('IntegrityMismatch', message, {
		stage: 'verify',
		remedy: 'retry; a repeat mismatch means the origin is serving other bytes'
	});
}
