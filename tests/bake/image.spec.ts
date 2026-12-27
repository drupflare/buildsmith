import { describe, expect, it } from 'vitest';
import {
	bootImageContext,
	buildBootImage,
	changedPages,
	chunkBootImage,
	configDigest,
	PAGE_BYTES,
	pageHash,
	settingsDigest,
	type BootCapture,
	type BootImageIndex
} from '../../src/bake/image';

const enc = new TextEncoder();

/** a page filled with one byte value */
const page = (value: number): Uint8Array => new Uint8Array(PAGE_BYTES).fill(value);

/** pages laid end to end */
const memory = (...pages: Uint8Array[]): Uint8Array => {
	const out = new Uint8Array(pages.length * PAGE_BYTES);
	pages.forEach((p, i) => out.set(p, i * PAGE_BYTES));
	return out;
};

const capture = (overrides: Partial<BootCapture> = {}): BootCapture => ({
	baseline: memory(page(1), page(1), page(1), page(1), page(1)),
	heap: memory(page(1), page(2), page(1), page(3), page(1), page(7)),
	context: 'generation=g|driver=d|config=c|settings=s',
	streams: [{ fd: 3, path: '/dev/urandom', flags: 0, position: 0, isDir: false }],
	handles: [{ id: 4, name: 'cfwSql' }],
	...overrides
});

/** the index and chunk files a bake wrote, decoded the way a reader reads them */
function read(files: { path: string; bytes: Uint8Array }[]) {
	const index = JSON.parse(
		new TextDecoder().decode(files.find((f) => f.path === 'index.json')!.bytes)
	) as BootImageIndex;
	const chunks: Record<string, Uint8Array> = {};
	for (const f of files) if (f.path !== 'index.json') chunks[f.path] = f.bytes;
	return { index, chunks };
}

/**
 * Mirrors the worker's applyBootImage: each file is checked against its page hashes before any
 * of its bytes land in the live heap.
 */
function restore(live: Uint8Array, index: BootImageIndex, chunks: Record<string, Uint8Array>) {
	if (live.length < index.byteLength)
		throw new Error(`heap is ${live.length} bytes, image needs ${index.byteLength}`);
	for (const chunk of index.chunks) {
		const bytes = chunks[chunk.file];
		if (!bytes) throw new Error(`${chunk.file} is missing`);
		if (bytes.length !== chunk.pages.length * PAGE_BYTES)
			throw new Error(`${chunk.file} is ${bytes.length} bytes`);
		chunk.pages.forEach((p, i) => {
			const at = i * PAGE_BYTES;
			if (pageHash(bytes.subarray(at, at + PAGE_BYTES)) !== chunk.hashes[i])
				throw new Error(`${chunk.file} page ${p} does not match its hash`);
		});
		chunk.pages.forEach((p, i) => {
			const at = i * PAGE_BYTES;
			live.set(bytes.subarray(at, at + PAGE_BYTES), p * PAGE_BYTES);
		});
	}
}

describe('pageHash', () => {
	it('hashes equal pages equal and a changed byte differently', () => {
		const a = page(5);
		expect(pageHash(a)).toBe(pageHash(page(5)));
		const b = page(5);
		b[1000] = 6;
		expect(pageHash(b)).not.toBe(pageHash(a));
	});

	it('hashes a view cut off a word boundary the same as a copy', () => {
		const buffer = new Uint8Array(PAGE_BYTES + 1);
		buffer.set(page(9), 1);
		const offset = buffer.subarray(1);
		expect(pageHash(offset)).toBe(pageHash(offset.slice()));
	});
});

describe('context and digests', () => {
	it('keeps the context parts in the fixed order', () => {
		expect(bootImageContext({ generation: 'g', driver: 'd', config: 'c', settings: 's' })).toBe(
			'generation=g|driver=d|config=c|settings=s'
		);
	});

	it('gives equal settings equal digests whatever the key order', () => {
		const a = settingsDigest({ a: 1, b: [{ x: 'y', z: true }] });
		expect(a).toMatch(/^[0-9a-f]{32}$/);
		expect(settingsDigest({ b: [{ z: true, x: 'y' }], a: 1 })).toBe(a);
		expect(settingsDigest({ a: 1, b: undefined })).toBe(settingsDigest({ a: 1 }));
		expect(settingsDigest({ a: 2, b: [{ x: 'y', z: true }] })).not.toBe(a);
	});

	it('separates config rows by their names, not only their joined text', () => {
		const one = configDigest([{ collection: 'ab', name: 'c', data: 'x' }]);
		expect(configDigest([{ collection: 'a', name: 'bc', data: 'x' }])).not.toBe(one);
		expect(configDigest([{ collection: 'ab', name: 'c', data: 'y' }])).not.toBe(one);
	});

	it('reads text data and the same bytes as one digest', () => {
		expect(configDigest([{ collection: 'c', name: 'n', data: 'hi' }])).toBe(
			configDigest([{ collection: 'c', name: 'n', data: enc.encode('hi') }])
		);
	});
});

describe('changedPages', () => {
	it('lists the changed pages, and a page past the baseline only when non-zero', () => {
		const heap = memory(page(1), page(2), page(0), page(0));
		const baseline = memory(page(1), page(1));
		expect(changedPages(heap, baseline)).toEqual([1]);
	});

	it('refuses a heap that is not a whole number of pages', () => {
		expect(() => changedPages(new Uint8Array(PAGE_BYTES + 1), new Uint8Array(0))).toThrow(
			RangeError
		);
	});
});

describe('buildBootImage', () => {
	it('writes an index and chunk files a reader restores into the same heap', () => {
		const c = capture();
		const files = buildBootImage(c, 2);
		expect(files.map((f) => f.path)).toEqual(['index.json', 'c000.bin', 'c001.bin']);

		const { index, chunks } = read(files);
		expect(index.version).toBe(1);
		expect(index.pageBytes).toBe(PAGE_BYTES);
		expect(index.byteLength).toBe(6 * PAGE_BYTES);
		expect(index.chunks.map((ch) => [ch.file, ch.pages])).toEqual([
			['c000.bin', [1, 3]],
			['c001.bin', [5]]
		]);
		expect(index.context).toBe(c.context);
		expect(index.streams).toEqual(c.streams);
		expect(index.handles).toEqual(c.handles);

		const live = memory(page(1), page(1), page(1), page(1), page(1), page(0));
		restore(live, index, chunks);
		expect(live).toEqual(c.heap);
	});

	it('marks an extent image as version 2 with its page count', () => {
		const { index } = read(buildBootImage(capture({ extentPages: 6 }), 2));
		expect(index.version).toBe(2);
		expect(index.extent).toEqual({ pages: 6 });
	});

	it('refuses an extent count that is not the heap length', () => {
		expect(() => buildBootImage(capture({ extentPages: 5 }))).toThrow(RangeError);
	});

	it('refuses a delta with no page, an empty context, or a chunk size under one', () => {
		expect(() => buildBootImage(capture({ heap: capture().baseline }))).toThrow(RangeError);
		expect(() => buildBootImage(capture({ context: '' }))).toThrow(RangeError);
		expect(() => buildBootImage(capture(), 0)).toThrow(RangeError);
	});

	it('refuses a chunk whose bytes no longer match the index hashes', () => {
		const { index, chunks } = read(buildBootImage(capture(), 2));
		const bad = { ...chunks, 'c000.bin': chunks['c000.bin']!.slice() };
		const chunk = bad['c000.bin']!;
		chunk[PAGE_BYTES + 10] = chunk[PAGE_BYTES + 10]! ^ 0xff;
		const live = memory(page(1), page(1), page(1), page(1), page(1), page(0));
		expect(() => restore(live, index, bad)).toThrow(/page 3 does not match its hash/);
	});
});

describe('chunkBootImage', () => {
	it('splits the pages in order and hashes each one', () => {
		const data = memory(page(4), page(5), page(6));
		const { index, files } = chunkBootImage(
			{ byteLength: 3 * PAGE_BYTES, pages: [0, 2, 3], data },
			{ context: 'c', streams: [], handles: [] },
			2
		);
		expect(index.chunks).toEqual([
			{ file: 'c000.bin', pages: [0, 2], hashes: [pageHash(page(4)), pageHash(page(5))] },
			{ file: 'c001.bin', pages: [3], hashes: [pageHash(page(6))] }
		]);
		expect(Object.keys(files)).toEqual(['c000.bin', 'c001.bin']);
	});

	it('refuses a byte count that is not whole pages', () => {
		expect(() =>
			chunkBootImage(
				{ byteLength: PAGE_BYTES + 1, pages: [0], data: page(1) },
				{ context: 'c', streams: [], handles: [] }
			)
		).toThrow(RangeError);
	});
});
