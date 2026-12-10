import type { GitPushObject } from './push';

/** A Git object and its SHA-1 object ID. */
export interface GitObject extends GitPushObject {
	id: string;
}

/** An immediate child of a Git tree. */
export interface GitObjectTreeEntry {
	name: string;
	mode: '100644' | '100755' | '120000' | '40000' | '160000';
	id: string;
}

/** A commit author or committer. The timezone uses Git's `+HHMM` or `-HHMM` form. */
export interface GitIdentity {
	name: string;
	email: string;
	timestamp: number;
	timezone: string;
}

const encoder = new TextEncoder();

async function object(type: GitPushObject['type'], data: Uint8Array): Promise<GitObject> {
	const head = encoder.encode(`${type} ${data.byteLength}\0`);
	const bytes = new Uint8Array(head.length + data.length);
	bytes.set(head);
	bytes.set(data, head.length);
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes));
	return { type, data, id: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') };
}

/** Creates a Git blob from UTF-8 text or bytes. @param content - Blob contents. @returns The blob and its object ID. @since 1.0.0 */
export async function createGitBlob(content: string | Uint8Array): Promise<GitObject> {
	return object(
		'blob',
		typeof content === 'string' ? encoder.encode(content) : Uint8Array.from(content)
	);
}

/**
 * Creates one Git tree. Supply child tree IDs for directories and blob IDs for files.
 *
 * @param entries - Immediate children, in any order.
 * @returns The tree and its object ID.
 * @since 1.0.0
 */
export async function createGitTree(entries: readonly GitObjectTreeEntry[]): Promise<GitObject> {
	const seen = new Set<string>();
	const encoded = entries.map((entry) => {
		if (
			!entry.name ||
			entry.name === '.' ||
			entry.name === '..' ||
			entry.name.includes('/') ||
			entry.name.includes('\0') ||
			!/^[0-9a-f]{40}$/i.test(entry.id) ||
			!['100644', '100755', '120000', '40000', '160000'].includes(entry.mode) ||
			seen.has(entry.name)
		)
			throw new TypeError('Invalid or duplicate Git tree entry');
		seen.add(entry.name);
		return { entry, key: encoder.encode(entry.name + (entry.mode === '40000' ? '/' : '')) };
	});
	encoded.sort((a, b) => {
		for (let i = 0; i < Math.min(a.key.length, b.key.length); i++)
			if (a.key[i] !== b.key[i]) return a.key[i]! - b.key[i]!;
		return a.key.length - b.key.length;
	});
	const chunks = encoded.map(({ entry }) => {
		const head = encoder.encode(`${entry.mode} ${entry.name}\0`);
		const bytes = new Uint8Array(head.length + 20);
		bytes.set(head);
		for (let i = 0; i < 20; i++)
			bytes[head.length + i] = parseInt(entry.id.slice(i * 2, i * 2 + 2), 16);
		return bytes;
	});
	const data = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
	let offset = 0;
	for (const chunk of chunks) {
		data.set(chunk, offset);
		offset += chunk.length;
	}
	return object('tree', data);
}

/**
 * Creates an unsigned single-parent commit. The caller supplies both identities and timestamps.
 *
 * @param tree - Root tree object ID.
 * @param parent - Parent commit object ID.
 * @param author - Author identity.
 * @param committer - Committer identity.
 * @param message - Commit message.
 * @returns The commit and its object ID.
 * @since 1.0.0
 */
export async function createGitCommit(
	tree: string,
	parent: string,
	author: GitIdentity,
	committer: GitIdentity,
	message: string
): Promise<GitObject> {
	if (
		!/^[0-9a-f]{40}$/i.test(tree) ||
		!/^[0-9a-f]{40}$/i.test(parent) ||
		!message ||
		message.includes('\0')
	)
		throw new TypeError('Invalid Git commit');
	const format = (identity: GitIdentity) => {
		if (
			!identity.name ||
			!identity.email ||
			/[<>\r\n\0]/.test(identity.name) ||
			/[<>\r\n\0]/.test(identity.email) ||
			!Number.isSafeInteger(identity.timestamp) ||
			identity.timestamp < 0 ||
			!/^[+-](?:0\d|1\d|2[0-3])[0-5]\d$/.test(identity.timezone)
		)
			throw new TypeError('Invalid Git identity');
		return `${identity.name} <${identity.email}> ${identity.timestamp} ${identity.timezone}`;
	};
	return object(
		'commit',
		encoder.encode(
			`tree ${tree.toLowerCase()}\nparent ${parent.toLowerCase()}\nauthor ${format(author)}\ncommitter ${format(committer)}\n\n${message}`
		)
	);
}
