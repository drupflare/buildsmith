import { describe, expect, it } from 'vitest';
import {
	INITIAL_PAGES,
	PRISTINE_PAGES,
	tunedWasm,
	withImportedMemory,
	withInitialPages
} from '../../src/interp/wasm-memory';

// workers-types declares Module abstract, so the constructor is typed here
const Compiled = WebAssembly.Module as unknown as new (b: BufferSource) => WebAssembly.Module;
const importsOf = (bytes: Uint8Array) =>
	WebAssembly.Module.imports(new Compiled(bytes as BufferSource));

/** A module with an empty import section and one defined memory of `pages` minimum pages. */
function moduleWithMemory(pages: number): Uint8Array {
	// LEB128 of the page count, which fits two bytes for every count used here
	const leb = [(pages & 0x7f) | 0x80, pages >> 7];
	return Uint8Array.from([
		0x00,
		0x61,
		0x73,
		0x6d,
		0x01,
		0x00,
		0x00,
		0x00,
		0x02,
		0x01,
		0x00,
		0x05,
		0x04,
		0x01,
		0x00,
		...leb
	]);
}

describe('withInitialPages', () => {
	it('rewrites the minimum in place at the same length', () => {
		const out = withInitialPages(moduleWithMemory(PRISTINE_PAGES), INITIAL_PAGES);
		expect(out.length).toBe(moduleWithMemory(PRISTINE_PAGES).length);
		expect(Array.from(out.slice(-2))).toEqual([0x80, 0x08]);
	});

	it('refuses a count that does not fit the field the module declares', () => {
		expect(() => withInitialPages(moduleWithMemory(1), 1 << 14)).toThrow(/does not fit/);
	});
});

describe('withImportedMemory', () => {
	it('moves the memory into an env.memory import and removes the memory section', () => {
		const out = withImportedMemory(moduleWithMemory(4));
		const imports = importsOf(out);
		expect(imports).toEqual([{ module: 'env', name: 'memory', kind: 'memory' }]);
	});

	it('refuses a module with no import section to extend', () => {
		const bare = Uint8Array.from([
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x04, 0x01, 0x00, 0x01, 0x00
		]);
		expect(() => withImportedMemory(bare)).toThrow(/no import section/);
	});
});

describe('tunedWasm', () => {
	it('tunes a binary that declares the published page count', () => {
		const out = tunedWasm(moduleWithMemory(PRISTINE_PAGES));
		expect(() => new Compiled(out as BufferSource)).not.toThrow();
		expect(importsOf(out)).toEqual([{ module: 'env', name: 'memory', kind: 'memory' }]);
	});

	it('refuses a binary whose page count has moved', () => {
		expect(() => tunedWasm(moduleWithMemory(1024))).toThrow(/re-measure the curve/);
	});
});
