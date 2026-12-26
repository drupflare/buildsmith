import { bytePair, sniffCompression } from '../archive/gzip';
import { BuildsmithError } from '../core/errors';
import { digestOf, parseDigest, type Digest, type HashAlgorithm } from '../core/hash';
import type { BlobStore, CodecRegistry, CompressionPolicy } from '../core/types';
import { BUFFERED_BLOB_LIMIT } from './blob-helpers';

export type Codec = 'raw' | 'gzip' | 'deflate' | 'zstd' | 'br';

type Compressor = Exclude<Codec, 'raw'>;

/** Codecs a host supplies beyond gzip and deflate, with the version each writes into records. */
export interface HostCodecs {
	registry: CodecRegistry;
	versions: Partial<Record<'zstd' | 'br', string>>;
}

/** How one blob is stored and how to read its content back. */
export interface StoredRecord {
	/** Digest of the content as callers read it. */
	digest: Digest;
	/** SHA-256 of the encoded bytes in the store. */
	stored: Digest;
	codec: Codec;
	codecVersion: string;
	size: number;
	storedSize: number;
}

export interface Encoded {
	codec: Codec;
	codecVersion: string;
	bytes: Uint8Array;
}

export interface EncodeOptions {
	policy: CompressionPolicy;
	host?: HostCodecs;
	maxStoredBytes?: number;
	signal?: AbortSignal;
}

export interface CompressedBlobOptions {
	policy: CompressionPolicy;
	host?: HostCodecs;
	/** Largest input one put holds in memory. */
	maxBytes?: number;
}

export interface PutOptions {
	algorithm?: HashAlgorithm;
	expected?: Digest;
	maxStoredBytes?: number;
	signal?: AbortSignal;
}

/** A blob store that keys by {@link StoredRecord}, because an encoded blob has its own digest. */
export interface CompressedBlobStore {
	put(input: ReadableStream<Uint8Array>, options?: PutOptions): Promise<StoredRecord>;
	/** Returns null when the store does not hold the blob. */
	read(record: StoredRecord, signal?: AbortSignal): Promise<Uint8Array | null>;
}

const CODEC_VERSIONS = { raw: '1', gzip: '1', deflate: '1' } as const;

/** Inputs under this size stay raw; compressing them costs more than it saves. */
const MIN_COMPRESS_BYTES = 4096;
/** Auto mode decides from this many leading bytes. */
const SAMPLE_BYTES = 64 * 1024;
/** A sample that does not shrink to this share of its size is stored raw. */
const KEEP_RATIO = 0.95;

const MAGIC: readonly (readonly number[])[] = [
	[0x89, 0x50, 0x4e, 0x47], // png
	[0xff, 0xd8, 0xff], // jpeg
	[0x47, 0x49, 0x46, 0x38], // gif
	[0x77, 0x4f, 0x46, 0x32], // woff2
	[0x28, 0xb5, 0x2f, 0xfd], // zstd
	[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], // xz
	[0x42, 0x5a, 0x68], // bzip2
	[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] // 7z
];

/** Compresses bytes under a policy. Auto mode stores raw when compression will not pay. */
export async function encodeContent(bytes: Uint8Array, options: EncodeOptions): Promise<Encoded> {
	const { policy, host, signal } = options;
	const raw: Encoded = { codec: 'raw', codecVersion: CODEC_VERSIONS.raw, bytes };
	if (policy.mode === 'none') return raw;
	if (policy.mode === 'required') return encodeRequired(bytes, options);
	if (bytes.length < MIN_COMPRESS_BYTES || alreadyCompressed(bytes)) return raw;

	const preferred: readonly Compressor[] = [...(policy.codecs ?? []), 'gzip'];
	const codec = preferred.find((c) => versionOf(c, host) !== undefined) ?? 'gzip';
	const sample = await compress(codec, bytes.subarray(0, SAMPLE_BYTES), { host, signal });
	if (sample.bytes.length >= Math.min(bytes.length, SAMPLE_BYTES) * KEEP_RATIO) return raw;
	const full =
		bytes.length <= SAMPLE_BYTES ? sample : await compress(codec, bytes, { host, signal });
	return full.bytes.length < bytes.length ? full : raw;
}

/** Checks the stored digest, inflates within the record size, then checks the content digest. */
export async function decodeRecord(
	record: StoredRecord,
	encoded: Uint8Array,
	options: { host?: HostCodecs; signal?: AbortSignal } = {}
): Promise<Uint8Array> {
	const actual = digestOf('sha256', encoded);
	if (encoded.byteLength !== record.storedSize || actual !== record.stored) {
		throw new BuildsmithError('IntegrityMismatch', `stored bytes hash to ${actual}`, {
			remedy: 'read the content again or write it again',
			detail: { expected: record.stored, actual }
		});
	}
	const content =
		record.codec === 'raw'
			? encoded
			: await inflate(record.codec, record.codecVersion, record.size, encoded, options);
	const { algorithm } = parseDigest(record.digest);
	const contentDigest = digestOf(algorithm, content);
	if (contentDigest !== record.digest) {
		throw new BuildsmithError('IntegrityMismatch', `content hashes to ${contentDigest}`, {
			remedy: 'read the content again or write it again',
			detail: { expected: record.digest, actual: contentDigest }
		});
	}
	return content;
}

/** Reads a stream into one buffer. Throws `BudgetExhausted` past `limit` and stops at an abort. */
export async function collect(
	input: ReadableStream<Uint8Array>,
	limit: number,
	signal?: AbortSignal
): Promise<Uint8Array> {
	const reader = input.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) throw budgetError(limit, total);
			chunks.push(value);
		}
	} catch (err) {
		await reader.cancel(err).catch(() => undefined);
		throw err;
	}
	if (chunks.length === 1) return chunks[0]!;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/** Creates a store that applies a compression policy to every blob it writes. */
export function createCompressedBlobStore(
	blobs: BlobStore,
	options: CompressedBlobOptions
): CompressedBlobStore {
	const { policy, host } = options;
	const maxBytes = options.maxBytes ?? BUFFERED_BLOB_LIMIT;
	return {
		async put(input, opts = {}) {
			const { signal, algorithm = 'sha256', expected, maxStoredBytes } = opts;
			const content = await collect(input, maxBytes, signal);
			const digest = digestOf(algorithm, content);
			if (expected !== undefined && expected !== digest) {
				throw new BuildsmithError('IntegrityMismatch', `content hashes to ${digest}`, {
					remedy: 'fetch the content again or fix the expected digest',
					detail: { expected, actual: digest }
				});
			}
			if (policy.maxExpandedBytes !== undefined && content.length > policy.maxExpandedBytes) {
				throw budgetError(policy.maxExpandedBytes, content.length);
			}
			const encoded = await encodeContent(content, { policy, host, maxStoredBytes, signal });
			const stored = digestOf('sha256', encoded.bytes);
			await blobs.putVerified(stored, streamOf(encoded.bytes), { algorithm: 'sha256' });
			return {
				digest,
				stored,
				codec: encoded.codec,
				codecVersion: encoded.codecVersion,
				size: content.length,
				storedSize: encoded.bytes.length
			};
		},
		async read(record, signal) {
			if (policy.maxExpandedBytes !== undefined && record.size > policy.maxExpandedBytes) {
				throw budgetError(policy.maxExpandedBytes, record.size);
			}
			const stream = await blobs.get(record.stored);
			if (!stream) return null;
			const encoded = await collect(stream, record.storedSize, signal);
			return decodeRecord(record, encoded, { host, signal });
		}
	};
}

function versionOf(codec: Codec, host?: HostCodecs): string | undefined {
	if (codec === 'raw' || codec === 'gzip' || codec === 'deflate') return CODEC_VERSIONS[codec];
	return host?.versions[codec];
}

async function encodeRequired(
	bytes: Uint8Array,
	{ policy, host, maxStoredBytes, signal }: EncodeOptions
): Promise<Encoded> {
	const codecs = (policy.codecs ?? ['gzip']).filter((c) => versionOf(c, host) !== undefined);
	if (codecs.length === 0) {
		throw new BuildsmithError('UnsupportedFeature', 'no codec in the policy is available', {
			remedy: 'name a codec the host supplies, or use mode auto'
		});
	}
	for (const codec of codecs) {
		const encoded = await compress(codec, bytes, { host, signal });
		if (maxStoredBytes === undefined || encoded.bytes.length <= maxStoredBytes) return encoded;
	}
	throw new BuildsmithError('BudgetExhausted', `no codec fits ${maxStoredBytes} stored bytes`, {
		remedy: 'raise the stored cap or allow another codec',
		detail: { counter: 'bytes', limit: maxStoredBytes }
	});
}

async function compress(
	codec: Compressor,
	bytes: Uint8Array,
	{ host, signal }: { host?: HostCodecs; signal?: AbortSignal }
): Promise<Encoded> {
	const out = await collect(
		transform(codec, streamOf(bytes), host, 'compress'),
		Infinity,
		signal
	);
	return { codec, codecVersion: versionOf(codec, host) ?? unavailable(codec), bytes: out };
}

async function inflate(
	codec: Compressor,
	codecVersion: string,
	size: number,
	encoded: Uint8Array,
	{ host, signal }: { host?: HostCodecs; signal?: AbortSignal }
): Promise<Uint8Array> {
	const have = versionOf(codec, host) ?? unavailable(codec);
	if (have !== codecVersion) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`${codec} record is version ${codecVersion}`,
			{
				remedy: `supply ${codec} version ${codecVersion}, or read with the version that wrote it`,
				detail: { codec, recorded: codecVersion, available: have }
			}
		);
	}
	return collect(transform(codec, streamOf(encoded), host, 'decompress'), size, signal);
}

function transform(
	codec: Compressor,
	input: ReadableStream<Uint8Array>,
	host: HostCodecs | undefined,
	direction: 'compress' | 'decompress'
): ReadableStream<Uint8Array> {
	if (codec === 'gzip' || codec === 'deflate') {
		return direction === 'compress'
			? input.pipeThrough(bytePair(new CompressionStream(codec)))
			: input.pipeThrough(bytePair(new DecompressionStream(codec)));
	}
	if (!host) unavailable(codec);
	return host.registry[direction](codec, input);
}

function alreadyCompressed(bytes: Uint8Array): boolean {
	const head = bytes.subarray(0, 262);
	const kind = sniffCompression(head);
	if (kind === 'gzip' || kind === 'zip') return true;
	const text = new TextDecoder();
	if (
		text.decode(head.subarray(0, 4)) === 'RIFF' &&
		text.decode(head.subarray(8, 12)) === 'WEBP'
	) {
		return true;
	}
	return MAGIC.some((magic) => magic.every((byte, i) => head[i] === byte));
}

function unavailable(codec: Codec): never {
	throw new BuildsmithError('UnsupportedFeature', `codec ${codec} is not available`, {
		remedy: 'supply the codec and its version in the host, or leave it out of the policy'
	});
}

function budgetError(limit: number, attempted: number): BuildsmithError {
	return new BuildsmithError('BudgetExhausted', `content passes the ${limit} byte limit`, {
		remedy: 'raise the limit or split the content',
		detail: { counter: 'bytes', limit, attempted }
	});
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}
