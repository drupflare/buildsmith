import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Inflater } from '../../src/git/inflate';

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
		return undefined;
	} catch (error) {
		return (error as { code?: string }).code;
	}
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

/** Feeds `input` in pieces of `chunk` bytes, resuming each write at the byte the stream stopped on. */
function inflate(
	input: Uint8Array,
	size: number,
	chunk: number
): { output: Uint8Array; used: number } {
	const inflater = new Inflater(size);
	let fed = 0;
	let view: Uint8Array = new Uint8Array(0);
	for (;;) {
		const step = inflater.write(view);
		view = view.subarray(step.used);
		if (step.done) return { output: inflater.output, used: fed - view.length };
		if (fed >= input.length) throw new Error('input ended before the stream');
		const next = input.subarray(fed, Math.min(fed + chunk, input.length));
		fed += next.length;
		view = concat(view, next);
	}
}

describe('Inflater with a sink', () => {
	it('passes the inflated bytes to the sink in order, across back-references', () => {
		const data = sample(200_000);
		const stream = new Uint8Array(deflateSync(data));
		const chunks: Uint8Array[] = [];
		const step = new Inflater(data.length, (chunk) => chunks.push(chunk.slice())).write(stream);
		expect(step.done).toBe(true);
		expect(step.used).toBe(stream.length);
		expect(Buffer.concat(chunks)).toEqual(Buffer.from(data));
	});

	it('refuses a corrupt adler32 when it streams to a sink', () => {
		const data = sample(1000);
		const stream = new Uint8Array(deflateSync(data));
		stream[stream.length - 1]! ^= 0xff;
		expect(codeOf(() => new Inflater(data.length, () => {}).write(stream))).toBe(
			'IntegrityMismatch'
		);
	});
});

function sample(length: number): Uint8Array {
	let seed = 7;
	const out = new Uint8Array(length);
	for (let i = 0; i < length; i++) {
		seed = (seed * 1103515245 + 12345) >>> 0;
		out[i] = i % 97 < 60 ? 97 + (i % 26) : seed >>> 24;
	}
	return out;
}

describe('Inflater', () => {
	const data = sample(20_000);

	it.each([0, 1, 9])('inflates a level %i stream fed in 1, 7 and 65536 byte pieces', (level) => {
		const stream = deflateSync(data, { level });
		for (const chunk of [1, 7, 65_536]) {
			const { output, used } = inflate(stream, data.length, chunk);
			expect(Buffer.from(output).equals(Buffer.from(data))).toBe(true);
			expect(used).toBe(stream.length);
		}
	});

	it('reports only the bytes of its own stream when input follows it', () => {
		const stream = deflateSync(data);
		const input = concat(stream, Buffer.from('trailing bytes'));
		expect(inflate(input, data.length, 5).used).toBe(stream.length);
	});

	it('inflates an empty payload', () => {
		const stream = deflateSync(new Uint8Array(0));
		const { output, used } = inflate(stream, 0, 64);
		expect(output.length).toBe(0);
		expect(used).toBe(stream.length);
	});

	it('refuses output past the declared size', () => {
		const stream = deflateSync(data);
		expect(codeOf(() => inflate(stream, data.length - 1, 4096))).toBe('IntegrityMismatch');
	});

	it('refuses a stream that inflates to less than the declared size', () => {
		const stream = deflateSync(data);
		expect(codeOf(() => inflate(stream, data.length + 1, 4096))).toBe('IntegrityMismatch');
	});

	it('refuses a bad adler32 trailer', () => {
		const stream = deflateSync(data);
		stream[stream.length - 1]! ^= 0xff;
		expect(codeOf(() => inflate(stream, data.length, 4096))).toBe('IntegrityMismatch');
	});

	it('refuses a header that is not deflate', () => {
		expect(codeOf(() => inflate(Buffer.from([0x77, 0x01, 0, 0]), 1, 64))).toBe(
			'IntegrityMismatch'
		);
	});

	it('refuses a preset dictionary', () => {
		expect(codeOf(() => inflate(Buffer.from([0x78, 0x20, 0, 0]), 1, 64))).toBe(
			'UnsupportedFeature'
		);
	});

	it('does not report done for a truncated stream', () => {
		const stream = deflateSync(data);
		const step = new Inflater(data.length).write(stream.subarray(0, stream.length - 10));
		expect(step.done).toBe(false);
	});
});
