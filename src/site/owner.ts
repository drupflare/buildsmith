import { BuildsmithError } from '../core/errors';
import { sha256Hex } from '../core/hash';

/** A running site, and how to reach it. */
export interface SiteTarget {
	/** `https://host`. Plain http is accepted for localhost only. */
	origin: string;
	/** Default the global `fetch`. */
	fetch?: typeof fetch;
	/** Sent with every request, such as the headers that pass an Access application. */
	headers?: Record<string, string>;
	/** Default 30 s. */
	timeoutMs?: number;
}

/** What `/admin-password` answers. The password is in this reply and nowhere else. */
export interface AdminPassword {
	name: string;
	password: string;
	blocked: boolean;
}

/** One proof of write access to a site's Cloudflare account, for `/recover-token`. */
export interface RecoveryProof {
	/** Sent to the site, never stored. */
	nonce: string;
	/** The `CONFIG_KV` key. It holds only the nonce's hash. */
	key: string;
	value: string;
	ttlSeconds: number;
}

/** Options for {@link recoverOwnerToken}. */
export interface RecoverOptions {
	/** Writes the proof into the site's `CONFIG_KV` namespace. */
	writeProof: (key: string, value: string, ttlSeconds: number) => Promise<void>;
	/** How long to wait for the proof to reach the site. Default 75 s. */
	waitMs?: number;
	/** The first pause; attempt n waits n times this. Default 5 s. */
	intervalMs?: number;
	sleep?: (ms: number) => Promise<void>;
	/** The clock the proof's expiry is set from. Default `Date.now`. */
	now?: () => number;
}

// the worker refuses a client after 12 failures in a minute, so a retry loop stops well short
const MAX_ATTEMPTS = 8;
// kv refuses a shorter expiry
const PROOF_TTL_SECONDS = 60;

interface Reply {
	status: number;
	body: Record<string, unknown>;
	retryAfter: string | null;
}

/** The URL of a site path. A token travels on it, so only https, or plain http on localhost, passes. */
export function siteUrl(site: SiteTarget, path: string): URL {
	const url = new URL(path, site.origin);
	const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
	if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
		throw new BuildsmithError('PolicyDenied', `${url.origin} is not https`, {
			remedy: 'a token or password travels on this call; use the https address'
		});
	}
	return url;
}

async function post(
	site: SiteTarget,
	path: string,
	init: { token?: string; json?: unknown }
): Promise<Reply> {
	const url = siteUrl(site, path);
	const send =
		site.fetch ?? ((input: Parameters<typeof fetch>[0], o?: RequestInit) => fetch(input, o));
	let response: Response;
	try {
		response = await send(url.href, {
			method: 'POST',
			// a redirect would carry the credential to wherever it points
			redirect: 'manual',
			headers: {
				...site.headers,
				...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
				...(init.json === undefined ? {} : { 'content-type': 'application/json' })
			},
			...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
			signal: AbortSignal.timeout(site.timeoutMs ?? 30_000)
		});
	} catch (cause) {
		throw new BuildsmithError('NetworkFailure', `${url.origin}${path} could not be reached`, {
			cause
		});
	}
	const body: unknown = await response.json().catch(() => null);
	return {
		status: response.status,
		body: body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {},
		retryAfter: response.headers.get('retry-after')
	};
}

/**
 * The error for a reply a call cannot use. It quotes the site's reason, never a credential, and
 * carries `status` and `retryAfter` in `detail`.
 */
function refusal(origin: string, path: string, reply: Reply): BuildsmithError {
	const { status, body, retryAfter } = reply;
	const said = typeof body.error === 'string' ? `: ${body.error.slice(0, 200)}` : '';
	const message = `${origin}${path} answered ${status}${said}`;
	const detail = { status, retryAfter };
	if (status === 401 || status === 403) {
		return new BuildsmithError('AuthRequired', message, {
			remedy: 'the token may have been rotated; recover a new one',
			retrySafe: false,
			detail
		});
	}
	if (status === 409) return new BuildsmithError('Conflict', message, { detail });
	if (status === 404 || (status >= 300 && status < 400)) {
		return new BuildsmithError('UnsupportedFeature', message, {
			remedy: 'update the site to a worker that serves this route',
			detail
		});
	}
	return new BuildsmithError('NetworkFailure', message, { retrySafe: status !== 410, detail });
}

const ownerToken = (reply: Reply) =>
	reply.status === 200 && typeof reply.body.ownerToken === 'string'
		? reply.body.ownerToken
		: null;

/**
 * Trades the current owner token for a new one. The old one stops working at once, so store the
 * result before anything else.
 */
export async function rotateOwnerToken(site: SiteTarget, token: string): Promise<string> {
	const reply = await post(site, '/rotate-token', { token });
	const next = ownerToken(reply);
	if (next === null) throw refusal(site.origin, '/rotate-token', reply);
	return next;
}

/** Sets a new admin password on a Drupal site and returns it. Show it once and do not store it. */
export async function resetAdminPassword(site: SiteTarget, token: string): Promise<AdminPassword> {
	const reply = await post(site, '/admin-password', { token });
	const { name, password, blocked } = reply.body;
	if (reply.status !== 200 || typeof password !== 'string') {
		throw refusal(site.origin, '/admin-password', reply);
	}
	return { name: String(name ?? ''), password, blocked: blocked === true };
}

/** A fresh proof for one host. Write `key` and `value` to `CONFIG_KV`, then send `nonce`. */
export function recoveryProof(origin: string, now: number = Date.now()): RecoveryProof {
	const host = new URL(origin).host.toLowerCase();
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replace(/=+$/, '');
	return {
		nonce,
		key: `recover:${host}:${sha256Hex(nonce)}`,
		value: JSON.stringify({ host, exp: now + PROOF_TTL_SECONDS * 1000 }),
		ttlSeconds: PROOF_TTL_SECONDS
	};
}

/**
 * Sends a written proof once and returns the new owner token; the previous one stops working. Null
 * means the proof has not reached the site yet.
 */
export async function presentRecoveryProof(
	site: SiteTarget,
	nonce: string
): Promise<string | null> {
	const reply = await post(site, '/recover-token', { json: { nonce } });
	const token = ownerToken(reply);
	if (token !== null) return token;
	if (reply.status === 404 && reply.body.reason === 'unknown') return null;
	throw refusal(site.origin, '/recover-token', reply);
}

/**
 * Replaces a lost owner token by proving write access to the site's Cloudflare account. The caller
 * says how the proof reaches KV, through wrangler or the API.
 */
export async function recoverOwnerToken(
	site: SiteTarget,
	options: RecoverOptions
): Promise<string> {
	const proof = recoveryProof(site.origin, options.now?.());
	await options.writeProof(proof.key, proof.value, proof.ttlSeconds);
	const sleep = options.sleep ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)));
	const interval = options.intervalMs ?? 5_000;
	let waited = 0;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		const found = await presentRecoveryProof(site, proof.nonce);
		if (found) return found;
		waited += interval * attempt;
		if (waited > (options.waitMs ?? 75_000)) break;
		await sleep(interval * attempt);
	}
	throw new BuildsmithError('NetworkFailure', `the proof did not reach ${site.origin}`, {
		remedy: 'run the recovery again; each run writes a new proof'
	});
}
