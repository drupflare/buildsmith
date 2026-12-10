/** A Git object to include in a receive-pack request. */
export interface GitPushObject {
	type: 'blob' | 'tree' | 'commit';
	data: Uint8Array;
}

/** Options for a Git smart-HTTP push. The caller must authorize the remote and its network access. */
export interface GitPushOptions {
	/** Exact HTTPS Git remote returned by the provider, without credentials in the URL. */
	remote: string;
	/** Repository-scoped bearer token, if required. */
	token?: string;
	/** Fully qualified branch ref, such as `refs/heads/main`. */
	ref: string;
	/** Expected current branch commit, as a full SHA-1 object ID. */
	expectedHead: string;
	/** New commit and all new objects required by it; the commit must have expectedHead as its sole parent. */
	objects: readonly GitPushObject[];
	/** Maximum bytes allowed for the generated pack and each response. */
	maxBytes: number;
	/** Optional network implementation. */
	fetch?: typeof fetch;
	/** Host policy for this remote. Network egress controls must also enforce the policy. */
	allowRemote(url: URL): boolean;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const hex = (bytes: Uint8Array) =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function packet(text: string): Uint8Array {
	const body = encoder.encode(text);
	if (body.length + 4 > 65520) throw new TypeError('Git packet is too large');
	const header = encoder.encode((body.length + 4).toString(16).padStart(4, '0'));
	const out = new Uint8Array(header.length + body.length);
	out.set(header);
	out.set(body, 4);
	return out;
}

function packets(data: Uint8Array): string[] {
	const result: string[] = [];
	let offset = 0;
	while (offset < data.length) {
		if (offset + 4 > data.length) throw new Error('Truncated Git packet');
		const head = decoder.decode(data.subarray(offset, offset + 4));
		if (!/^[0-9a-f]{4}$/i.test(head)) throw new Error('Invalid Git packet');
		const length = parseInt(head, 16);
		offset += 4;
		if (length === 0) continue;
		if (length < 4 || offset + length - 4 > data.length)
			throw new Error('Truncated Git packet');
		result.push(decoder.decode(data.subarray(offset, offset + length - 4)));
		offset += length - 4;
	}
	return result;
}

async function bounded(response: Response, limit: number): Promise<Uint8Array> {
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > limit) {
				await reader.cancel();
				throw new Error('Git response exceeds the byte limit');
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const result = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		result.set(chunk, at);
		at += chunk.byteLength;
	}
	return result;
}

/**
 * Creates a pack and pushes one direct descendant commit to an HTTPS Git remote using receive-pack.
 * The server checks the expected old ref atomically. This function does not force updates, create
 * branches, or retry an uncertain result; inspect the remote before retrying after a network error.
 * Object reachability and permission checks are enforced by the Git server.
 *
 * @param options - Remote, scoped token, branch, expected head, new objects, and byte limit.
 * @returns The object ID of the published commit.
 * @since 1.0.0
 */
export async function pushGitObjects(options: GitPushOptions): Promise<string> {
	const { remote, ref, expectedHead, maxBytes } = options;
	const objects = options.objects;
	let url: URL;
	try {
		url = new URL(remote);
	} catch {
		throw new TypeError('Invalid Git remote URL');
	}
	if (
		url.protocol !== 'https:' ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) ||
		ref.includes('..') ||
		ref.includes('//') ||
		ref.endsWith('/') ||
		ref.endsWith('.') ||
		ref.endsWith('.lock') ||
		!/^[0-9a-f]{40}$/i.test(expectedHead) ||
		!Number.isSafeInteger(maxBytes) ||
		maxBytes < 64 ||
		!objects.length ||
		objects.length > 0xffffffff
	)
		throw new TypeError('Invalid Git push options');
	if (typeof options.allowRemote !== 'function' || !options.allowRemote(new URL(url.toString())))
		throw new Error('Git remote denied by host policy');
	const commits = objects.filter((object) => object.type === 'commit');
	if (
		commits.length !== 1 ||
		objects.some(
			(object) =>
				!['blob', 'tree', 'commit'].includes(object.type) ||
				!(object.data instanceof Uint8Array)
		)
	)
		throw new TypeError('One commit and valid Git objects are required');
	if (objects.reduce((size, object) => size + object.data.byteLength, 0) > maxBytes)
		throw new Error('Git objects exceed the byte limit');
	const stableObjects = objects.map((object) => ({
		type: object.type,
		data: Uint8Array.from(object.data)
	}));
	const commit = stableObjects.find((object) => object.type === 'commit')!;
	const header = decoder.decode(commit.data).split('\n\n', 1)[0]!;
	const parents = header.split('\n').filter((line) => line.startsWith('parent '));
	if (
		parents.length !== 1 ||
		parents[0] !== `parent ${expectedHead.toLowerCase()}` ||
		!/^tree [0-9a-f]{40}$/m.test(header)
	)
		throw new TypeError('Commit must be a direct child of the expected head');
	const commitHeader = encoder.encode(`commit ${commit.data.byteLength}\0`);
	const hashInput = new Uint8Array(commitHeader.length + commit.data.length);
	hashInput.set(commitHeader);
	hashInput.set(commit.data, commitHeader.length);
	const newHead = hex(new Uint8Array(await crypto.subtle.digest('SHA-1', hashInput)));
	const fetcher = options.fetch ?? fetch;
	const base = url.toString().replace(/\/+$/, '');
	const headers: Record<string, string> = options.token
		? { authorization: `Bearer ${options.token}` }
		: {};
	const advertisement = await fetcher(`${base}/info/refs?service=git-receive-pack`, {
		headers,
		redirect: 'error'
	});
	if (!advertisement.ok)
		throw new Error(`Git receive-pack discovery failed (${advertisement.status})`);
	const lines = packets(await bounded(advertisement, maxBytes));
	const matching = lines.find(
		(line) =>
			line.startsWith(`${expectedHead.toLowerCase()} ${ref}\0`) ||
			line.trimEnd() === `${expectedHead.toLowerCase()} ${ref}`
	);
	if (!matching) throw new Error('Git branch is missing or its head has changed');
	const firstRef = lines.find((line) => /^[0-9a-f]{40} refs\//.test(line));
	const capabilities = firstRef?.split('\0')[1]?.trim().split(' ') ?? [];
	if (!capabilities.includes('report-status'))
		throw new Error('Git server does not support report-status');
	const packHeader = new Uint8Array(12);
	packHeader.set(encoder.encode('PACK'));
	const view = new DataView(packHeader.buffer);
	view.setUint32(4, 2);
	view.setUint32(8, stableObjects.length);
	const parts: Uint8Array[] = [packHeader];
	let size = packHeader.length;
	for (const object of stableObjects) {
		let remaining = object.data.length;
		const type = object.type === 'commit' ? 1 : object.type === 'tree' ? 2 : 3;
		let first = (type << 4) | (remaining & 15);
		remaining = Math.floor(remaining / 16);
		const bytes: number[] = [];
		if (remaining) first |= 128;
		bytes.push(first);
		while (remaining) {
			let next = remaining & 127;
			remaining = Math.floor(remaining / 128);
			if (remaining) next |= 128;
			bytes.push(next);
		}
		const compressed = await bounded(
			new Response(
				new Blob([Uint8Array.from(object.data)])
					.stream()
					.pipeThrough(new CompressionStream('deflate'))
			),
			maxBytes
		);
		const objectHeader = Uint8Array.from(bytes);
		size += objectHeader.length + compressed.length;
		if (size + 20 > maxBytes) throw new Error('Git pack exceeds the byte limit');
		parts.push(objectHeader, compressed);
	}
	const pack = new Uint8Array(size + 20);
	let offset = 0;
	for (const part of parts) {
		pack.set(part, offset);
		offset += part.length;
	}
	pack.set(new Uint8Array(await crypto.subtle.digest('SHA-1', pack.subarray(0, size))), size);
	const command = packet(`${expectedHead.toLowerCase()} ${newHead} ${ref}\0report-status\n`);
	const payload = new Uint8Array(command.length + 4 + pack.length);
	payload.set(command);
	payload.set(encoder.encode('0000'), command.length);
	payload.set(pack, command.length + 4);
	const response = await fetcher(`${base}/git-receive-pack`, {
		method: 'POST',
		headers: {
			...headers,
			'content-type': 'application/x-git-receive-pack-request',
			accept: 'application/x-git-receive-pack-result'
		},
		body: payload,
		redirect: 'error'
	});
	if (!response.ok)
		throw new Error(
			`Git receive-pack failed (${response.status}); remote state may have changed`
		);
	const report = packets(await bounded(response, maxBytes)).map((line) => line.trimEnd());
	if (
		!report.includes('unpack ok') ||
		!report.includes(`ok ${ref}`) ||
		report.some((line) => line.startsWith('ng '))
	)
		throw new Error('Git server rejected the push or returned an incomplete status');
	return newHead;
}
