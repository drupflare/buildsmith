import { BuildsmithError } from '../../core/errors';
import type { CommitRequest, FileChange } from '../changes';
import type { ProviderContext } from './types';

const CONTROL = /[\u0000-\u001f\u007f]/;
const encoder = new TextEncoder();

/** Refuses a path that is absolute, escapes the repository, or names a `.git` entry. */
export function assertSafePath(path: string): void {
	if (
		!path ||
		path.startsWith('/') ||
		path.includes('\\') ||
		CONTROL.test(path) ||
		path
			.split('/')
			.some(
				(part) =>
					part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git'
			)
	)
		throw new BuildsmithError('PolicyDenied', 'Git path is outside the repository', {
			stage: 'publish',
			remedy: 'use a repository-relative path with no .. or .git component',
			detail: { path }
		});
}

/** Checks every path a request touches and refuses one path used twice. */
export function checkPaths(changes: readonly FileChange[]): void {
	const seen = new Set<string>();
	for (const change of changes) {
		const paths = change.kind === 'rename' ? [change.from, change.to] : [change.path];
		for (const path of paths) {
			assertSafePath(path);
			if (seen.has(path)) throw new TypeError('Duplicate Git path');
			seen.add(path);
		}
	}
}

/** Checks the fields every provider needs before it reads or writes. */
export function checkRequest(request: CommitRequest): void {
	if (
		!request.branch ||
		CONTROL.test(request.branch) ||
		/[ ~^:?*[\\]/.test(request.branch) ||
		request.branch.includes('..') ||
		request.branch.startsWith('/') ||
		request.branch.endsWith('/') ||
		request.branch.endsWith('.lock') ||
		!/^[0-9a-f]{40}$/i.test(request.expectedHead) ||
		!request.message.trim() ||
		request.changes.length === 0
	)
		throw new TypeError('Invalid commit request');
}

/** Encodes bytes as standard base64 without building an intermediate string per byte. */
export function toBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

/** Decodes standard base64, ignoring the line breaks some APIs add. */
export function fromBase64(text: string): Uint8Array {
	return Uint8Array.from(atob(text.replace(/\s/g, '')), (char) => char.charCodeAt(0));
}

/** Current time from the host clock, falling back to `Date.now`. */
export function now(ctx: ProviderContext): number {
	return ctx.host.clock?.() ?? Date.now();
}

/** Builds the `Authorization` header value for a lease that the host supplies for this repository. */
export async function authorize(
	ctx: ProviderContext,
	host: string,
	repo: string,
	purpose: 'read' | 'write'
): Promise<string> {
	const lease = await ctx.host.credentials.lease({ host, purpose, repo });
	if (!lease)
		throw new BuildsmithError(
			'AuthRequired',
			'No credential is available for this repository',
			{
				stage: 'publish',
				remedy: 'lease a credential with write access to this repository'
			}
		);
	if (lease.scheme === 'bearer') return `Bearer ${lease.value}`;
	return `Basic ${toBase64(encoder.encode(lease.value))}`;
}

/** A conflict for a branch that moved since the caller read it. */
export function conflict(detail?: Record<string, unknown>): BuildsmithError {
	return new BuildsmithError('Conflict', 'Git branch moved since expectedHead', {
		stage: 'publish',
		retrySafe: true,
		remedy: 'read head() and rebuild the commit from the new head',
		detail
	});
}

/** A provider reply that does not have the shape the provider documents. */
export function invalidReply(outcome?: 'unknown'): BuildsmithError {
	return new BuildsmithError('NetworkFailure', 'Git provider returned an invalid response', {
		stage: 'publish',
		remedy: 'retry after checking head()',
		detail: outcome ? { outcome } : undefined
	});
}

/** Bytes a request body sends, for the transfer meter. */
function bodyBytes(body: RequestInit['body']): number {
	if (typeof body === 'string') return encoder.encode(body).byteLength;
	if (body instanceof Uint8Array) return body.byteLength;
	return 0;
}

/**
 * Sends one request under the host policy, the meter and the cancellation signal. Redirects are
 * refused. A mutating request that fails at the network or with a 5xx status may have applied,
 * so its error carries `detail.outcome = 'unknown'`.
 */
export async function send(
	ctx: ProviderContext,
	url: string,
	init: RequestInit = {},
	mutation = false
): Promise<Response> {
	if (!ctx.allowRemote(new URL(url)))
		throw new BuildsmithError('PolicyDenied', 'Git host denied by host policy', {
			stage: 'publish',
			remedy: 'allow this host in the host policy'
		});
	ctx.meter.spend('requests');
	const sent = bodyBytes(init.body);
	if (sent) ctx.meter.spend('transfer', sent);
	let response: Response;
	try {
		response = await ctx.host.fetch(url, { ...init, redirect: 'error', signal: ctx.signal });
	} catch (cause) {
		if (ctx.signal?.aborted) throw ctx.signal.reason;
		throw failure(mutation, cause);
	}
	if (mutation && response.status >= 500) {
		await response.body?.cancel();
		throw failure(true);
	}
	return response;
}

function failure(mutation: boolean, cause?: unknown): BuildsmithError {
	return new BuildsmithError(
		'NetworkFailure',
		mutation ? 'Git provider did not confirm the write' : 'Git provider request failed',
		{
			stage: 'publish',
			remedy: mutation ? 'call head() and compare before retrying' : 'retry the call',
			cause,
			detail: mutation ? { outcome: 'unknown' } : undefined
		}
	);
}

/**
 * Maps a non-2xx reply to a typed error. 401 and 403 are `AuthRequired` unless the reply is a rate
 * limit, which is a `NetworkFailure` with `detail.retryAfterMs` when the reply says how long to wait.
 * The message never carries the reply body or any header value.
 */
export async function refusal(ctx: ProviderContext, response: Response): Promise<BuildsmithError> {
	await response.body?.cancel();
	const { status, headers } = response;
	if (
		status === 429 ||
		(status === 403 &&
			(headers.has('retry-after') || headers.get('x-ratelimit-remaining') === '0'))
	)
		return new BuildsmithError('NetworkFailure', 'Git provider rate limit reached', {
			stage: 'publish',
			remedy: 'wait for retryAfterMs and retry',
			detail: { status, retryAfterMs: retryAfterMs(ctx, headers) }
		});
	if (status === 401 || status === 403)
		return new BuildsmithError('AuthRequired', `Git provider answered ${status}`, {
			stage: 'publish',
			remedy: 'lease a credential with write access to this repository'
		});
	if (status === 404)
		return new BuildsmithError(
			'Unsatisfiable',
			'Git provider could not find the repository or branch',
			{
				stage: 'publish',
				remedy: 'check the repository path and the branch name'
			}
		);
	if (status === 422)
		return new BuildsmithError('Unsatisfiable', 'Git provider rejected the request', {
			stage: 'publish',
			remedy: 'check the file paths and content',
			detail: { status }
		});
	return new BuildsmithError('NetworkFailure', `Git provider answered ${status}`, {
		stage: 'publish',
		detail: { status }
	});
}

/** Throws the typed error for a non-2xx reply; does nothing for a 2xx reply. */
export async function ensureOk(ctx: ProviderContext, response: Response): Promise<void> {
	if (!response.ok) throw await refusal(ctx, response);
}

/** Milliseconds to wait from `Retry-After` (seconds) or `X-RateLimit-Reset` (epoch seconds). */
function retryAfterMs(ctx: ProviderContext, headers: Headers): number | undefined {
	const after = Number(headers.get('retry-after'));
	if (headers.has('retry-after') && Number.isFinite(after) && after >= 0) return after * 1000;
	const reset = Number(headers.get('x-ratelimit-reset'));
	if (headers.has('x-ratelimit-reset') && Number.isFinite(reset))
		return Math.max(0, reset * 1000 - now(ctx));
	return undefined;
}

/** Parses a JSON reply. A reply that does not parse after a write means the outcome is unknown. */
export async function readJson(response: Response, mutation = false): Promise<unknown> {
	try {
		return await response.json();
	} catch {
		throw invalidReply(mutation ? 'unknown' : undefined);
	}
}

/** Attaches the commits a split request already created to an error. */
export function withCommits(error: unknown, commits: readonly string[]): unknown {
	if (!(error instanceof BuildsmithError) || commits.length === 0) return error;
	return new BuildsmithError(error.code, error.message, {
		stage: error.stage,
		remedy: error.remedy,
		retrySafe: error.retrySafe,
		cause: error.cause,
		detail: { ...error.detail, commits: [...commits] }
	});
}

/** Splits items into ordered groups by count, and by bytes when a byte ceiling is given. */
export function split<T>(
	items: readonly T[],
	maxChanges: number,
	sizeOf: (item: T) => number,
	maxBytes?: number
): T[][] {
	const groups: T[][] = [];
	let current: T[] = [];
	let bytes = 0;
	for (const change of items) {
		const size = sizeOf(change);
		if (
			current.length > 0 &&
			(current.length >= maxChanges || (maxBytes !== undefined && bytes + size > maxBytes))
		) {
			groups.push(current);
			current = [];
			bytes = 0;
		}
		current.push(change);
		bytes += size;
	}
	if (current.length > 0) groups.push(current);
	return groups;
}

/** Refuses a provider limit that is not a positive integer. */
export function positive(name: string, value: number): number {
	if (!Number.isSafeInteger(value) || value < 1)
		throw new TypeError(`${name} must be a positive integer`);
	return value;
}
