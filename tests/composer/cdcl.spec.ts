import { describe, expect, it } from 'vitest';
import {
	complement,
	countBits,
	emptyMask,
	firstBit,
	hasBit,
	Search,
	setBit,
	type Mask,
	type Term
} from '../../src/composer/cdcl';

function mask(size: number, ...bits: number[]): Mask {
	const out = emptyMask(size);
	for (const bit of bits) setBit(out, bit);
	return out;
}

// mulberry32, so a failing seed replays
function random(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

interface Instance {
	sizes: number[];
	nogoods: Term[][];
}

function instance(seed: number): Instance {
	const next = random(seed);
	const pick = (n: number) => Math.floor(next() * n);
	const sizes = Array.from({ length: 2 + pick(5) }, () => 1 + pick(3));
	const nogoods = Array.from({ length: 1 + pick(14) }, () =>
		Array.from({ length: 1 + pick(3) }, () => {
			const v = pick(sizes.length);
			const size = sizes[v] as number;
			const bits = Array.from({ length: size + 1 }, (_, i) => i).filter(() => next() < 0.5);
			return { v, mask: mask(size, ...(bits.length > 0 ? bits : [pick(size + 1)])) };
		})
	);
	return { sizes, nogoods };
}

const holds = (values: number[], nogood: Term[]) =>
	nogood.every((t) => hasBit(t.mask, values[t.v] as number));

// every assignment, "nothing" written as the index past the last value
function satisfiable({ sizes, nogoods }: Instance): boolean {
	const values = sizes.map(() => 0);
	for (;;) {
		if (!nogoods.some((n) => holds(values, n))) return true;
		let i = 0;
		while (i < sizes.length && values[i] === sizes[i]) values[i++] = 0;
		if (i === sizes.length) return false;
		values[i] = (values[i] as number) + 1;
	}
}

describe('bit sets', () => {
	it('counts, finds and complements across word boundaries', () => {
		const set = mask(70, 31, 32, 69);
		expect(countBits(set)).toBe(3);
		expect(firstBit(set)).toBe(31);
		expect(countBits(complement(set, 70))).toBe(68);
		expect(firstBit(emptyMask(70))).toBe(-1);
	});
});

describe('search', () => {
	it('agrees with exhaustive enumeration on 4000 random instances', () => {
		let sat = 0;
		for (let seed = 1; seed <= 4000; seed++) {
			const case_ = instance(seed);
			const search = new Search<number>();
			for (const size of case_.sizes) search.addVar(size);
			case_.nogoods.forEach((n, i) => search.add(n, i));
			const result = search.solve();
			expect(result.model !== undefined, `seed ${seed}`).toBe(satisfiable(case_));
			if (!result.model) continue;
			sat++;
			const values = [...result.model].map((v, i) =>
				v < 0 ? (case_.sizes[i] as number) : v
			);
			expect(
				case_.nogoods.some((n) => holds(values, n)),
				`seed ${seed}`
			).toBe(false);
		}
		expect(sat).toBeGreaterThan(500);
		expect(sat).toBeLessThan(3500);
	});

	it('leaves a variable empty when nothing asks for it', () => {
		const search = new Search<string>();
		search.addVar(3);
		expect([...(search.solve().model as Int32Array)]).toEqual([-1]);
	});

	it('breaks a nogood over two optional variables by choosing one of them', () => {
		const search = new Search<string>();
		const a = search.addVar(1);
		const b = search.addVar(1);
		search.add(
			[
				{ v: a, mask: mask(1, 1) },
				{ v: b, mask: mask(1, 1) }
			],
			'one of a or b'
		);
		expect([...(search.solve().model as Int32Array)].sort()).toEqual([-1, 0]);
	});
});
