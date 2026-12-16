import { gitProtocolError, pktParser, type PktEvent } from './pktline';

const decoder = new TextDecoder();

/** Options for {@link demuxSideband}. */
export interface SidebandOptions {
	/** Receives the text of side-band channel 2. */
	onProgress?: (text: string) => void;
}

/**
 * Turns a raw upload-pack response into packfile bytes. Skips the negotiation before the pack (v0
 * NAK and ACK lines, or the v2 `acknowledgments` and `shallow-info` sections) and starts at the
 * v2 `packfile` header when there is one. Channel 3 errors the stream with the remote's message.
 * The stream errors when it ends before the pack's closing flush or response-end packet.
 */
export function demuxSideband(
	options: SidebandOptions = {}
): TransformStream<Uint8Array, Uint8Array> {
	const parser = pktParser();
	let phase: 'negotiation' | 'pack' | 'done' = 'negotiation';

	const step = (event: PktEvent, controller: TransformStreamDefaultController<Uint8Array>) => {
		if (event.kind === 'flush' || event.kind === 'end') {
			// a v0 deepen response ends its shallow section with a flush before the NAK
			if (phase === 'negotiation') return;
			phase = 'done';
			return;
		}
		if (event.kind === 'delim') {
			if (phase === 'pack')
				throw gitProtocolError('unexpected delimiter inside the packfile');
			return;
		}

		const { data } = event;
		if (phase === 'negotiation') {
			if (data[0] !== undefined && data[0] >= 1 && data[0] <= 3) {
				phase = 'pack';
			} else {
				const line = decoder.decode(data).replace(/\n$/, '');
				if (line.startsWith('ERR ')) throw gitProtocolError(line.slice(4));
				if (line === 'packfile') phase = 'pack';
				return;
			}
		}

		const channel = data[0];
		const payload = data.subarray(1);
		if (channel === 1) controller.enqueue(payload);
		else if (channel === 2) options.onProgress?.(decoder.decode(payload));
		else if (channel === 3) throw gitProtocolError(decoder.decode(payload).trim());
		else throw gitProtocolError(`unknown side-band channel ${channel ?? 'none'}`);
	};

	const finished = () => phase === 'done';

	return new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			if (finished()) return;
			for (const event of parser.push(chunk)) {
				step(event, controller);
				if (finished()) return;
			}
		},
		flush() {
			if (phase !== 'done')
				throw gitProtocolError(
					'upload-pack response ended before the packfile was complete'
				);
		}
	});
}
