import { BuildsmithError } from '../core/errors';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The largest pkt-line, length prefix included. */
const MAX_PACKET = 65520;

/** The flush packet, which ends a section. */
export const flush = encoder.encode('0000');
/** The delimiter packet, which separates the sections of a protocol v2 request or response. */
export const delim = encoder.encode('0001');
/** The response-end packet of a protocol v2 stateless exchange. */
export const end = encoder.encode('0002');

/** One unit read from a pkt-line stream. */
export type PktEvent =
	{ kind: 'data'; data: Uint8Array } | { kind: 'flush' } | { kind: 'delim' } | { kind: 'end' };

/** Frames a string or bytes as one pkt-line. Throws a TypeError when the packet would exceed 65520 bytes. */
export function encodePacket(payload: string | Uint8Array): Uint8Array {
	const body = typeof payload === 'string' ? encoder.encode(payload) : payload;
	if (body.byteLength + 4 > MAX_PACKET) throw new TypeError('Git packet is too large');
	const out = new Uint8Array(body.byteLength + 4);
	out.set(encoder.encode((body.byteLength + 4).toString(16).padStart(4, '0')));
	out.set(body, 4);
	return out;
}

/** Concatenates encoded packets into one body. */
export function joinPackets(packets: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(packets.reduce((size, packet) => size + packet.byteLength, 0));
	let at = 0;
	for (const packet of packets) {
		out.set(packet, at);
		at += packet.byteLength;
	}
	return out;
}

/** An error for a remote that sent something the protocol does not allow. Retryable, like any network fault. */
export function gitProtocolError(message: string): BuildsmithError {
	return new BuildsmithError('NetworkFailure', message, { stage: 'fetch' });
}

/** A push parser for pkt-lines. Feed it chunks of any size; it returns each packet once all its bytes have arrived. */
export interface PktParser {
	push(chunk: Uint8Array): PktEvent[];
	/** Throws when the input stopped inside a packet. */
	finish(): void;
}

/** Creates a {@link PktParser}. Holds at most one packet of body bytes plus the chunk being parsed. */
export function pktParser(): PktParser {
	const queue: Uint8Array[] = [];
	let queued = 0;
	let inBody = false;
	let want = 4;

	const take = (n: number): Uint8Array => {
		const out = new Uint8Array(n);
		let at = 0;
		while (at < n) {
			const head = queue[0]!;
			const used = Math.min(head.byteLength, n - at);
			out.set(head.subarray(0, used), at);
			at += used;
			if (used === head.byteLength) queue.shift();
			else queue[0] = head.subarray(used);
		}
		queued -= n;
		return out;
	};

	return {
		push(chunk) {
			const events: PktEvent[] = [];
			if (chunk.byteLength > 0) {
				queue.push(chunk);
				queued += chunk.byteLength;
			}
			while (queued >= want) {
				if (inBody) {
					events.push({ kind: 'data', data: take(want) });
					inBody = false;
					want = 4;
					continue;
				}
				const length = headerLength(take(4));
				if (length === 0) events.push({ kind: 'flush' });
				else if (length === 1) events.push({ kind: 'delim' });
				else if (length === 2) events.push({ kind: 'end' });
				else {
					inBody = true;
					want = length - 4;
				}
			}
			return events;
		},
		finish() {
			if (queued > 0 || inBody)
				throw gitProtocolError('Git packet stream ended inside a packet');
		}
	};
}

/**
 * Reads pkt-lines from a byte stream one packet at a time. Throws a BuildsmithError for a length
 * that is not hex, a length under 4 other than 0 to 2, a packet over 65520 bytes, or a stream that
 * ends mid-packet.
 */
export async function* pktReader(stream: ReadableStream<Uint8Array>): AsyncGenerator<PktEvent> {
	const parser = pktParser();
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			yield* parser.push(value);
		}
		parser.finish();
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

function headerLength(header: Uint8Array): number {
	const text = decoder.decode(header);
	if (!/^[0-9a-fA-F]{4}$/.test(text)) throw gitProtocolError('Git packet has a non-hex length');
	const length = parseInt(text, 16);
	if (length === 3 || length > MAX_PACKET)
		throw gitProtocolError(`Git packet length ${length} is out of range`);
	return length;
}
