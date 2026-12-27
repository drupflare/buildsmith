import { describe, expect, it } from 'vitest';
import {
	captureBoot,
	captureHandles,
	type HandleIndex,
	replayHandles,
	replayStreams,
	type StreamFS
} from '../../src/bake/capture';
import { type BootImageIndex, buildBootImage, PAGE_BYTES, pageHash } from '../../src/bake/image';
import { BuildsmithError } from '../../src/core/errors';
import type { BootPlan } from '../../src/php/runner';
import type { PhpWasmModule } from '../../src/php/wasm';

const PLAN = {
	mount: { directories: [], files: [] },
	carried: [],
	removed: [],
	runFiles: [],
	memoryBytes: 1
} as unknown as BootPlan;

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Rebuilds the heap the way a restore does: the baseline, then each chunk's pages, hash-checked. */
function restore(files: { path: string; bytes: Uint8Array }[], baseline: Uint8Array): Uint8Array {
	const index = JSON.parse(
		decode(files.find((f) => f.path === 'index.json')!.bytes)
	) as BootImageIndex;
	const live = new Uint8Array(index.byteLength);
	live.set(baseline.subarray(0, live.length));
	for (const chunk of index.chunks) {
		const bytes = files.find((f) => f.path === chunk.file)!.bytes;
		chunk.pages.forEach((page, i) => {
			const data = bytes.subarray(i * PAGE_BYTES, (i + 1) * PAGE_BYTES);
			expect(pageHash(data)).toBe(chunk.hashes[i]);
			live.set(data, page * PAGE_BYTES);
		});
	}
	return live;
}

/** A module that runs no PHP: its heap is a plain byte array the test writes to. */
function fakeModule(heap: Uint8Array, extra: Record<string, unknown> = {}) {
	return {
		HEAPU8: heap,
		ccall: () => 0,
		FS: {
			analyzePath: () => ({ exists: true }),
			mkdir: () => undefined,
			writeFile: () => undefined,
			streams: [],
			isDir: () => false
		},
		...extra
	};
}

describe('captureBoot', () => {
	it('takes the baseline before the render and the heap after it, and the image rebuilds the heap', async () => {
		const heap = new Uint8Array(2 * PAGE_BYTES);
		heap[10] = 1;
		const module = fakeModule(heap);
		const captured = await captureBoot({
			interpreter: {
				factory: async () => module as unknown as PhpWasmModule,
				wasm: {} as WebAssembly.Module
			},
			plan: PLAN,
			prelude: '<?php',
			context: 'generation=g|driver=d|config=c|settings=s',
			render: async () => {
				const grown = new Uint8Array(3 * PAGE_BYTES);
				grown.set(module.HEAPU8);
				grown[PAGE_BYTES + 5] = 9;
				grown[2 * PAGE_BYTES + 7] = 4;
				module.HEAPU8 = grown;
			}
		});
		expect(captured.baseline.length).toBe(2 * PAGE_BYTES);
		expect(captured.baseline[PAGE_BYTES + 5]).toBe(0);
		expect(captured.heap.length).toBe(3 * PAGE_BYTES);
		expect(captured.context).toBe('generation=g|driver=d|config=c|settings=s');

		const files = buildBootImage(captured, 32);
		const index = JSON.parse(decode(files[0]!.bytes)) as BootImageIndex;
		expect(index.version).toBe(1);
		expect(index.byteLength).toBe(3 * PAGE_BYTES);
		expect(index.chunks.map((c) => c.pages)).toEqual([[1, 2]]);
		expect(restore(files, captured.baseline)).toEqual(captured.heap);
	});

	it('records the open descriptors above stdio and the handles the heap names', async () => {
		const myFn = () => 1;
		const module = fakeModule(new Uint8Array(PAGE_BYTES), {
			myFn,
			targets: {
				id: 3,
				byObject: new Map(),
				byInteger: new Map<number, object>([
					[1, myFn],
					[3, globalThis]
				])
			},
			FS: {
				analyzePath: () => ({ exists: true }),
				mkdir: () => undefined,
				writeFile: () => undefined,
				streams: [
					{ fd: 0, path: '/dev/stdin', flags: 0, position: 0 },
					{ fd: 1, path: '/dev/stdout', flags: 1, position: 0 },
					{ fd: 2, path: '/dev/stderr', flags: 1, position: 0 },
					{ fd: 3, path: '/x', flags: 0, position: 5, node: { id: 9, mode: 1 } }
				],
				isDir: () => false
			}
		});
		const captured = await captureBoot({
			interpreter: {
				factory: async () => module as unknown as PhpWasmModule,
				wasm: {} as WebAssembly.Module
			},
			plan: PLAN,
			prelude: '<?php',
			context: 'c'
		});
		expect(captured.streams).toEqual([
			{ fd: 3, path: '/x', flags: 0, position: 5, nodeId: 9, isDir: false }
		]);
		expect(captured.handles).toEqual([
			{ id: 1, name: 'myFn' },
			{ id: 3, name: '@globalThis' }
		]);
	});

	it('refuses a handle that names no object a fresh instance holds', async () => {
		const module = fakeModule(new Uint8Array(PAGE_BYTES), {
			targets: { id: 1, byObject: new Map(), byInteger: new Map([[1, {}]]) }
		});
		const boot = captureBoot({
			interpreter: {
				factory: async () => module as unknown as PhpWasmModule,
				wasm: {} as WebAssembly.Module
			},
			plan: PLAN,
			prelude: '<?php',
			context: 'c'
		});
		await expect(boot).rejects.toBeInstanceOf(BuildsmithError);
		await expect(boot).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});
});

describe('replayStreams and replayHandles', () => {
	it('reopens a descriptor at its own number and re-registers a handle at its own id', () => {
		const streams: Array<{ fd: number; path: string; flags: number; position: number } | null> =
			[null, null, null, null];
		const fs: StreamFS = {
			streams,
			open(path, flags) {
				const stream = { fd: 3, path, flags: Number(flags), position: 0 };
				streams[3] = stream;
				return stream;
			},
			isDir: () => false
		};
		const replay = replayStreams(fs, [{ fd: 5, path: '/x', flags: 0, position: 7 }]);
		expect(replay.failed).toEqual([]);
		expect(streams[5]).toMatchObject({ fd: 5, path: '/x', position: 7 });
		expect(streams[3]).toBeNull();

		const byInteger = new Map<number, object>();
		const table: HandleIndex = {
			byObject: new Map(),
			byInteger: byInteger as unknown as HandleIndex['byInteger'],
			id: 0
		};
		const fn = () => 1;
		const handles = replayHandles(table, { myFn: fn }, [{ id: 4, name: 'myFn' }]);
		expect(handles.failed).toEqual([]);
		expect(byInteger.get(4)).toBe(fn);
		expect(handles.nextId).toBe(4);
		expect(captureHandles(table, { myFn: fn }).handles).toEqual([{ id: 4, name: 'myFn' }]);
	});
});
