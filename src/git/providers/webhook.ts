import type { ForgeKind } from './forge';

/** How a delivery was authenticated, so a site can tell a signature from a shared token. */
export type WebhookProof = 'hmac-sha256' | 'hmac-sha1' | 'shared-secret' | 'none';

/** The result of verifying one delivery. */
export interface WebhookVerdict {
	ok: boolean;
	proof: WebhookProof;
	reason?: string;
}

/** Options for {@link verifyWebhook}. */
export interface WebhookOptions {
	/** Epoch milliseconds for the timestamp check. Defaults to `Date.now()`. */
	now?: number;
	/** Largest gap in seconds between a Standard Webhooks timestamp and now. Defaults to 300. */
	toleranceSeconds?: number;
}

/** A push branch update. `before` and `after` are null when the payload names no commit. */
export interface PushEvent {
	kind: 'push';
	branch: string;
	before: string | null;
	after: string | null;
	deleted: boolean;
}

/** A pull or merge request event with the head commit it names. */
export interface PullEvent {
	kind: 'pull';
	branch: string;
	sha: string | null;
	action: string;
}

/** A parsed delivery. Anything that is not a push or pull request is `other`. */
export type HookEvent = PushEvent | PullEvent | { kind: 'other'; action: string };

const encoder = new TextEncoder();
const HEX = /^[0-9a-f]+$/i;

const refuse = (proof: WebhookProof, reason: string): WebhookVerdict => ({
	ok: false,
	proof,
	reason
});

function hexBytes(text: string, length: number): Uint8Array<ArrayBuffer> | undefined {
	if (text.length !== length * 2 || !HEX.test(text)) return undefined;
	return Uint8Array.from({ length }, (_, i) => Number.parseInt(text.slice(i * 2, i * 2 + 2), 16));
}

function base64Bytes(text: string): Uint8Array<ArrayBuffer> | undefined {
	try {
		return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
	} catch {
		return undefined;
	}
}

// webcrypto's verify is constant-time for digests; this covers the shared token only.
function sameText(a: string, b: string): boolean {
	const x = encoder.encode(a);
	const y = encoder.encode(b);
	let diff = x.length ^ y.length;
	for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
	return diff === 0;
}

async function hmacOk(
	key: Uint8Array<ArrayBuffer>,
	message: string,
	digest: Uint8Array<ArrayBuffer>,
	hash: 'SHA-256' | 'SHA-1'
): Promise<boolean> {
	const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash }, false, [
		'verify'
	]);
	return crypto.subtle.verify('HMAC', cryptoKey, digest, encoder.encode(message));
}

async function hmacHeader(
	secret: string,
	body: string,
	sent: string,
	method: 'sha256' | 'sha1'
): Promise<WebhookVerdict> {
	const proof: WebhookProof = method === 'sha1' ? 'hmac-sha1' : 'hmac-sha256';
	if (!sent.startsWith(`${method}=`)) return refuse(proof, `signature is not ${method}`);
	const digest = hexBytes(sent.slice(method.length + 1), method === 'sha1' ? 20 : 32);
	if (digest === undefined) return refuse(proof, 'signature is malformed');
	const ok = await hmacOk(
		encoder.encode(secret),
		body,
		digest,
		method === 'sha1' ? 'SHA-1' : 'SHA-256'
	);
	return ok ? { ok: true, proof } : refuse(proof, 'signature did not match');
}

// the Standard Webhooks signature covers `id.timestamp.body`, so a replay outside the tolerance fails
async function standardWebhook(
	id: string,
	timestamp: string,
	signature: string,
	body: string,
	secret: string,
	options: WebhookOptions
): Promise<WebhookVerdict> {
	const proof: WebhookProof = 'hmac-sha256';
	const now = Math.floor((options.now ?? Date.now()) / 1000);
	const tolerance = options.toleranceSeconds ?? 300;
	if (!/^\d+$/.test(timestamp) || Math.abs(now - Number(timestamp)) > tolerance)
		return refuse(proof, 'timestamp is outside the tolerance');
	// a `whsec_` token is the base64 of the key; an empty key is refused by WebCrypto
	const key = base64Bytes(secret.startsWith('whsec_') ? secret.slice(6) : secret);
	if (key === undefined || key.length === 0) return refuse(proof, 'secret is not base64');
	const message = `${id}.${timestamp}.${body}`;
	for (const candidate of signature.split(' ')) {
		const [version, value = ''] = candidate.split(',');
		if (version !== 'v1') continue;
		const digest = base64Bytes(value);
		if (digest !== undefined && (await hmacOk(key, message, digest, 'SHA-256')))
			return { ok: true, proof };
	}
	return refuse(proof, 'no signature in the list matched');
}

/**
 * Verifies one webhook delivery against the secret it was registered with. A missing secret or a
 * missing authentication header refuses the delivery. Signatures are checked with WebCrypto's HMAC
 * verify, and the GitLab shared token is compared without stopping at the first differing byte.
 *
 * A signature does not identify a delivery, so a byte-identical replay still verifies. A caller that
 * must process each delivery once keeps the delivery ID the forge sends (`X-GitHub-Delivery` for
 * GitHub) and refuses a repeat. Standard Webhooks deliveries from GitLab carry a timestamp, which this
 * function bounds.
 *
 * @param provider - The forge that sent the delivery.
 * @param headers - The delivery's headers.
 * @param body - The raw request body, as received.
 * @param secret - The secret the hook was registered with. Empty refuses every delivery.
 * @param options - The clock and tolerance for the Standard Webhooks timestamp.
 * @returns Whether the delivery verified, and how.
 * @since 0.1.0
 */
export async function verifyWebhook(
	provider: ForgeKind,
	headers: Headers,
	body: string,
	secret: string,
	options: WebhookOptions = {}
): Promise<WebhookVerdict> {
	if (secret === '') return refuse('none', 'no secret is configured');

	if (provider === 'github' || provider === 'gitea') {
		const sent = headers.get('x-hub-signature-256');
		if (sent === null) return refuse('none', 'no X-Hub-Signature-256 on the delivery');
		return hmacHeader(secret, body, sent, 'sha256');
	}

	if (provider === 'bitbucket') {
		const sent = headers.get('x-hub-signature');
		if (sent === null) return refuse('none', 'no X-Hub-Signature on the delivery');
		// the docs say sha256 but the method is read from the header, so it can change
		const [method = ''] = sent.split('=');
		if (method !== 'sha256' && method !== 'sha1')
			return refuse('none', 'signature method is not sha256 or sha1');
		return hmacHeader(secret, body, sent, method);
	}

	const id = headers.get('webhook-id');
	const timestamp = headers.get('webhook-timestamp');
	const signature = headers.get('webhook-signature');
	if (id !== null && timestamp !== null && signature !== null)
		return standardWebhook(id, timestamp, signature, body, secret, options);
	const token = headers.get('x-gitlab-token');
	if (token === null) return refuse('none', 'no X-Gitlab-Token');
	return sameText(token, secret)
		? { ok: true, proof: 'shared-secret' }
		: refuse('shared-secret', 'token did not match');
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object';
const obj = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const orNull = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' ? value : null;

// forges write an all-zero commit ID for "none", as on a branch creation or deletion
const commitId = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' && !/^0+$/.test(value) ? value : null;

const bare = (ref: string): string => ref.replace(/^refs\/heads\//, '');

/**
 * Reads the branch updates and pull request events out of one verified delivery. Bitbucket batches
 * every ref a push moved into `push.changes`, so one delivery can yield several events.
 *
 * @param provider - The forge that sent the delivery.
 * @param headers - The delivery's headers, which name the event.
 * @param payload - The parsed JSON body.
 * @returns The events, in delivery order. Empty when a push names no ref.
 * @since 0.1.0
 */
export function readWebhookEvents(
	provider: ForgeKind,
	headers: Headers,
	payload: unknown
): HookEvent[] {
	const body = obj(payload);

	if (provider === 'bitbucket') {
		const key = headers.get('x-event-key') ?? '';
		if (key === 'repo:push')
			return list(obj(body.push).changes).map((raw) => {
				const change = obj(raw);
				const next = change.new === null ? null : obj(change.new);
				const old = obj(change.old);
				// a tag named like a branch must not read as a branch push
				if (text((next ?? old).type) !== 'branch') return { kind: 'other', action: key };
				return {
					kind: 'push',
					// a deleted branch has no `new`, so its name comes from `old`
					branch: text(next?.name) || text(old.name),
					before: commitId(obj(old.target).hash),
					after: next === null ? null : commitId(obj(next.target).hash),
					deleted: next === null
				};
			});
		if (key.startsWith('pullrequest:')) {
			const pr = obj(body.pullrequest);
			return [
				{
					kind: 'pull',
					branch: text(obj(obj(pr.source).branch).name),
					sha: orNull(obj(obj(pr.source).commit).hash),
					action: key.slice('pullrequest:'.length)
				}
			];
		}
		return [{ kind: 'other', action: key }];
	}

	if (provider === 'gitlab') {
		const event = headers.get('x-gitlab-event') ?? '';
		if (event === 'Push Hook') {
			if (!text(body.ref).startsWith('refs/heads/'))
				return [{ kind: 'other', action: event }];
			const after = commitId(body.after);
			return [
				{
					kind: 'push',
					branch: bare(text(body.ref)),
					before: commitId(body.before),
					after: commitId(body.checkout_sha) ?? after,
					deleted: after === null
				}
			];
		}
		if (event === 'Merge Request Hook') {
			const at = obj(body.object_attributes);
			return [
				{
					kind: 'pull',
					branch: text(at.source_branch),
					sha: orNull(obj(at.last_commit).id),
					action: text(at.action) || 'update'
				}
			];
		}
		return [{ kind: 'other', action: event }];
	}

	const event = headers.get(provider === 'gitea' ? 'x-gitea-event' : 'x-github-event') ?? '';
	if (event === 'push' && !text(body.ref).startsWith('refs/heads/'))
		return [{ kind: 'other', action: event }];
	if (event === 'push')
		return [
			{
				kind: 'push',
				branch: bare(text(body.ref)),
				before: commitId(body.before),
				after: commitId(body.after),
				deleted: body.deleted === true
			}
		];
	if (event === 'pull_request') {
		const pr = obj(body.pull_request);
		return [
			{
				kind: 'pull',
				branch: text(obj(pr.head).ref),
				sha: orNull(obj(pr.head).sha),
				action: text(body.action) || 'synchronize'
			}
		];
	}
	return [{ kind: 'other', action: event }];
}
