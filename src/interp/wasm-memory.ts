import { lowerMemoryMinimum } from '@gmitch215/folio/derived';

/** The interpreter's INITIAL_MEMORY in pages, set in the binary's memory section. */
export const INITIAL_PAGES = 1024;

/** The minimum the tuned binary's memory import declares. */
export const MINIMUM_PAGES = 1;

/** The page count the published binary declares before the tuning step rewrites it. */
export const PRISTINE_PAGES = 1536;

/** One wasm section: its id, and where its body starts and ends in the file. */
type Section = { id: number; start: number; end: number };

function readLeb(bytes: Uint8Array, at: number): [number, number] {
	let r = 0;
	let shift = 0;
	let by: number;
	do {
		by = bytes[at++] as number;
		r += (by & 0x7f) * 2 ** shift;
		shift += 7;
	} while (by & 0x80);
	return [r, at];
}

function encodeLeb(v: number): number[] {
	const out: number[] = [];
	do {
		let by = v & 0x7f;
		v = Math.floor(v / 128);
		if (v) by |= 0x80;
		out.push(by);
	} while (v);
	return out;
}

function sectionsOf(bytes: Uint8Array): Section[] {
	const out: Section[] = [];
	let p = 8;
	while (p < bytes.length) {
		const id = bytes[p] as number;
		const [size, start] = readLeb(bytes, p + 1);
		out.push({ id, start, end: start + size });
		p = start + size;
	}
	return out;
}

function readLimits(bytes: Uint8Array, at: number) {
	const flags = bytes[at] as number;
	const minAt = at + 1;
	const [minPages, afterMin] = readLeb(bytes, minAt);
	const [maxPages, end] = flags & 1 ? readLeb(bytes, afterMin) : [null, afterMin];
	return { minPages, maxPages, minAt, minLen: afterMin - minAt, end };
}

/** Where the one memory is declared: the memory section, or an import once it has been moved. */
function findMemory(bytes: Uint8Array): ReturnType<typeof readLimits> & { imported: boolean } {
	const secs = sectionsOf(bytes);
	const mem = secs.find((s) => s.id === 5);
	if (mem) {
		const [count, at] = readLeb(bytes, mem.start);
		if (count !== 1) throw new Error(`expected one memory, found ${count}`);
		return { ...readLimits(bytes, at), imported: false };
	}
	const imp = secs.find((s) => s.id === 2);
	if (imp) {
		let [count, p] = readLeb(bytes, imp.start);
		for (; count > 0; count--) {
			for (let n = 0; n < 2; n++) {
				const [len, at] = readLeb(bytes, p);
				p = at + len;
			}
			const kind = bytes[p++] as number;
			if (kind === 2) return { ...readLimits(bytes, p), imported: true };
			if (kind === 0) p = readLeb(bytes, p)[1];
			else if (kind === 1) p = readLimits(bytes, p + 1).end;
			else if (kind === 3) p += 2;
			else if (kind === 4) p = readLeb(bytes, p + 1)[1];
			else throw new Error(`unknown import kind ${kind}`);
		}
	}
	throw new Error('no memory section in this module');
}

/** The min-pages field of the module's memory, and where it sits in the file. */
function readMemorySection(bytes: Uint8Array): {
	minPages: number;
	maxPages: number | null;
	minAt: number;
	minLen: number;
} {
	const { minPages, maxPages, minAt, minLen } = findMemory(bytes);
	return { minPages, maxPages, minAt, minLen };
}

/**
 * Moves the module's memory from its memory section to an `env.memory` import, limits unchanged.
 *
 * @throws {Error} when the module has no memory section or no import section to extend.
 */
export function withImportedMemory(bytes: Uint8Array): Uint8Array {
	const secs = sectionsOf(bytes);
	const mem = secs.find((s) => s.id === 5);
	const imp = secs.find((s) => s.id === 2);
	if (!mem) throw new Error('the module already has no memory section');
	if (!imp) throw new Error('the module has no import section to extend');
	const [count, at] = readLeb(bytes, mem.start);
	if (count !== 1) throw new Error(`expected one memory, found ${count}`);
	const limits = bytes.subarray(at, mem.end);
	const name = (s: string) => {
		const b = new TextEncoder().encode(s);
		return [...encodeLeb(b.length), ...b];
	};
	const [imports, rest] = readLeb(bytes, imp.start);
	const body = [
		...encodeLeb(imports + 1),
		...bytes.subarray(rest, imp.end),
		...name('env'),
		...name('memory'),
		0x02,
		...limits
	];
	const parts: Uint8Array[] = [bytes.subarray(0, 8)];
	for (const s of secs) {
		if (s.id === 5) continue;
		const content = s.id === 2 ? Uint8Array.from(body) : bytes.subarray(s.start, s.end);
		parts.push(Uint8Array.from([s.id, ...encodeLeb(content.length)]), content);
	}
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

/**
 * Rewrites min-pages in place, keeping the LEB128 field the same length.
 *
 * @throws {Error} when the page count exceeds the module maximum or does not fit the field.
 */
export function withInitialPages(bytes: Uint8Array, pages: number): Uint8Array {
	const out = Uint8Array.from(bytes);
	const { minAt, minLen, maxPages } = readMemorySection(out);
	if (maxPages !== null && pages > maxPages) {
		throw new Error(`${pages} pages exceeds the module maximum of ${maxPages}`);
	}
	let v = pages;
	for (let i = 0; i < minLen; i++) {
		let byte = v & 0x7f;
		v >>>= 7;
		if (i < minLen - 1) byte |= 0x80;
		out[minAt + i] = byte;
	}
	if (v !== 0) throw new Error(`${pages} does not fit the ${minLen}-byte field`);
	return out;
}

/**
 * The tuned interpreter bytes for a pristine one: memory imported, initial pages set, and the
 * minimum lowered so an extent restore can run in fewer pages than a plain boot.
 *
 * @throws {Error} when the pristine binary does not declare {@link PRISTINE_PAGES}.
 */
export function tunedWasm(pristine: Uint8Array): Uint8Array {
	const found = readMemorySection(pristine).minPages;
	if (found !== PRISTINE_PAGES) {
		throw new Error(
			`the interpreter declares ${found} pages, not ${PRISTINE_PAGES}: the published ` +
				'binary moved, so re-measure the curve before trusting INITIAL_PAGES'
		);
	}
	return lowerMemoryMinimum(
		withImportedMemory(withInitialPages(pristine, INITIAL_PAGES)),
		MINIMUM_PAGES
	);
}
