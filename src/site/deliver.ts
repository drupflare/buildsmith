import { BuildsmithError } from '../core/errors';
import { createEventSink, nextTurn } from '../core/events';
import type { BuildEvent, BuildSub } from '../core/types';
import { encodeAsset, MAX_BODY_BYTES } from '../migrate/mount';
import { siteUrl, type SiteTarget } from './owner';

/** A file of a package as the site takes it: its path under the site's tree, and its sha256 and size. */
export interface DeliverFile {
	path: string;
	/** sha256 hex of the file's bytes. */
	hash: string;
	bytes: number;
}

/** One vendor package's composer autoload, with the mount its files are under. */
export interface DeliverAutoload {
	name: string;
	version: string;
	mount: string;
	autoload: Record<string, unknown>;
}

/**
 * A package to deliver. `DeliveryPackage` from `cms/drupal` satisfies it. `autoload` is either the
 * psr-4, psr-0, classmap and files rules of one vendor package, sent with its name and version, or
 * the declarations a commit carries as they are.
 */
export interface DeliverPackage {
	name?: string;
	/** The name the site's `/modify` route takes for this package. */
	modifyName: string;
	version?: string;
	mount: string;
	autoload?: Record<string, unknown> | readonly DeliverAutoload[];
	files: readonly DeliverFile[];
}

export interface DeliverOptions {
	packages: Iterable<DeliverPackage> | AsyncIterable<DeliverPackage>;
	/**
	 * Reads one file, and is called only for the files the site asks for. Returns the bytes that
	 * `file.hash` was taken from: a caller that hashed decoded text returns that text as UTF-8, not
	 * the bytes on disk, or the site refuses the file.
	 */
	read: (pkg: DeliverPackage, file: DeliverFile) => Promise<Uint8Array>;
	/** Machine names to enable after every upload. */
	enable?: readonly string[];
	/** Modules per enable request. Default 48. */
	enableSize?: number;
	/** The revision label, free text a person reads. */
	label: string;
	/** A local path, a git sha or a tag; recorded on the revision. */
	origin: string;
	/**
	 * `each` checks the boot on every commit. `last` checks only the final commit; when that fails it
	 * undoes what the call committed and sends each package again with its own check. `none` never
	 * checks. Default: `last` where the site can unmount a package, else `each`.
	 */
	verify?: 'each' | 'last' | 'none';
	/** Reads the plan and sizes the batches, then stops. Sends no bytes, commits and enables nothing. */
	dryRun?: boolean;
	/** Stops at the first failed package and lists the rest in `notSent`. */
	stopOnFailure?: boolean;
	/**
	 * What to do when a file is too large to send. `commit` (default) commits the rest, which
	 * removes the file from the site if it was there. `refuse` leaves the package as it was.
	 */
	partial?: 'commit' | 'refuse';
	onEvent?: (event: BuildEvent) => void;
	signal?: AbortSignal;
}

export interface DeliverPlan {
	have: string[];
	want: string[];
	wantBytes: number;
	counts: Record<string, number>;
	rowsWritten: number;
}

export interface DeliverPackageResult {
	/** The site's name for the package. */
	name: string;
	rev: string | null;
	applied: boolean;
	rolledBack: boolean;
	stored: number;
	skipped: number;
	bytes: number;
	/** Blob requests sent, or that would be sent in a dry run. */
	batches: number;
	/** Files committed. */
	files: number;
	/** Files over the site's limit that were left out of the commit. */
	skippedFiles: string[];
	plan: DeliverPlan | null;
	changes: { path: string; kind: string; added?: number; removed?: number }[];
	counts: Record<string, number>;
	conflicts: unknown[];
	missing: unknown[];
	rejected: string[];
	error?: string;
}

export interface DeliverResult {
	ok: boolean;
	/** True only when a commit that ran the boot check succeeded. */
	verified: boolean;
	packages: DeliverPackageResult[];
	enabled: string[];
	failed: { name: string; reason: string }[];
	/** Packages a `stopOnFailure` run did not send. */
	notSent: string[];
	/** Packages a failed final check could not put back. */
	unrestored: string[];
}

interface Reply {
	status: number;
	body: Record<string, unknown>;
	retryAfter: string | null;
}

type Blob = { hash: string; source: string; encoding?: 'base64'; seq?: number; parts?: number };

// room for the request envelope and the commas between blobs
const ENVELOPE_BYTES = 1024;
const BUSY_POLLS = 150;
const DEFAULT_ENABLE_SIZE = 48;
const MAX_RETRY_AFTER_SECONDS = 30;
const TASK = 'deliver';

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

const asStrings = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const numberOf = (value: unknown): number => {
	const n = Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
};

const sizeOf = (blob: Blob) => new TextEncoder().encode(JSON.stringify(blob)).length + 1;

function base64Of(bytes: Uint8Array): string {
	let binary = '';
	for (let at = 0; at < bytes.length; at += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	}
	return btoa(binary);
}

// the site's own words, with any URL removed and no control characters, since they land in a record
function reasonOf(body: Record<string, unknown>, fallback: string): string {
	const error = typeof body['error'] === 'string' ? body['error'] : '';
	const text = error
		.replace(/https?:\/\/\S+/gi, ' ')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 300);
	return text === '' ? fallback : text;
}

// Retry-After is seconds; a site that sends nothing usable gets one second
function pauseOf(retryAfter: string | null): number {
	const seconds = Number(retryAfter);
	if (retryAfter === null || !Number.isFinite(seconds)) return 1000;
	return Math.min(Math.max(seconds, 0), MAX_RETRY_AFTER_SECONDS) * 1000;
}

function declarationsOf(pkg: DeliverPackage): DeliverAutoload[] {
	const rules = pkg.autoload;
	if (Array.isArray(rules)) return [...rules];
	if (rules === undefined || pkg.version === undefined) return [];
	if (!/^(vendor|libraries)\//.test(pkg.mount)) return [];
	return [
		{
			name: pkg.name ?? pkg.modifyName,
			version: pkg.version,
			mount: pkg.mount,
			autoload: rules as Record<string, unknown>
		}
	];
}

async function call(
	site: SiteTarget,
	token: string,
	signal: AbortSignal | undefined,
	method: 'GET' | 'POST',
	path: string,
	params: Record<string, string>,
	body?: unknown
): Promise<Reply> {
	const url = siteUrl(site, path);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	const send =
		site.fetch ?? ((input: Parameters<typeof fetch>[0], o?: RequestInit) => fetch(input, o));
	const timeout = AbortSignal.timeout(site.timeoutMs ?? 30_000);
	let response: Response;
	try {
		response = await send(url.href, {
			method,
			// a redirect would carry the credential to wherever it points
			redirect: 'manual',
			headers: {
				...site.headers,
				authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { 'content-type': 'application/json' })
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal: signal ? AbortSignal.any([timeout, signal]) : timeout
		});
	} catch (cause) {
		throw new BuildsmithError('NetworkFailure', `${url.origin}${path} could not be reached`, {
			cause
		});
	}
	if (response.status === 401 || response.status === 403) {
		throw new BuildsmithError('AuthRequired', `${url.origin}${path} refused the owner token`, {
			remedy: 'the token may have been rotated; recover a new one',
			retrySafe: false,
			detail: { status: response.status }
		});
	}
	const parsed: unknown = await response.json().catch(() => null);
	return {
		status: response.status,
		body: isRecord(parsed) ? parsed : {},
		retryAfter: response.headers.get('retry-after')
	};
}

/**
 * Uploads prepared packages to a running site, then enables modules, and reports what landed. The
 * site answers each step and a refusal is data in the result. Only a rejected token or an
 * unreachable origin throws.
 */
export async function deliverPackages(
	site: SiteTarget,
	token: string,
	options: DeliverOptions
): Promise<DeliverResult> {
	let mode = options.verify ?? 'each';
	const signal = options.signal;
	const sink = createEventSink(options.onEvent);
	const budget = Math.max(1, MAX_BODY_BYTES - ENVELOPE_BYTES);
	const packageCount = Array.isArray(options.packages) ? options.packages.length : undefined;
	const results: DeliverPackageResult[] = [];
	const sentPackages: DeliverPackage[] = [];
	const committed: { name: string; prior: string | null | undefined }[] = [];
	const enableFailed: { name: string; reason: string }[] = [];
	const enabled: string[] = [];
	const unrestored: string[] = [];
	const notSent: string[] = [];
	let verified = false;
	let stopped = false;

	const emit = (message: string, extra: { files?: number; sub?: BuildSub } = {}) =>
		sink.emit({
			task: TASK,
			stage: 'publish',
			severity: 'info',
			message,
			...extra
		});

	const activeOf = async (name: string): Promise<string | null | undefined> => {
		const reply = await call(site, token, signal, 'GET', '/modify', {
			action: 'revisions',
			package: name,
			limit: '1'
		});
		if (reply.status !== 200) return undefined;
		return typeof reply.body['active'] === 'string' ? reply.body['active'] : null;
	};

	const activate = async (name: string, rev: string): Promise<boolean> => {
		const reply = await call(
			site,
			token,
			signal,
			'POST',
			'/modify',
			{ action: 'activate', package: name, rev },
			{}
		);
		return reply.status === 200 && reply.body['ok'] === true;
	};

	const unmount = (name: string) =>
		call(site, token, signal, 'POST', '/modify', { action: 'unmount', package: name }, {});

	// one package, end to end; `checked` says the commit ran the boot check and it passed
	async function deliverOne(
		pkg: DeliverPackage,
		verifyNow: boolean
	): Promise<{ result: DeliverPackageResult; prior?: string | null; checked: boolean }> {
		signal?.throwIfAborted();
		const name = pkg.modifyName;
		const result: DeliverPackageResult = {
			name,
			rev: null,
			applied: false,
			rolledBack: false,
			stored: 0,
			skipped: 0,
			bytes: 0,
			batches: 0,
			files: 0,
			skippedFiles: [],
			plan: null,
			changes: [],
			counts: {},
			conflicts: [],
			missing: [],
			rejected: []
		};
		if (pkg.files.length === 0) {
			result.error = 'the package has no files; a revision with no files would unmount it';
			return { result, checked: false };
		}

		const planned = await call(
			site,
			token,
			signal,
			'POST',
			'/modify',
			{
				action: 'plan',
				package: name
			},
			{
				files: pkg.files.map(({ path, hash, bytes }) => ({ path, hash, bytes }))
			}
		);
		if (planned.status >= 400) {
			result.error = reasonOf(planned.body, `the site refused the plan (${planned.status})`);
			return { result, checked: false };
		}
		const plan: DeliverPlan = {
			have: asStrings(planned.body['have']),
			want: asStrings(planned.body['want']),
			wantBytes: numberOf(planned.body['wantBytes']),
			counts: (planned.body['counts'] as Record<string, number> | undefined) ?? {},
			rowsWritten: numberOf(planned.body['rowsWritten'])
		};
		result.plan = plan;
		const partBytes =
			typeof planned.body['partBytes'] === 'number' ? planned.body['partBytes'] : undefined;
		const maxParts = numberOf(planned.body['maxParts']);
		const wanted = new Set(plan.want);

		// returns false when the site refused the batch, and the package stops there
		const ship = async (blobs: Blob[]): Promise<boolean> => {
			result.batches++;
			if (options.dryRun === true) return true;
			const sent = await call(
				site,
				token,
				signal,
				'POST',
				'/modify',
				{
					action: 'blobs',
					package: name
				},
				{ blobs }
			);
			result.rejected.push(...asStrings(sent.body['rejected']));
			if (sent.status >= 400) {
				result.error = reasonOf(
					sent.body,
					`the site did not take the files (${sent.status})`
				);
				return false;
			}
			result.stored += numberOf(sent.body['stored']);
			result.skipped += numberOf(sent.body['skipped']);
			result.bytes += numberOf(sent.body['bytes']);
			emit(`${name}: sent ${blobs.length} blob(s)`, { files: blobs.length });
			await nextTurn();
			return true;
		};

		let batch: Blob[] = [];
		let size = 0;
		const left = new Set<string>();
		for (const file of pkg.files) {
			if (!wanted.has(file.hash)) continue;
			const raw = await options.read(pkg, file);
			const { source, encoding } = encodeAsset(raw);
			const blob: Blob = { hash: file.hash, source, ...(encoding ? { encoding } : {}) };
			const encoded = sizeOf(blob);
			if (encoded <= budget) {
				if (batch.length > 0 && size + encoded > budget) {
					if (!(await ship(batch))) return { result, checked: false };
					batch = [];
					size = 0;
				}
				batch.push(blob);
				size += encoded;
				continue;
			}
			// a file over one request goes in parts, when the site names a part size and a count it takes
			const parts = partBytes === undefined ? 0 : Math.ceil(raw.length / partBytes);
			if (partBytes === undefined || parts === 0 || parts > maxParts) {
				result.skippedFiles.push(file.path);
				if (options.partial === 'refuse') {
					result.error = `${file.path} is too large to send; the package was not committed`;
					return { result, checked: false };
				}
				left.add(file.path);
				continue;
			}
			if (batch.length > 0) {
				if (!(await ship(batch))) return { result, checked: false };
				batch = [];
				size = 0;
			}
			for (let seq = 0; seq < parts; seq++) {
				const slice = raw.subarray(seq * partBytes, (seq + 1) * partBytes);
				const part: Blob = {
					hash: file.hash,
					source: base64Of(slice),
					encoding: 'base64',
					...(parts > 1 ? { seq, parts } : {})
				};
				if (!(await ship([part]))) return { result, checked: false };
			}
		}
		if (batch.length > 0 && !(await ship(batch))) return { result, checked: false };

		const kept = pkg.files.filter((file) => !left.has(file.path));
		result.files = kept.length;
		if (kept.length === 0) {
			result.error = 'none of its files fit one request; the package was not committed';
			return { result, checked: false };
		}
		if (options.dryRun === true) return { result, checked: false };

		const prior = mode === 'last' ? await activeOf(name) : undefined;
		const autoload = declarationsOf(pkg);
		const commit = await call(
			site,
			token,
			signal,
			'POST',
			'/modify',
			{
				action: 'commit',
				package: name,
				label: options.label,
				origin: options.origin,
				...(verifyNow ? {} : { verify: '0' })
			},
			{
				files: kept.map(({ path, hash }) => ({ path, hash })),
				...(autoload.length > 0 ? { autoload } : {})
			}
		);
		const rev = commit.body['rev'];
		if (typeof rev === 'string') result.rev = rev;
		result.counts = (commit.body['counts'] as Record<string, number> | undefined) ?? {};
		result.changes = Array.isArray(commit.body['changes'])
			? (commit.body['changes'] as DeliverPackageResult['changes'])
			: [];
		result.conflicts = Array.isArray(commit.body['conflicts']) ? commit.body['conflicts'] : [];
		result.missing = Array.isArray(commit.body['missing']) ? commit.body['missing'] : [];
		if (commit.status === 200 && commit.body['ok'] === true) {
			result.applied = true;
			emit(`${name}: committed${verifyNow ? ' and checked' : ''}`);
			return { result, prior, checked: verifyNow };
		}
		result.rolledBack = commit.body['rolledBack'] === true;
		result.error = reasonOf(commit.body, `the site refused the commit (${commit.status})`);
		return { result, prior, checked: false };
	}

	// the package sent last is the one the `last` check runs on
	const step = async (pkg: DeliverPackage, isLast: boolean) => {
		const index = results.length;
		// `last` can only put a new package back on a site that can unmount one, which answers 404 for
		// a package that is not there; a site without the action answers 400. One package is checked
		// the same either way, so it is not asked
		if (index === 0 && !isLast && options.verify === undefined && options.dryRun !== true) {
			if ((await unmount('buildsmith_unmount_probe')).status === 404) mode = 'last';
		}
		const verifyNow = mode === 'each' || (mode === 'last' && isLast);
		const { result, prior, checked } = await deliverOne(pkg, verifyNow);
		results.push(result);
		sentPackages.push(pkg);
		if (result.applied) committed.push({ name: result.name, prior });
		if (checked) verified = true;
		if (result.error !== undefined && options.stopOnFailure === true) stopped = true;
		emit(
			`package ${index + 1}${packageCount === undefined ? '' : ` of ${packageCount}`}: ${result.name}`,
			{
				sub: {
					key: 'modules',
					label: 'packages',
					done: index + 1,
					...(packageCount === undefined ? {} : { total: packageCount }),
					unit: 'modules'
				}
			}
		);
		await nextTurn();
	};

	// one package is held back so the last one is known while the rest stream
	let held: DeliverPackage | undefined;
	for await (const next of options.packages) {
		if (held !== undefined) {
			if (stopped) notSent.push(held.modifyName);
			else await step(held, false);
		}
		held = next;
	}
	if (held !== undefined) {
		if (stopped) notSent.push(held.modifyName);
		else await step(held, true);
	}

	const lastIndex = results.length - 1;
	if (mode === 'last' && !options.dryRun && lastIndex >= 0 && results[lastIndex]!.rolledBack) {
		// the final check rolled back only that commit, and any earlier one may be what broke the boot.
		// Each restore is boot checked too, so it can be refused while the broken one is still in:
		// go round again for as long as something moves
		let left = [...committed].reverse();
		for (let moved = true; moved && left.length > 0;) {
			const kept: typeof left = [];
			for (const done of left) {
				const back =
					typeof done.prior === 'string'
						? await activate(done.name, done.prior)
						: done.prior === null && (await unmount(done.name)).body['ok'] === true;
				if (!back) kept.push(done);
			}
			moved = kept.length < left.length;
			left = kept;
		}
		unrestored.push(...left.map((done) => done.name));
		// then one at a time, so the good ones land and the broken one is named
		verified = false;
		for (const [index, pkg] of sentPackages.entries()) {
			if (unrestored.includes(pkg.modifyName)) continue;
			const again = await deliverOne(pkg, true);
			results[index] = again.result;
			if (again.checked) verified = true;
		}
	}

	// a package refused for a module that comes later gets one more try once the rest have been sent
	if (!stopped && options.dryRun !== true) {
		for (const [index, result] of results.entries()) {
			if (result.error === undefined || result.rolledBack) continue;
			const later = results.slice(index + 1).map((r) => r.name);
			if (!later.some((name) => result.error!.includes(name))) continue;
			const again = await deliverOne(sentPackages[index]!, true);
			results[index] = again.result;
			if (again.checked) verified = true;
		}
	}

	const enabledNames = new Set<string>();
	if (!stopped && options.dryRun !== true) {
		const blocked = new Set(results.filter((r) => r.error !== undefined).map((r) => r.name));
		const modules: string[] = [];
		for (const module of new Set(options.enable ?? [])) {
			if (blocked.has(module)) {
				enableFailed.push({ name: module, reason: 'its package did not upload' });
			} else {
				modules.push(module);
			}
		}
		await enableAll(modules);
	}

	async function enableOne(module: string, rest: string[]): Promise<string | null> {
		for (let poll = 0; poll < BUSY_POLLS; poll++) {
			const reply = await call(site, token, signal, 'POST', '/enable', {
				module,
				...(rest.length > 0 ? { with: rest.join(',') } : {})
			});
			if (reply.status === 202 || reply.body['done'] === false) {
				await new Promise((done) => setTimeout(done, pauseOf(reply.retryAfter)));
				continue;
			}
			if (reply.status === 200 && reply.body['ok'] === true) return null;
			return reasonOf(reply.body, `the site refused to enable ${module} (${reply.status})`);
		}
		return `the site stayed busy with ${module}`;
	}

	async function enableAll(modules: string[]) {
		const size = Math.max(1, Math.floor(options.enableSize ?? DEFAULT_ENABLE_SIZE));
		const groups: string[][] = [];
		for (let start = 0; start < modules.length; start += size) {
			groups.push(modules.slice(start, start + size));
		}
		for (const [index, group] of groups.entries()) {
			signal?.throwIfAborted();
			emit(`enabling ${group.join(', ')}`, {
				sub: {
					key: 'modules',
					label: 'enable',
					done: index,
					total: groups.length,
					unit: 'modules'
				}
			});
			const refused = await enableOne(group[0]!, group.slice(1));
			if (refused === null) {
				for (const module of group) enabledNames.add(module);
				continue;
			}
			// a refused group is retried one module at a time, so each refusal names its module
			for (const module of group) {
				const reason = await enableOne(module, []);
				if (reason === null) enabledNames.add(module);
				else enableFailed.push({ name: module, reason });
			}
		}
	}

	enabled.push(...enabledNames);
	sink.flush();

	const failed = [
		...results
			.filter((r) => r.error !== undefined)
			.map((r) => ({ name: r.name, reason: r.error! })),
		...enableFailed,
		...unrestored.map((name) => ({
			name,
			reason: 'a new package cannot be unmounted by the site; it stays mounted'
		}))
	];
	return {
		ok: failed.length === 0 && notSent.length === 0,
		verified,
		packages: results,
		enabled,
		failed,
		notSent,
		unrestored
	};
}
