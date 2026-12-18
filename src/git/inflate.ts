import { BuildsmithError } from '../core/errors';

/** Thrown inside a step when the input ends; the step is rolled back and retried with more bytes. */
const NEED_INPUT = new Error('zlib: input ended mid-step');
const NO_INPUT = new Uint8Array(0);
const ADLER_MOD = 65_521;
/** Back-references reach at most 32 KiB back. */
const WINDOW = 32 * 1024;
const STAGE = 64 * 1024;

/** Receives inflated bytes in order. The array is reused after the call, so copy what must outlive it. */
export type InflateSink = (chunk: Uint8Array) => void;

/** The result of one {@link Inflater.write} call. */
export interface InflateStep {
	/** Whether the stream, adler32 trailer included, has ended. */
	done: boolean;
	/** Bytes of the input the stream used. Once `done`, the input from here on belongs to the next object. */
	used: number;
}

/** Canonical Huffman table: symbol count per code length, then the symbols in code order. */
interface Huffman {
	counts: Int32Array;
	symbols: Int32Array;
}

type State = 'header' | 'block' | 'stored' | 'codes' | 'trailer' | 'done';

const LENGTH_BASE = [
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
	163, 195, 227, 258
];
const LENGTH_EXTRA = [
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0
];
const DIST_BASE = [
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
	3073, 4097, 6145, 8193, 12289, 16385, 24577
];
const DIST_EXTRA = [
	0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13
];
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

let fixed: { lit: Huffman; dist: Huffman } | undefined;

function corrupt(message: string): BuildsmithError {
	return new BuildsmithError('IntegrityMismatch', `zlib: ${message}`, { stage: 'fetch' });
}

function build(lengths: readonly number[]): Huffman {
	const counts = new Int32Array(16);
	for (const len of lengths) counts[len] = counts[len]! + 1;
	counts[0] = 0;

	const offsets = new Int32Array(16);
	for (let len = 1; len < 16; len++) offsets[len] = offsets[len - 1]! + counts[len - 1]!;

	const symbols = new Int32Array(lengths.length);
	lengths.forEach((len, symbol) => {
		if (len === 0) return;
		const at = offsets[len]!;
		symbols[at] = symbol;
		offsets[len] = at + 1;
	});
	return { counts, symbols };
}

function fixedTables(): { lit: Huffman; dist: Huffman } {
	fixed ??= {
		lit: build([
			...Array<number>(144).fill(8),
			...Array<number>(112).fill(9),
			...Array<number>(24).fill(7),
			...Array<number>(8).fill(8)
		]),
		dist: build(Array<number>(30).fill(5))
	};
	return fixed;
}

/**
 * Inflates one zlib stream that arrives in pieces. Output goes to `sink` in order, or is collected
 * into {@link output} when there is no sink. A stream that produces more, or fewer, bytes than the
 * declared size fails with `IntegrityMismatch`, and so does a bad adler32.
 *
 * {@link write} rolls back any symbol or header it cannot finish, so the caller resumes from the
 * `used` offset with the same bytes followed by more. Only a 32 KiB window and a staging buffer are
 * held besides the output, so a discarded stream never holds its full expanded size.
 */
export class Inflater {
	readonly #size: number;
	readonly #window: Uint8Array;
	readonly #stage: Uint8Array;
	readonly #sink: InflateSink;
	readonly #result: Uint8Array | undefined;
	#len = 0;
	#staged = 0;
	#adlerA = 1;
	#adlerB = 0;
	#state: State = 'header';
	#final = false;
	#storedLeft = 0;
	#lit: Huffman | undefined;
	#dist: Huffman | undefined;
	#in: Uint8Array = NO_INPUT;
	#pos = 0;
	#acc = 0;
	#nbits = 0;

	/** @param size the inflated length the object header declares */
	constructor(size: number, sink?: InflateSink) {
		this.#size = size;
		this.#window = new Uint8Array(Math.min(size, WINDOW));
		this.#stage = new Uint8Array(Math.min(size, STAGE));
		if (sink) {
			this.#sink = sink;
		} else {
			const out = new Uint8Array(size);
			let at = 0;
			this.#result = out;
			this.#sink = (chunk) => {
				out.set(chunk, at);
				at += chunk.length;
			};
		}
	}

	/** The inflated bytes when there is no sink. Complete once {@link write} reports `done`. */
	get output(): Uint8Array {
		return this.#result ?? NO_INPUT;
	}

	/**
	 * Consumes as much of `input` as the stream needs. Throws `IntegrityMismatch` on corrupt data
	 * and `UnsupportedFeature` for a preset dictionary.
	 */
	write(input: Uint8Array): InflateStep {
		if (this.#done()) return { done: true, used: 0 };
		this.#in = input;
		this.#pos = 0;
		try {
			while (!this.#done()) {
				const pos = this.#pos;
				const acc = this.#acc;
				const nbits = this.#nbits;
				try {
					this.#step();
				} catch (error) {
					if (error !== NEED_INPUT) throw error;
					this.#pos = pos;
					this.#acc = acc;
					this.#nbits = nbits;
					return { done: false, used: pos };
				}
			}
			return { done: true, used: this.#pos };
		} finally {
			this.#in = NO_INPUT;
		}
	}

	#done(): boolean {
		return this.#state === 'done';
	}

	#step(): void {
		switch (this.#state) {
			case 'header':
				return this.#header();
			case 'block':
				return this.#block();
			case 'stored':
				return this.#copy();
			case 'codes':
				return this.#symbol();
			case 'trailer':
				return this.#trailer();
			case 'done':
				return;
		}
	}

	#byte(): number {
		if (this.#pos >= this.#in.length) throw NEED_INPUT;
		return this.#in[this.#pos++]!;
	}

	#read(n: number): number {
		while (this.#nbits < n) {
			this.#acc |= this.#byte() << this.#nbits;
			this.#nbits += 8;
		}
		const value = this.#acc & ((1 << n) - 1);
		this.#acc >>>= n;
		this.#nbits -= n;
		return value;
	}

	#align(): void {
		const drop = this.#nbits & 7;
		this.#acc >>>= drop;
		this.#nbits -= drop;
	}

	#put(byte: number): void {
		if (this.#len >= this.#size) throw corrupt('inflated data exceeds the declared size');
		this.#window[this.#len % this.#window.length] = byte;
		this.#stage[this.#staged++] = byte;
		this.#len++;
		this.#adlerA = (this.#adlerA + byte) % ADLER_MOD;
		this.#adlerB = (this.#adlerB + this.#adlerA) % ADLER_MOD;
		if (this.#staged === this.#stage.length) this.#flush();
	}

	#flush(): void {
		if (this.#staged === 0) return;
		this.#sink(this.#stage.subarray(0, this.#staged));
		this.#staged = 0;
	}

	#header(): void {
		const cmf = this.#byte();
		const flg = this.#byte();
		if ((cmf & 0x0f) !== 8 || cmf >> 4 > 7) throw corrupt('not a deflate stream');
		if (((cmf << 8) | flg) % 31 !== 0) throw corrupt('header check failed');
		if ((flg & 0x20) !== 0) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				'zlib: a preset dictionary is not supported',
				{
					stage: 'fetch'
				}
			);
		}
		this.#state = 'block';
	}

	#block(): void {
		const final = this.#read(1) === 1;
		const type = this.#read(2);
		if (type === 0) {
			this.#align();
			const len = this.#byte() | (this.#byte() << 8);
			const nlen = this.#byte() | (this.#byte() << 8);
			if ((len ^ 0xffff) !== nlen) throw corrupt('stored block length is corrupt');
			this.#final = final;
			this.#storedLeft = len;
			this.#state = 'stored';
			return;
		}
		if (type === 3) throw corrupt('reserved block type');
		const tables = type === 1 ? fixedTables() : this.#dynamicTables();
		this.#lit = tables.lit;
		this.#dist = tables.dist;
		this.#final = final;
		this.#state = 'codes';
	}

	#dynamicTables(): { lit: Huffman; dist: Huffman } {
		const hlit = this.#read(5) + 257;
		const hdist = this.#read(5) + 1;
		const hclen = this.#read(4) + 4;
		const clen = Array<number>(19).fill(0);
		for (let i = 0; i < hclen; i++) clen[CLEN_ORDER[i]!] = this.#read(3);
		const clenTable = build(clen);

		const lengths: number[] = [];
		while (lengths.length < hlit + hdist) {
			const symbol = this.#decode(clenTable);
			if (symbol < 16) {
				lengths.push(symbol);
			} else if (symbol === 16) {
				if (lengths.length === 0) throw corrupt('repeat with no previous length');
				const prev = lengths[lengths.length - 1]!;
				for (let r = this.#read(2) + 3; r > 0; r--) lengths.push(prev);
			} else if (symbol === 17) {
				for (let r = this.#read(3) + 3; r > 0; r--) lengths.push(0);
			} else {
				for (let r = this.#read(7) + 11; r > 0; r--) lengths.push(0);
			}
		}
		if (lengths.length > hlit + hdist) throw corrupt('code lengths overrun');
		return { lit: build(lengths.slice(0, hlit)), dist: build(lengths.slice(hlit)) };
	}

	/** Walks one bit at a time; a table-driven decoder would be faster, but this is not the hot path. */
	#decode(table: Huffman): number {
		let code = 0;
		let first = 0;
		let index = 0;
		for (let len = 1; len < 16; len++) {
			code |= this.#read(1);
			const count = table.counts[len]!;
			if (code - first < count) return table.symbols[index + (code - first)]!;
			index += count;
			first = (first + count) << 1;
			code <<= 1;
		}
		throw corrupt('no symbol matches the code');
	}

	#copy(): void {
		if (this.#storedLeft === 0) {
			this.#state = this.#final ? 'trailer' : 'block';
			return;
		}
		if (this.#pos >= this.#in.length) throw NEED_INPUT;
		const n = Math.min(this.#storedLeft, this.#in.length - this.#pos);
		for (let i = 0; i < n; i++) this.#put(this.#in[this.#pos + i]!);
		this.#pos += n;
		this.#storedLeft -= n;
	}

	#symbol(): void {
		const symbol = this.#decode(this.#lit!);
		if (symbol === 256) {
			this.#state = this.#final ? 'trailer' : 'block';
			return;
		}
		if (symbol < 256) {
			this.#put(symbol);
			return;
		}

		const li = symbol - 257;
		if (li >= LENGTH_BASE.length) throw corrupt('length symbol out of range');
		const length = LENGTH_BASE[li]! + this.#read(LENGTH_EXTRA[li]!);
		const di = this.#decode(this.#dist!);
		if (di >= DIST_BASE.length) throw corrupt('distance symbol out of range');
		const distance = DIST_BASE[di]! + this.#read(DIST_EXTRA[di]!);
		if (distance > this.#len) throw corrupt('distance reaches before the output');
		if (this.#len + length > this.#size) {
			throw corrupt('inflated data exceeds the declared size');
		}
		for (let n = 0; n < length; n++) {
			this.#put(this.#window[(this.#len - distance) % this.#window.length]!);
		}
	}

	#trailer(): void {
		this.#align();
		const expected =
			((this.#byte() << 24) | (this.#byte() << 16) | (this.#byte() << 8) | this.#byte()) >>>
			0;
		if (this.#len !== this.#size) {
			throw corrupt('inflated size does not match the declared size');
		}
		if (((this.#adlerB << 16) | this.#adlerA) >>> 0 !== expected) {
			throw corrupt('adler32 check failed');
		}
		this.#flush();
		this.#state = 'done';
	}
}
