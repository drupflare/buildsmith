import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import { gitObjectId } from '../core/hash';
import type { Host } from '../core/types';
import type { GitObject } from './objects';
import { packStream } from './packwrite';
import { encodePacket, flush, joinPackets, pktParser, pktReader } from './pktline';
import type { GitPushObject } from './push';
import { parseRefAdvertisement, type RefAdvertisement } from './refs';
import { publicHttpsRemote } from './transport/http';
import { parseCommitObject } from './trees';

/** Options shared by the calls that talk to a remote. */
export interface RemoteOptions {
	host: Pick<Host, 'fetch' | 'credentials'>;
	meter: BudgetMeter;
	/** Host policy for the remote. Defaults to `publicHttpsRemote`. */
	allowRemote?: (url: URL) => boolean;
	signal?: AbortSignal;
}

/** Options for {@link pushCommit}. */
export interface PushCommitOptions extends RemoteOptions {
	/** HTTPS clone URL with no credentials in it. */
	remote: string;
	/** Branch name without `refs/heads/`. */
	branch: string;
	/** The commit the branch must point at. The push fails with `Conflict` when it has moved. */
	expectedHead: string;
	/** The new commit. Its only parent must be `expectedHead`. */
	commit: GitObject;
	/** The new blobs and trees the commit needs. */
	objects: readonly GitPushObject[];
}

/** What a push that the remote accepted returns. */
export interface PushResult {
	commit: string;
	/** Progress lines the server sent on side-band channel 2, such as hook output. */
	progress: string[];
}

const OID = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
/** Ref-race reasons. They are Conflict even when the text also names a policy word. */
const RACE_REASON =
	/stale info|failed to update ref|cannot lock ref|fetch first|non-fast-forward|reference already exists/i;
const POLICY_REASON = /hook|deny|denied|protect|permission/i;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Pushes one commit to a branch over smart HTTP receive-pack. The server checks the old value
 * atomically, so the push is a direct update from `expectedHead` to the new commit: no force, no
 * delete, and no retry. Throws `Conflict` (retry safe) when the branch is not at `expectedHead`,
 * before any pack is sent, or when the server refused the update because the branch moved.
 * Throws `PolicyDenied` for a hook or permission refusal, with the server text in `detail.server`.
 * Throws `IntegrityMismatch` when the server could not unpack the pack. Throws `NetworkFailure`
 * with `detail.outcome` set to `'unknown'` when the outcome is not known, such as a dropped
 * connection after the body was sent; call {@link queryRemoteHead} before retrying in that case.
 * Throws TypeError for malformed input, including a commit whose ID does not match its bytes or
 * whose parent is not `expectedHead`.
 */
export async function pushCommit(options: PushCommitOptions): Promise<PushResult> {
	const { remote, branch, expectedHead, commit, objects, meter, signal } = options;
	const ref = refName(branch);
	if (!OID.test(expectedHead)) throw new TypeError('expectedHead must be a full object ID');
	if (commit.type !== 'commit' || commit.id !== gitObjectId('commit', commit.data))
		throw new TypeError('The commit ID does not match its bytes');
	const { parents } = parseCommitObject(commit.data);
	if (parents.length !== 1 || parents[0] !== expectedHead)
		throw new TypeError('Commit must be a direct child of the expected head');
	if (objects.some((object) => object.type === 'commit'))
		throw new TypeError('Pass the commit separately from the other objects');

	const url = remoteUrl(remote, options.allowRemote);
	const advertised = await discover(url, options);
	const head = advertised.refs.get(ref);
	if (head !== expectedHead)
		throw new BuildsmithError(
			'Conflict',
			`${ref} is at ${head ?? 'no commit'}, not ${expectedHead}`,
			{
				stage: 'publish',
				remedy: 'fetch the branch, rebase the change onto it and push again',
				retrySafe: true,
				detail: { ref, expectedHead, actual: head ?? null }
			}
		);
	for (const capability of ['report-status', 'side-band-64k']) {
		if (!advertised.capabilities.includes(capability))
			throw new BuildsmithError(
				'UnsupportedFeature',
				`The remote does not offer ${capability}`,
				{
					stage: 'publish',
					remedy: 'push to a host that supports receive-pack side-band-64k'
				}
			);
	}

	const command = encodePacket(
		`${expectedHead.toLowerCase()} ${commit.id} ${ref}\0report-status side-band-64k\n`
	);
	const pack = packStream([...objects, commit], { meter });
	const body = prefixed(joinPackets([command, flush]), pack.stream);

	meter.spend('requests');
	const base = url.href.replace(/\/+$/, '');
	let response: Response;
	try {
		response = await options.host.fetch(`${base}/git-receive-pack`, {
			method: 'POST',
			headers: {
				...(await authHeaders(url, options)),
				'content-type': 'application/x-git-receive-pack-request',
				accept: 'application/x-git-receive-pack-result'
			},
			body,
			duplex: 'half',
			redirect: 'error',
			signal
		} as RequestInit);
	} catch (error) {
		throw unknownOutcome(error);
	}
	if (!response.ok) {
		await response.body?.cancel();
		if (response.status === 401 || response.status === 403) throw refused(response.status);
		throw unknownOutcome(new Error(`Git receive-pack answered ${response.status}`));
	}

	let reply: Reply;
	try {
		reply = await readReply(response.body, meter);
	} catch (error) {
		throw unknownOutcome(error);
	}
	classify(reply.report, ref);
	return { commit: commit.id, progress: reply.progress };
}

/**
 * Reads the value of a branch on the remote, or undefined when the branch does not exist. Use it
 * to settle an outcome that {@link pushCommit} reported as unknown.
 */
export async function queryRemoteHead(
	remote: string,
	branch: string,
	options: RemoteOptions
): Promise<string | undefined> {
	const ref = refName(branch);
	const advertised = await discover(remoteUrl(remote, options.allowRemote), options);
	return advertised.refs.get(ref);
}

function refName(branch: string): string {
	if (
		!BRANCH.test(branch) ||
		branch.includes('..') ||
		branch.includes('//') ||
		branch.endsWith('/') ||
		branch.endsWith('.') ||
		branch.endsWith('.lock')
	)
		throw new TypeError(`Invalid branch name ${JSON.stringify(branch)}`);
	return `refs/heads/${branch}`;
}

function remoteUrl(remote: string, allowRemote: RemoteOptions['allowRemote']): URL {
	let url: URL;
	try {
		url = new URL(remote);
	} catch {
		throw new TypeError('Invalid Git remote URL');
	}
	if (url.protocol !== 'https:' || url.username || url.password)
		throw new BuildsmithError(
			'PolicyDenied',
			'Git remotes must use https with no credentials in the URL',
			{
				stage: 'publish',
				remedy: 'use the plain https clone URL and let the host supply credentials'
			}
		);
	if (!(allowRemote ?? publicHttpsRemote)(new URL(url.href)))
		throw new BuildsmithError('PolicyDenied', 'Git remote denied by host policy', {
			stage: 'publish',
			remedy: 'allow this host in the host policy'
		});
	return url;
}

async function discover(url: URL, options: RemoteOptions): Promise<RefAdvertisement> {
	options.meter.spend('requests');
	let response: Response;
	try {
		response = await options.host.fetch(
			`${url.href.replace(/\/+$/, '')}/info/refs?service=git-receive-pack`,
			{ headers: await authHeaders(url, options), redirect: 'error', signal: options.signal }
		);
	} catch (error) {
		throw new BuildsmithError('NetworkFailure', 'Git receive-pack discovery failed', {
			stage: 'publish',
			cause: error
		});
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw refused(response.status);
	}
	return parseRefAdvertisement(
		(response.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() })).pipeThrough(
			metered(options.meter)
		)
	);
}

async function authHeaders(url: URL, options: RemoteOptions): Promise<Record<string, string>> {
	const repo = url.pathname
		.replace(/\/+$/, '')
		.replace(/^\//, '')
		.replace(/\.git$/, '');
	const lease = await options.host.credentials.lease({ host: url.host, purpose: 'write', repo });
	if (!lease) return {};
	if (lease.scheme === 'bearer') return { authorization: `Bearer ${lease.value}` };
	let binary = '';
	for (const byte of encoder.encode(lease.value)) binary += String.fromCharCode(byte);
	return { authorization: `Basic ${btoa(binary)}` };
}

function refused(status: number): BuildsmithError {
	if (status === 401)
		return new BuildsmithError('AuthRequired', 'Git remote answered 401', {
			stage: 'publish',
			remedy: 'lease a credential with write access to this repository'
		});
	if (status === 403)
		return new BuildsmithError('PolicyDenied', 'Git remote answered 403', {
			stage: 'publish',
			remedy: 'the credential may not write to this repository'
		});
	return new BuildsmithError('NetworkFailure', `Git remote answered ${status}`, {
		stage: 'publish'
	});
}

function unknownOutcome(cause: unknown): BuildsmithError {
	return new BuildsmithError(
		'NetworkFailure',
		'The remote may or may not have applied the push',
		{
			stage: 'publish',
			remedy: 'call queryRemoteHead to see what the branch holds before retrying',
			retrySafe: false,
			detail: { outcome: 'unknown' },
			cause
		}
	);
}

/** What the server said: side-band progress, and the report-status lines from channel 1. */
interface Reply {
	progress: string[];
	report: string[];
}

/** Reads the side-band stream. Channel 1 carries the report, 2 progress, and 3 a fatal server error. */
async function readReply(
	body: ReadableStream<Uint8Array> | null,
	meter: BudgetMeter
): Promise<Reply> {
	const progress: string[] = [];
	const report: Uint8Array[] = [];
	if (!body) return { progress, report: [] };
	for await (const event of pktReader(body.pipeThrough(metered(meter)))) {
		if (event.kind !== 'data') continue;
		const channel = event.data[0];
		const payload = event.data.subarray(1);
		if (channel === 1) report.push(payload);
		else if (channel === 2) progress.push(...progressLines(payload));
		else if (channel === 3) throw new Error(`remote: ${decoder.decode(payload).trim()}`);
		else throw new Error(`unknown side-band channel ${channel ?? 'none'}`);
	}

	const parser = pktParser();
	const events = parser.push(joinPackets(report));
	parser.finish();
	const lines: string[] = [];
	for (const event of events) {
		if (event.kind === 'data') lines.push(decoder.decode(event.data).replace(/\n$/, ''));
	}
	return { progress, report: lines };
}

function progressLines(payload: Uint8Array): string[] {
	return decoder
		.decode(payload)
		.split(/[\r\n]+/)
		.map((line) => line.trim())
		.filter((line) => line !== '');
}

/**
 * Throws the error for a report that does not show the branch updated. An `ng` reason is checked
 * for a ref race first (Conflict), then for a policy word (PolicyDenied), and any other reason is
 * a Conflict, since the server gave no sign that policy applies.
 */
function classify(lines: readonly string[], ref: string): void {
	const unpack = lines.find((line) => line.startsWith('unpack '));
	if (unpack !== undefined && unpack !== 'unpack ok')
		throw new BuildsmithError(
			'IntegrityMismatch',
			`The remote could not unpack the push: ${unpack.slice(7)}`,
			{
				stage: 'publish',
				remedy: 'the pack was damaged or incomplete; rebuild the commit and push again',
				detail: { outcome: 'rejected', server: unpack }
			}
		);
	const refused = lines.find((line) => line.startsWith('ng '));
	if (refused !== undefined) {
		const rest = refused.slice(3);
		const reason = rest.slice(rest.indexOf(' ') + 1);
		const policy = !RACE_REASON.test(reason) && POLICY_REASON.test(reason);
		throw new BuildsmithError(
			policy ? 'PolicyDenied' : 'Conflict',
			`The remote refused ${ref}: ${reason}`,
			{
				stage: 'publish',
				remedy: policy
					? 'ask the host to allow this push'
					: 'fetch the branch, rebase the change onto it and push again',
				retrySafe: !policy,
				detail: { outcome: 'rejected', server: refused }
			}
		);
	}
	if (!lines.includes(`ok ${ref}`))
		throw unknownOutcome(new Error('The remote sent no status for the branch'));
}

/** Sends `prefix` and then everything `body` yields. */
function prefixed(
	prefix: Uint8Array,
	body: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	let sent = false;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (!sent) {
				sent = true;
				controller.enqueue(prefix);
				return;
			}
			const { done, value } = await reader.read();
			if (done) controller.close();
			else controller.enqueue(value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		}
	});
}

function metered(meter: BudgetMeter): TransformStream<Uint8Array, Uint8Array> {
	return new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			meter.spend('transfer', chunk.byteLength);
			controller.enqueue(chunk);
		}
	});
}
