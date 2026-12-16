import { describe, expect, it } from 'vitest';
import {
	delim,
	encodePacket,
	end,
	flush,
	joinPackets,
	pktReader,
	type PktEvent
} from '../../src/git/pktline';
import { streamOf } from '../utils/git';

const text = (value: string) => new TextEncoder().encode(value);

async function events(stream: ReadableStream<Uint8Array>): Promise<PktEvent[]> {
	const out: PktEvent[] = [];
	for await (const event of pktReader(stream)) out.push(event);
	return out;
}

describe('encodePacket', () => {
	it('frames text and bytes with their own length', () => {
		expect(new TextDecoder().decode(encodePacket('done\n'))).toBe('0009done\n');
		expect(encodePacket(text('ab'))).toEqual(text('0006ab'));
		expect(encodePacket('')).toEqual(text('0004'));
	});

	it('refuses a packet over 65520 bytes and accepts exactly 65520', () => {
		expect(encodePacket(new Uint8Array(65516)).subarray(0, 4)).toEqual(text('fff0'));
		expect(() => encodePacket(new Uint8Array(65517))).toThrow(TypeError);
	});
});

describe('pktReader', () => {
	it('reads data, flush, delim and end packets in order', async () => {
		const bytes = joinPackets([encodePacket('done\n'), flush, delim, end]);
		expect(await events(streamOf(bytes))).toEqual([
			{ kind: 'data', data: text('done\n') },
			{ kind: 'flush' },
			{ kind: 'delim' },
			{ kind: 'end' }
		]);
	});

	it('assembles packets split across chunks, one byte at a time', async () => {
		const bytes = joinPackets([encodePacket('want abc\n'), encodePacket(''), flush]);
		const chunks = Array.from(bytes, (_, i) => bytes.subarray(i, i + 1));
		expect(await events(streamOf(...chunks))).toEqual([
			{ kind: 'data', data: text('want abc\n') },
			{ kind: 'data', data: new Uint8Array() },
			{ kind: 'flush' }
		]);
	});

	it('accepts a packet of the maximum size', async () => {
		const payload = new Uint8Array(65516).fill(0x61);
		const [event] = await events(streamOf(encodePacket(payload)));
		expect(event).toEqual({ kind: 'data', data: payload });
	});

	it.each([
		['a length that is not hex', text('00zz')],
		['a length of 3', text('0003')],
		['a length over 65520', text('fff1')],
		['a stream that ends inside the length', text('000')],
		['a stream that ends inside the body', text('0009do')]
	])('refuses %s', async (_, bytes) => {
		await expect(events(streamOf(bytes))).rejects.toMatchObject({ code: 'NetworkFailure' });
	});
});
