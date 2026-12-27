import { sha1 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';

/** Digest algorithms the engine uses. SHA-1 is Git object identity only, never a security digest. */
export type HashAlgorithm = 'sha1' | 'sha256';

/** An incremental hash. `digest` ends it. */
export interface Hasher {
	update(chunk: Uint8Array): Hasher;
	digest(): Uint8Array;
}

/** A content digest written as `algorithm:lowercase-hex`. */
export type Digest = `${HashAlgorithm}:${string}`;

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/** Lowercase hexadecimal for bytes. */
export function toHex(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]!];
	return out;
}

/** Bytes for a hexadecimal string of even length. */
export function fromHex(hex: string): Uint8Array {
	if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) throw new TypeError('Invalid hex string');
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

interface NativeHash {
	update(chunk: Uint8Array): unknown;
	digest(): Uint8Array;
}

// node:crypto is native; runtimes without getBuiltinModule (workerd, browsers) take noble.
const nodeCrypto = (
	globalThis as { process?: { getBuiltinModule?(id: string): unknown } }
).process?.getBuiltinModule?.('node:crypto') as
	{ createHash(algorithm: HashAlgorithm): NativeHash } | undefined;

function startHash(algorithm: HashAlgorithm): {
	update(chunk: Uint8Array): void;
	digest(): Uint8Array;
} {
	if (nodeCrypto) {
		const native = nodeCrypto.createHash(algorithm);
		// a copy, so a digest that views Node's shared pool is never stored or transferred
		return {
			update: (chunk) => void native.update(chunk),
			digest: () => new Uint8Array(native.digest())
		};
	}
	const inner = algorithm === 'sha1' ? sha1.create() : sha256.create();
	return { update: (chunk) => void inner.update(chunk), digest: () => inner.digest() };
}

/** Starts an incremental hash. No input is copied, so a chunk may be a view into a larger buffer. */
export function createHasher(algorithm: HashAlgorithm): Hasher {
	const inner = startHash(algorithm);
	const hasher: Hasher = {
		update(chunk) {
			inner.update(chunk);
			return hasher;
		},
		digest: () => inner.digest()
	};
	return hasher;
}

/** One-shot digest of bytes as raw bytes. */
export function hashBytes(algorithm: HashAlgorithm, bytes: Uint8Array): Uint8Array {
	const inner = startHash(algorithm);
	inner.update(bytes);
	return inner.digest();
}

/** One-shot SHA-256 as lowercase hex. */
export function sha256Hex(input: string | Uint8Array): string {
	const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
	return toHex(hashBytes('sha256', bytes));
}

/** The {@link Digest} of bytes. */
export function digestOf(algorithm: HashAlgorithm, bytes: Uint8Array): Digest {
	return `${algorithm}:${toHex(hashBytes(algorithm, bytes))}`;
}

/** Splits and checks a {@link Digest}; throws a TypeError for anything else. */
export function parseDigest(digest: string): { algorithm: HashAlgorithm; hex: string } {
	const match = /^(sha1|sha256):([0-9a-f]+)$/.exec(digest);
	const length = match?.[1] === 'sha1' ? 40 : 64;
	if (!match || match[2]!.length !== length) throw new TypeError(`Invalid digest ${digest}`);
	return { algorithm: match[1] as HashAlgorithm, hex: match[2]! };
}

/**
 * The Git object ID of content: the SHA-1 of `type size NUL data`, hashed in two updates so the
 * data is never copied.
 */
export function gitObjectId(type: 'blob' | 'tree' | 'commit' | 'tag', data: Uint8Array): string {
	const inner = startHash('sha1');
	inner.update(new TextEncoder().encode(`${type} ${data.byteLength}\0`));
	inner.update(data);
	return toHex(inner.digest());
}

/** Wraps a stream so a hash of everything that passes through is available at the end. */
export function hashingStream(algorithm: HashAlgorithm): {
	stream: TransformStream<Uint8Array, Uint8Array>;
	digest(): Digest;
	bytes(): number;
} {
	const hasher = createHasher(algorithm);
	let total = 0;
	let done: Uint8Array | undefined;
	const stream = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			hasher.update(chunk);
			total += chunk.byteLength;
			controller.enqueue(chunk);
		},
		flush() {
			done = hasher.digest();
		}
	});
	return {
		stream,
		digest() {
			if (!done) throw new Error('The stream has not finished');
			return `${algorithm}:${toHex(done)}`;
		},
		bytes: () => total
	};
}
