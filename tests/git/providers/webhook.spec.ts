import { describe, expect, it } from 'vitest';
import { readWebhookEvents, verifyWebhook } from '../../../src/git/providers/webhook';

const enc = new TextEncoder();
const body = JSON.stringify({ ref: 'refs/heads/main', after: 'b'.repeat(40) });
const NOW = 1_700_000_000_000;
const TS = String(Math.floor(NOW / 1000));

function hex(bytes: ArrayBuffer): string {
	return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmac(
	key: Uint8Array,
	message: string,
	hash: 'SHA-256' | 'SHA-1'
): Promise<ArrayBuffer> {
	const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash }, false, [
		'sign'
	]);
	return crypto.subtle.sign('HMAC', cryptoKey, enc.encode(message));
}

async function hexSig(secret: string, message: string, hash: 'SHA-256' | 'SHA-1' = 'SHA-256') {
	return hex(await hmac(enc.encode(secret), message, hash));
}

const headers = (init: Record<string, string>) => new Headers(init);

describe('verifyWebhook for GitHub and Gitea', () => {
	const secret = 'hook-secret';

	it('accepts a delivery signed with the secret', async () => {
		const sig = `sha256=${await hexSig(secret, body)}`;
		for (const provider of ['github', 'gitea'] as const) {
			expect(
				await verifyWebhook(provider, headers({ 'x-hub-signature-256': sig }), body, secret)
			).toEqual({ ok: true, proof: 'hmac-sha256' });
		}
	});

	it('refuses a bad signature and a body changed after signing', async () => {
		const sig = `sha256=${await hexSig(secret, body)}`;
		const wrong = await verifyWebhook(
			'github',
			headers({ 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` }),
			body,
			secret
		);
		expect(wrong).toMatchObject({
			ok: false,
			proof: 'hmac-sha256',
			reason: 'signature did not match'
		});
		const altered = await verifyWebhook(
			'github',
			headers({ 'x-hub-signature-256': sig }),
			body + ' ',
			secret
		);
		expect(altered.ok).toBe(false);
	});

	it('refuses a missing signature header', async () => {
		expect(await verifyWebhook('github', headers({}), body, secret)).toMatchObject({
			ok: false,
			proof: 'none'
		});
	});

	it('refuses a SHA-1 signature, which these forges do not send', async () => {
		const sig = `sha1=${await hexSig(secret, body, 'SHA-1')}`;
		expect(
			(await verifyWebhook('github', headers({ 'x-hub-signature-256': sig }), body, secret))
				.ok
		).toBe(false);
	});

	it('refuses everything when no secret is configured, even a valid signature', async () => {
		const sig = `sha256=${await hexSig(secret, body)}`;
		expect(
			await verifyWebhook('github', headers({ 'x-hub-signature-256': sig }), body, '')
		).toMatchObject({
			ok: false,
			proof: 'none',
			reason: 'no secret is configured'
		});
	});

	it('accepts a replayed body, since a signature does not identify a delivery', async () => {
		const sig = headers({ 'x-hub-signature-256': `sha256=${await hexSig(secret, body)}` });
		expect((await verifyWebhook('github', sig, body, secret)).ok).toBe(true);
		expect((await verifyWebhook('github', sig, body, secret)).ok).toBe(true);
	});
});

describe('verifyWebhook for Bitbucket', () => {
	const secret = 'bb-secret';

	it('accepts sha256 and sha1 signatures and records which one answered', async () => {
		const s256 = await verifyWebhook(
			'bitbucket',
			headers({ 'x-hub-signature': `sha256=${await hexSig(secret, body)}` }),
			body,
			secret
		);
		expect(s256).toEqual({ ok: true, proof: 'hmac-sha256' });
		const s1 = await verifyWebhook(
			'bitbucket',
			headers({ 'x-hub-signature': `sha1=${await hexSig(secret, body, 'SHA-1')}` }),
			body,
			secret
		);
		expect(s1).toEqual({ ok: true, proof: 'hmac-sha1' });
	});

	it('refuses an unknown method, a bad digest and a missing header', async () => {
		const unknown = await verifyWebhook(
			'bitbucket',
			headers({ 'x-hub-signature': `md5=${'0'.repeat(32)}` }),
			body,
			secret
		);
		expect(unknown.ok).toBe(false);
		const bad = await verifyWebhook(
			'bitbucket',
			headers({ 'x-hub-signature': `sha256=${'0'.repeat(64)}` }),
			body,
			secret
		);
		expect(bad).toMatchObject({ ok: false, reason: 'signature did not match' });
		expect(await verifyWebhook('bitbucket', headers({}), body, secret)).toMatchObject({
			ok: false,
			proof: 'none'
		});
	});
});

describe('verifyWebhook for GitLab', () => {
	const key = 'a-key-for-the-tests-1234567890';
	const token = `whsec_${btoa(key)}`;
	const keyBytes = enc.encode(key);

	async function standard(id: string, timestamp: string, payload: string): Promise<string> {
		const digest = new Uint8Array(
			await hmac(keyBytes, `${id}.${timestamp}.${payload}`, 'SHA-256')
		);
		return `v1,${btoa(String.fromCharCode(...digest))}`;
	}

	it('verifies a Standard Webhooks signature inside the tolerance', async () => {
		const sig = await standard('msg_1', TS, body);
		const verdict = await verifyWebhook(
			'gitlab',
			headers({ 'webhook-id': 'msg_1', 'webhook-timestamp': TS, 'webhook-signature': sig }),
			body,
			token,
			{ now: NOW }
		);
		expect(verdict).toEqual({ ok: true, proof: 'hmac-sha256' });
	});

	it('refuses a replayed delivery whose timestamp is outside the tolerance', async () => {
		const old = String(Math.floor(NOW / 1000) - 301);
		const sig = await standard('msg_1', old, body);
		const verdict = await verifyWebhook(
			'gitlab',
			headers({ 'webhook-id': 'msg_1', 'webhook-timestamp': old, 'webhook-signature': sig }),
			body,
			token,
			{ now: NOW }
		);
		expect(verdict).toMatchObject({ ok: false, reason: 'timestamp is outside the tolerance' });
	});

	it('refuses a future timestamp outside the tolerance and a signature over another id', async () => {
		const future = String(Math.floor(NOW / 1000) + 301);
		const sig = await standard('msg_1', future, body);
		expect(
			(
				await verifyWebhook(
					'gitlab',
					headers({
						'webhook-id': 'msg_1',
						'webhook-timestamp': future,
						'webhook-signature': sig
					}),
					body,
					token,
					{ now: NOW }
				)
			).ok
		).toBe(false);
		const other = await standard('msg_2', TS, body);
		expect(
			await verifyWebhook(
				'gitlab',
				headers({
					'webhook-id': 'msg_1',
					'webhook-timestamp': TS,
					'webhook-signature': other
				}),
				body,
				token,
				{ now: NOW }
			)
		).toMatchObject({ ok: false, reason: 'no signature in the list matched' });
	});

	it('refuses a secret that is not base64 without throwing', async () => {
		const verdict = await verifyWebhook(
			'gitlab',
			headers({
				'webhook-id': 'msg_1',
				'webhook-timestamp': TS,
				'webhook-signature': 'v1,AAAA'
			}),
			body,
			'whsec_!!not-base64!!',
			{ now: NOW }
		);
		expect(verdict).toMatchObject({ ok: false, reason: 'secret is not base64' });
	});

	it('accepts the plain shared token of an older install', async () => {
		const verdict = await verifyWebhook(
			'gitlab',
			headers({ 'x-gitlab-token': 'shared' }),
			body,
			'shared'
		);
		expect(verdict).toEqual({ ok: true, proof: 'shared-secret' });
	});

	it('refuses a wrong shared token, a missing one, and an empty secret', async () => {
		expect(
			await verifyWebhook('gitlab', headers({ 'x-gitlab-token': 'nope' }), body, 'shared')
		).toMatchObject({
			ok: false,
			proof: 'shared-secret',
			reason: 'token did not match'
		});
		expect(await verifyWebhook('gitlab', headers({}), body, 'shared')).toMatchObject({
			ok: false,
			proof: 'none'
		});
		expect(
			await verifyWebhook('gitlab', headers({ 'x-gitlab-token': '' }), body, '')
		).toMatchObject({ ok: false });
	});
});

describe('readWebhookEvents', () => {
	const sha = 'c'.repeat(40);

	it('reads a GitHub push with its branch, shas and deletion flag', () => {
		const events = readWebhookEvents('github', headers({ 'x-github-event': 'push' }), {
			ref: 'refs/heads/main',
			before: 'a'.repeat(40),
			after: sha,
			deleted: false
		});
		expect(events).toEqual([
			{ kind: 'push', branch: 'main', before: 'a'.repeat(40), after: sha, deleted: false }
		]);
	});

	it('reads an all-zero before or after as null, since it names no commit', () => {
		const events = readWebhookEvents('github', headers({ 'x-github-event': 'push' }), {
			ref: 'refs/heads/new',
			before: '0'.repeat(40),
			after: sha,
			deleted: false
		});
		expect(events).toEqual([
			{ kind: 'push', branch: 'new', before: null, after: sha, deleted: false }
		]);
	});

	it('reads a GitHub pull request event from its head', () => {
		const events = readWebhookEvents('github', headers({ 'x-github-event': 'pull_request' }), {
			action: 'opened',
			pull_request: { head: { ref: 'feat', sha } }
		});
		expect(events).toEqual([{ kind: 'pull', branch: 'feat', sha, action: 'opened' }]);
	});

	it('reads a Gitea push the same way, from its own event header', () => {
		const events = readWebhookEvents('gitea', headers({ 'x-gitea-event': 'push' }), {
			ref: 'refs/heads/dev',
			before: null,
			after: sha
		});
		expect(events).toEqual([
			{ kind: 'push', branch: 'dev', before: null, after: sha, deleted: false }
		]);
	});

	it('reports an unlabelled delivery as other, rather than guessing its type from the body', () => {
		expect(
			readWebhookEvents('github', headers({}), { ref: 'refs/heads/main', after: sha })
		).toEqual([{ kind: 'other', action: '' }]);
	});

	it('reads GitLab push and merge request hooks, and a delete as deleted', () => {
		expect(
			readWebhookEvents('gitlab', headers({ 'x-gitlab-event': 'Push Hook' }), {
				ref: 'refs/heads/main',
				before: 'a'.repeat(40),
				after: '0'.repeat(40),
				checkout_sha: null
			})
		).toEqual([
			{ kind: 'push', branch: 'main', before: 'a'.repeat(40), after: null, deleted: true }
		]);
		expect(
			readWebhookEvents('gitlab', headers({ 'x-gitlab-event': 'Merge Request Hook' }), {
				object_attributes: {
					source_branch: 'wip',
					action: 'update',
					last_commit: { id: sha }
				}
			})
		).toEqual([{ kind: 'pull', branch: 'wip', sha, action: 'update' }]);
	});

	it('reads every ref in a Bitbucket push, not only the first', () => {
		const events = readWebhookEvents('bitbucket', headers({ 'x-event-key': 'repo:push' }), {
			push: {
				changes: [
					{
						new: { name: 'main', type: 'branch', target: { hash: sha } },
						old: { name: 'main', type: 'branch', target: { hash: 'a'.repeat(40) } }
					},
					{ new: { name: 'dev', type: 'branch', target: { hash: sha } }, old: null }
				]
			}
		});
		expect(events).toEqual([
			{ kind: 'push', branch: 'main', before: 'a'.repeat(40), after: sha, deleted: false },
			{ kind: 'push', branch: 'dev', before: null, after: sha, deleted: false }
		]);
	});

	it('names a deleted Bitbucket branch by its name, not by its old commit', () => {
		const [event] = readWebhookEvents('bitbucket', headers({ 'x-event-key': 'repo:push' }), {
			push: {
				changes: [
					{
						new: null,
						old: { name: 'gone', type: 'branch', target: { hash: 'a'.repeat(40) } }
					}
				]
			}
		});
		expect(event).toEqual({
			kind: 'push',
			branch: 'gone',
			before: 'a'.repeat(40),
			after: null,
			deleted: true
		});
	});

	it('gives no push for a Bitbucket tag, even one named like a branch', () => {
		const events = readWebhookEvents('bitbucket', headers({ 'x-event-key': 'repo:push' }), {
			push: {
				changes: [
					{ new: { name: 'main', type: 'tag', target: { hash: sha } }, old: null },
					{
						new: null,
						old: { name: 'v1', type: 'tag', target: { hash: 'a'.repeat(40) } }
					}
				]
			}
		});
		expect(events).toEqual([
			{ kind: 'other', action: 'repo:push' },
			{ kind: 'other', action: 'repo:push' }
		]);
	});

	it('gives no push for a GitHub, Gitea or GitLab tag ref', () => {
		const tag = { ref: 'refs/tags/main', before: 'a'.repeat(40), after: sha, deleted: false };
		expect(readWebhookEvents('github', headers({ 'x-github-event': 'push' }), tag)).toEqual([
			{ kind: 'other', action: 'push' }
		]);
		expect(readWebhookEvents('gitea', headers({ 'x-gitea-event': 'push' }), tag)).toEqual([
			{ kind: 'other', action: 'push' }
		]);
		expect(
			readWebhookEvents('gitlab', headers({ 'x-gitlab-event': 'Push Hook' }), {
				ref: 'refs/tags/main',
				before: 'a'.repeat(40),
				after: sha
			})
		).toEqual([{ kind: 'other', action: 'Push Hook' }]);
	});

	it('reads a Bitbucket pull request event and reports other keys as other', () => {
		expect(
			readWebhookEvents('bitbucket', headers({ 'x-event-key': 'pullrequest:updated' }), {
				pullrequest: { source: { branch: { name: 'feat' }, commit: { hash: sha } } }
			})
		).toEqual([{ kind: 'pull', branch: 'feat', sha, action: 'updated' }]);
		expect(readWebhookEvents('bitbucket', headers({ 'x-event-key': 'repo:fork' }), {})).toEqual(
			[{ kind: 'other', action: 'repo:fork' }]
		);
	});

	it('returns no events for a Bitbucket push with no changes', () => {
		expect(
			readWebhookEvents('bitbucket', headers({ 'x-event-key': 'repo:push' }), { push: {} })
		).toEqual([]);
	});
});
