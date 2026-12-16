import { gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { gunzip, gzip, sniffCompression } from '../../src/archive/gzip';
import { isBuildsmithError } from '../../src/core/errors';

const bytes = (length: number, fill = 0) => new Uint8Array(length).fill(fill);

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		}
	});
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('gzip and gunzip', () => {
	it('round trips a stream', async () => {
		const plain = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31) & 0xff);
		const out = await collect(gunzip(gzip(streamOf(plain)), { maxBytes: 1 << 20 }));
		expect(out).toEqual(plain);
	});

	it('refuses output that passes maxBytes', async () => {
		const compressed = gzip(streamOf(bytes(100_000, 1)));
		const error = await collect(gunzip(compressed, { maxBytes: 99_999 })).catch(
			(e: unknown) => e
		);
		expect(isBuildsmithError(error, 'BudgetExhausted')).toBe(true);
	});

	it('stops a bomb at maxBytes and never reaches the end of its output', async () => {
		const maxBytes = 1 << 20;
		const reader = gunzip(streamOf(gzipSync(bytes(64 << 20))), { maxBytes }).getReader();
		let delivered = 0;
		let failure: unknown;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				delivered += value.byteLength;
			}
		} catch (error) {
			failure = error;
		}
		expect(isBuildsmithError(failure, 'BudgetExhausted')).toBe(true);
		expect(delivered).toBeLessThanOrEqual(maxBytes);
	});
});

describe('sniffCompression', () => {
	const tarHeader = (): Uint8Array => {
		const head = bytes(512);
		head.set(new TextEncoder().encode('ustar'), 257);
		return head;
	};

	it('recognises gzip, zip and tar from their magic numbers', () => {
		expect(sniffCompression(gzipSync(bytes(10)))).toBe('gzip');
		expect(sniffCompression(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14]))).toBe('zip');
		expect(sniffCompression(Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0, 0]))).toBe('zip');
		expect(sniffCompression(tarHeader())).toBe('tar');
	});

	it('reports none for anything else, including empty input', () => {
		expect(sniffCompression(new TextEncoder().encode('plain text'))).toBe('none');
		expect(sniffCompression(new Uint8Array(0))).toBe('none');
		expect(sniffCompression(Uint8Array.from([0x1f]))).toBe('none');
	});
});
