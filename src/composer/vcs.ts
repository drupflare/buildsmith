import type { BudgetMeter } from '../core/budget';
import { BuildsmithError, isBuildsmithError } from '../core/errors';
import type { Host } from '../core/types';
import { fetchTree } from '../git/fetch';
import {
	buildLsRefsRequest,
	parseCapabilityAdvertisement,
	parseLsRefs,
	parseRefAdvertisement,
	type RefListing
} from '../git/refs';
import {
	createHttpGitTransport,
	publicHttpsRemote,
	type HttpGitTransport
} from '../git/transport/http';
import { readBytes } from '../storage/cas';
import { candidateOf, orderCandidates } from './candidate';
import { readJsonLoose, type LooseJson } from './json';
import type { Candidate, Repository } from './repository';
import { isBranch, normalizeBranch, normalizeVersion } from './version';

type Json = Record<string, unknown>;
type Dist = NonNullable<Candidate['dist']>;

/**
 * A composer.json a vcs repository repaired or skipped. `repaired` names one repair; `skipped`
 * names why the ref was left out. `url` never carries credentials.
 */
export interface VcsWarning {
	url: string;
	ref: string;
	reason: string;
	action: 'repaired' | 'skipped';
}

/** A vcs repository, with the warnings its reads have produced so far. */
export interface VcsRepository extends Repository {
	/** Grows as `versions` reads refs; read it after the calls that matter. */
	readonly warnings: readonly VcsWarning[];
}

/** Options for {@link vcsRepository}. */
export interface VcsRepositoryOptions {
	/** The repository URL. A `git@host:path` form is rewritten to https. */
	url: string;
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	/** Host policy for the remote. Default `publicHttpsRemote`. */
	allowRemote?: (url: URL) => boolean;
	/** Most refs read for one repository before `versions` refuses. Default 200. */
	maxRefs?: number;
	/** Commits fetched at once. Default 4. */
	concurrency?: number;
}

const DEFAULT_MAX_REFS = 200;
const DEFAULT_CONCURRENCY = 4;
/** Errors that retrying a commit by ref name cannot fix. */
const NO_RETRY = new Set(['AuthRequired', 'PolicyDenied', 'BudgetExhausted']);

/**
 * A Git repository that serves one package, read as Composer reads a VCS repository. The package
 * name comes from the composer.json at the default branch, and `versions` resolves to null for any
 * other name. Versions come from tags that parse as versions (`v1.2.3` or `1.2.3`) and from every
 * branch. A tag whose composer.json has a `version` field takes that version. A ref whose
 * composer.json is missing or names another package is skipped. A composer.json that does not parse
 * is repaired where the repair is obvious (see `readJsonLoose`), and skipped otherwise. Repairs and
 * skips are listed in `warnings`. Each commit is read once.
 *
 * The refs are listed with protocol v2 and fall back to protocol v0 when the remote does not answer
 * v2. A commit is fetched by its ID, and by its ref name when the remote refuses the ID.
 *
 * Throws `PolicyDenied` at construction for a URL that is not https, that has credentials, or that
 * the host policy refuses. `versions` throws `NetworkFailure` when the remote answers neither
 * protocol or has no default branch, and `BudgetExhausted` when the repository has more refs to
 * read than `maxRefs`. Every error from `versions` names the repository URL.
 *
 * A dist archive exists for GitHub and gitlab.com repositories only. Other hosts get a git source
 * with no dist, and the installer reports that package as source-only, so it is not installed.
 */
export function vcsRepository(options: VcsRepositoryOptions): VcsRepository {
	const { host, meter } = options;
	const allowRemote = options.allowRemote ?? publicHttpsRemote;
	const remote = remoteOf(options.url, allowRemote);
	const maxRefs = options.maxRefs ?? DEFAULT_MAX_REFS;
	const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
	const commits = new Map<string, Promise<Read | null>>();
	const warnings: VcsWarning[] = [];
	const warn = (ref: string, reason: string, action: VcsWarning['action']) =>
		warnings.push({ url: remote, ref, reason, action });

	const listed = once((signal) => listRefs(remote, host, meter, allowRemote, signal));

	const fetchCommit = async (
		commit: string,
		ref: string,
		protocol: 0 | 2,
		signal?: AbortSignal
	) => {
		const request = {
			remote,
			host,
			meter,
			allowRemote,
			paths: ['composer.json'],
			depth: 1,
			version: protocol,
			...(signal ? { signal } : {})
		};
		try {
			return await fetchTree({ ...request, ref: commit });
		} catch (error) {
			if (signal?.aborted || (isBuildsmithError(error) && NO_RETRY.has(error.code)))
				throw error;
			return fetchTree({ ...request, ref });
		}
	};

	const readComposer = async (
		commit: string,
		ref: string,
		signal?: AbortSignal
	): Promise<Read | null> => {
		const { protocol } = await listed(signal);
		const tree = await fetchCommit(commit, ref, protocol, signal);
		const entry = tree.manifest.entries.find((item) => item.path === 'composer.json');
		const bytes = entry?.digest ? await readBytes(host.blobs, entry.digest) : null;
		if (!bytes) return null;
		const label = `composer.json at ${tree.commit} in ${remote}`;
		let loose: LooseJson;
		try {
			loose = readJsonLoose(decodeKeepingBom(bytes), label);
		} catch (error) {
			warn(ref, reasonOf(error), 'skipped');
			return null;
		}
		for (const repair of loose.repairs) warn(ref, repair, 'repaired');
		if (!isRecord(loose.value)) {
			warn(ref, `${label} is not a JSON object`, 'skipped');
			return null;
		}
		return { commit: tree.commit, composer: loose.value };
	};

	const readAt = (commit: string, ref: string, signal?: AbortSignal): Promise<Read | null> => {
		let pending = commits.get(commit);
		if (!pending) {
			pending = readComposer(commit, ref, signal);
			commits.set(commit, pending);
			pending.catch(() => commits.delete(commit));
		}
		return pending;
	};

	const defaults = once(async (signal) => {
		const head = (await listed(signal)).listing.head;
		if (!head?.target.startsWith('refs/heads/')) {
			throw new BuildsmithError(
				'NetworkFailure',
				`${remote} does not name a default branch`,
				{
					stage: 'resolve',
					remedy: 'set HEAD on the remote to a branch'
				}
			);
		}
		const branch = head.target.slice('refs/heads/'.length);
		const read = await readAt(head.oid, head.target, signal);
		const name = read?.composer.name;
		return { branch, name: typeof name === 'string' ? name : undefined };
	});

	const everyVersion = once(async (signal) => {
		const { branch, name } = await defaults(signal);
		if (name === undefined) return [];
		const { listing } = await listed(signal);
		const jobs = refJobs(listing);
		if (jobs.length > maxRefs) {
			throw new BuildsmithError(
				'BudgetExhausted',
				`${remote} has ${jobs.length} refs to read, past maxRefs of ${maxRefs}`,
				{
					stage: 'resolve',
					remedy: 'raise maxRefs for this repository, or remove old tags and branches from it',
					detail: { counter: 'requests', limit: maxRefs, attempted: jobs.length }
				}
			);
		}
		const found = await mapPool(jobs, concurrency, async (job) => {
			const read = await readAt(job.commit, job.ref, signal);
			return read ? candidateFor(job, read, name, branch, remote) : null;
		});
		return found.filter((candidate): candidate is Candidate => candidate !== null);
	});

	return {
		name: remote,
		get warnings() {
			return warnings;
		},
		async versions(name, signal) {
			try {
				const info = await defaults(signal);
				if (info.name !== name) return null;
				const list = await everyVersion(signal);
				return list.length > 0 ? orderCandidates(list) : null;
			} catch (error) {
				throw namedAt(remote, error, signal);
			}
		}
	};
}

/** A commit's composer.json, with the commit the fetch actually resolved to. */
interface Read {
	commit: string;
	composer: Json;
}

interface RefJob {
	kind: 'tag' | 'branch';
	/** The tag or branch name without its `refs/` prefix. */
	short: string;
	/** The full ref name, for a fetch by name when the commit ID is refused. */
	ref: string;
	commit: string;
}

/** Lists the refs the remote holds, once: protocol v2 first, then protocol v0. */
async function listRefs(
	remote: string,
	host: Pick<Host, 'fetch' | 'credentials'>,
	meter: BudgetMeter,
	allowRemote: (url: URL) => boolean,
	signal?: AbortSignal
): Promise<{ listing: RefListing; protocol: 0 | 2 }> {
	const transport = createHttpGitTransport({
		fetch: host.fetch,
		credentials: host.credentials,
		allowRemote,
		maxBytes: Math.max(1, meter.budget.maxTransferBytes - meter.used.transfer),
		...(signal ? { signal } : {})
	});
	meter.spend('requests');
	try {
		await parseCapabilityAdvertisement(await transport.discover(remote, { version: 2 }));
	} catch (v2) {
		if (isBuildsmithError(v2, 'AuthRequired')) throw v2;
		return { listing: await listV0(remote, transport, meter, v2), protocol: 0 };
	}
	meter.spend('requests');
	const listing = await parseLsRefs(
		await transport.upload(
			remote,
			buildLsRefsRequest({
				refPrefixes: ['HEAD', 'refs/heads/', 'refs/tags/'],
				peel: true,
				symrefs: true
			}),
			{ version: 2 }
		)
	);
	return { listing, protocol: 2 };
}

/** The protocol v0 advertisement, read after the v2 probe failed with `v2`. */
async function listV0(
	remote: string,
	transport: HttpGitTransport,
	meter: BudgetMeter,
	v2: unknown
): Promise<RefListing> {
	try {
		meter.spend('requests');
		return await parseRefAdvertisement(await transport.discover(remote, { version: 0 }));
	} catch (v0) {
		if (isBuildsmithError(v0, 'AuthRequired')) throw v0;
		throw new BuildsmithError(
			'NetworkFailure',
			`${remote} answered neither protocol v2 (${reasonOf(v2)}) nor v0 (${reasonOf(v0)})`,
			{
				stage: 'fetch',
				remedy: 'check that the URL is a Git repository served over smart HTTP',
				cause: v0
			}
		);
	}
}

/** Every branch, and every tag whose name parses as a version, with the commit it names. */
function refJobs(listing: RefListing): RefJob[] {
	const jobs: RefJob[] = [];
	for (const [ref, oid] of listing.refs) {
		if (ref.startsWith('refs/heads/')) {
			const short = ref.slice('refs/heads/'.length);
			jobs.push({ kind: 'branch', short, ref, commit: oid });
		} else if (ref.startsWith('refs/tags/')) {
			const short = ref.slice('refs/tags/'.length);
			if (parsesAsTag(short)) {
				jobs.push({ kind: 'tag', short, ref, commit: listing.peeled.get(ref) ?? oid });
			}
		}
	}
	return jobs;
}

function parsesAsTag(short: string): boolean {
	try {
		return !isBranch(normalizeVersion(short));
	} catch {
		return false;
	}
}

/** The candidate a ref offers, or null when its composer.json is missing, foreign or unusable. */
function candidateFor(
	job: RefJob,
	read: Read,
	name: string,
	branch: string,
	remote: string
): Candidate | null {
	const { composer, commit } = read;
	if (composer.name !== name) return null;

	let version: string;
	let normalized: string;
	if (job.kind === 'tag') {
		const declared =
			typeof composer.version === 'string' ? composer.version : job.short.replace(/^v/i, '');
		try {
			normalized = normalizeVersion(declared);
		} catch {
			return null;
		}
		if (isBranch(normalized)) return null;
		version = declared;
	} else {
		normalized = job.short === branch ? `dev-${job.short}` : normalizeBranch(job.short);
		version = normalized.startsWith('dev-') ? normalized : `${job.short}-dev`;
	}

	const dist = archiveOf(remote, commit);
	const candidate = candidateOf(
		name,
		{ ...composer, version, version_normalized: normalized },
		dist ? { dist } : {}
	);
	return dist
		? candidate
		: { ...candidate, source: { type: 'git', url: remote, reference: commit } };
}

/** The archive Composer downloads for a commit on GitHub or gitlab.com, or undefined for other hosts. */
function archiveOf(remote: string, commit: string): Dist | undefined {
	const url = new URL(remote);
	const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '');
	if (url.hostname === 'github.com') {
		const match = /^\/([^/]+)\/([^/]+)$/.exec(path);
		if (!match) return undefined;
		return {
			type: 'zip',
			url: `https://api.github.com/repos/${match[1]}/${match[2]}/zipball/${commit}`
		};
	}
	if (url.hostname === 'gitlab.com' && path.length > 1) {
		const project = encodeURIComponent(path.slice(1));
		return {
			type: 'zip',
			url: `https://gitlab.com/api/v4/projects/${project}/repository/archive.zip?sha=${commit}`
		};
	}
	return undefined;
}

/** Checks the URL and returns it as the https form the transport reads. Messages never echo the URL. */
function remoteOf(raw: string, allowRemote: (url: URL) => boolean): string {
	const scp = /^git@([^:/]+):(.+)$/.exec(raw);
	let url: URL;
	try {
		url = new URL(scp ? `https://${scp[1]}/${scp[2]!.replace(/^\/+/, '')}` : raw);
	} catch {
		throw refused('vcs repository URL is not a URL');
	}
	if (url.protocol !== 'https:' || url.username || url.password) {
		throw refused('vcs repository URL must be https with no credentials in it');
	}
	if (!allowRemote(new URL(url.href)))
		throw refused('vcs repository host is denied by host policy');
	return url.href.replace(/\/+$/, '');
}

function refused(message: string): BuildsmithError {
	return new BuildsmithError('PolicyDenied', message, {
		stage: 'resolve',
		remedy: 'use an https URL on a public host with no credentials in it'
	});
}

/** Rewrites an error so its message names the repository. An abort passes through unchanged. */
function namedAt(remote: string, error: unknown, signal?: AbortSignal): unknown {
	if (signal?.aborted) return error;
	const message = reasonOf(error);
	const named = message.includes(remote) ? message : `${remote}: ${message}`;
	if (isBuildsmithError(error)) {
		return new BuildsmithError(error.code, named, {
			...(error.stage ? { stage: error.stage } : {}),
			...(error.remedy ? { remedy: error.remedy } : {}),
			...(error.detail ? { detail: error.detail } : {}),
			cause: error
		});
	}
	return new BuildsmithError('NetworkFailure', named, { stage: 'fetch', cause: error });
}

function reasonOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Decodes UTF-8 and keeps a leading byte order mark, so `readJsonLoose` can report its removal. */
function decodeKeepingBom(bytes: Uint8Array): string {
	const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
	return (bom ? '\uFEFF' : '') + new TextDecoder().decode(bom ? bytes.subarray(3) : bytes);
}

function isRecord(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Runs `run` once and shares the result. A failure clears the memo, so the next call tries again. */
function once<T>(run: (signal?: AbortSignal) => Promise<T>): (signal?: AbortSignal) => Promise<T> {
	let pending: Promise<T> | undefined;
	return (signal) => {
		pending ??= run(signal).catch((error: unknown) => {
			pending = undefined;
			throw error;
		});
		return pending;
	};
}

/** Maps items with at most `limit` in flight. Stops starting new items after the first failure. */
async function mapPool<T, R>(
	items: readonly T[],
	limit: number,
	run: (item: T) => Promise<R>
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	let failed = false;
	const worker = async (): Promise<void> => {
		while (!failed && next < items.length) {
			const index = next++;
			try {
				out[index] = await run(items[index] as T);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}
