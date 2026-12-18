import { zlibSync } from 'fflate';
import type { BudgetMeter } from '../core/budget';
import { createHasher } from '../core/hash';
import type { GitPushObject } from './push';

const TYPE_CODE = { commit: 1, tree: 2, blob: 3 } as const;
const PACK_VERSION = 2;

/** A pack as a stream, with the bytes it has emitted so far. */
export interface PackStream {
	stream: ReadableStream<Uint8Array>;
	/** Bytes emitted so far. Equals the pack length once the stream has closed. */
	bytes(): number;
}

/**
 * Streams a version 2 pack of undeltified objects with a SHA-1 trailer. Each object is deflated
 * when the stream pulls it, so one compressed object is in memory at a time. Each object reserves
 * its size with the meter while it is built, and every emitted byte spends the transfer budget.
 * Throws a TypeError for an object type a pack cannot hold, and BudgetExhausted when an object
 * does not fit the memory reservation.
 */
export function packStream(
	objects: readonly GitPushObject[],
	options: { meter: BudgetMeter }
): PackStream {
	const { meter } = options;
	if (objects.length > 0xffffffff) throw new TypeError('A pack holds at most 2^32-1 objects');
	for (const object of objects) {
		if (!(object.type in TYPE_CODE))
			throw new TypeError(`A pack cannot hold ${object.type} objects`);
	}

	const hasher = createHasher('sha1');
	let emitted = 0;
	let next = -1;

	const emit = (chunk: Uint8Array, controller: ReadableStreamDefaultController<Uint8Array>) => {
		meter.spend('transfer', chunk.byteLength);
		emitted += chunk.byteLength;
		hasher.update(chunk);
		controller.enqueue(chunk);
	};

	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (next === -1) {
				emit(packHeader(objects.length), controller);
				next = 0;
			} else if (next < objects.length) {
				writeObject(objects[next++]!, controller);
			} else {
				const trailer = hasher.digest();
				meter.spend('transfer', trailer.byteLength);
				emitted += trailer.byteLength;
				controller.enqueue(trailer);
				controller.close();
			}
		}
	});

	function writeObject(
		object: GitPushObject,
		controller: ReadableStreamDefaultController<Uint8Array>
	): void {
		const held = object.data.byteLength;
		meter.reserve(held);
		try {
			const deflated = zlibSync(object.data, { level: 6 });
			meter.reserve(deflated.byteLength);
			try {
				emit(objectHeader(TYPE_CODE[object.type], object.data.byteLength), controller);
				emit(deflated, controller);
			} finally {
				meter.release(deflated.byteLength);
			}
		} finally {
			meter.release(held);
		}
	}

	return { stream, bytes: () => emitted };
}

function packHeader(count: number): Uint8Array {
	const header = new Uint8Array(12);
	const view = new DataView(header.buffer);
	header.set(new TextEncoder().encode('PACK'));
	view.setUint32(4, PACK_VERSION);
	view.setUint32(8, count);
	return header;
}

/** The type and size prefix of one pack entry, as a variable-length integer. */
function objectHeader(type: number, size: number): Uint8Array {
	const bytes: number[] = [];
	let rest = Math.floor(size / 16);
	let first = (type << 4) | (size % 16);
	if (rest > 0) first |= 0x80;
	bytes.push(first);
	while (rest > 0) {
		let next = rest % 128;
		rest = Math.floor(rest / 128);
		if (rest > 0) next |= 0x80;
		bytes.push(next);
	}
	return Uint8Array.from(bytes);
}
