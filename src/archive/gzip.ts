import { BuildsmithError } from '../core/errors';

/** The container a byte stream starts with, from its magic numbers. */
export type Compression = 'gzip' | 'zip' | 'tar' | 'none';

/** @internal the dom library types these writables as `BufferSource`, which a byte pipe rejects */
export function bytePair(stream: CompressionStream | DecompressionStream) {
	// spelled out, because a node-only consumer has no ReadableWritablePair
	return stream as unknown as {
		readable: ReadableStream<Uint8Array<ArrayBuffer>>;
		writable: WritableStream<Uint8Array>;
	};
}

/**
 * Inflates a gzip stream. The stream errors with `BudgetExhausted` as soon as the output would pass
 * `maxBytes`, so a bomb stops near `maxBytes` of output without buffering the rest.
 */
export function gunzip(
	input: ReadableStream<Uint8Array>,
	options: { maxBytes: number }
): ReadableStream<Uint8Array> {
	return input
		.pipeThrough(bytePair(new DecompressionStream('gzip')))
		.pipeThrough(limitBytes(options.maxBytes));
}

/** Compresses a stream as gzip. */
export function gzip(input: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
	return input.pipeThrough(bytePair(new CompressionStream('gzip')));
}

/** The container of a stream, from its first bytes. Pass at least 262 bytes to see tar. */
export function sniffCompression(head: Uint8Array): Compression {
	if (head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
	if (head[0] === 0x50 && head[1] === 0x4b) {
		if ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06)) {
			return 'zip';
		}
	}
	if (new TextDecoder().decode(head.subarray(257, 262)) === 'ustar') return 'tar';
	return 'none';
}

function limitBytes(maxBytes: number): TransformStream<Uint8Array, Uint8Array> {
	let total = 0;
	return new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			total += chunk.byteLength;
			if (total > maxBytes) {
				throw new BuildsmithError(
					'BudgetExhausted',
					`inflated output passes ${maxBytes} bytes`,
					{
						stage: 'extract',
						remedy: 'raise maxBytes or narrow the archive',
						detail: { counter: 'expanded', limit: maxBytes, attempted: total }
					}
				);
			}
			controller.enqueue(chunk);
		}
	});
}
