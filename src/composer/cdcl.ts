/**
 * Conflict-driven search over variables with small finite domains. Each variable holds one of `size`
 * values or nothing, and a domain is a bitset over those `size + 1` choices.
 *
 * A nogood is a list of terms that must not all hold, where a term says "this variable's value is in
 * this set". Unit propagation shrinks domains, and a conflict is resolved into a new nogood, as in
 * PubGrub. It knows nothing about packages.
 * @module
 */

export type Mask = Uint32Array;

export interface Term {
	v: number;
	mask: Mask;
}

export interface Nogood<C> {
	terms: Term[];
	/** What the caller said about an input nogood, or the two nogoods a derived one came from. */
	cause: { input: C; from?: undefined } | { input?: undefined; from: [Nogood<C>, Nogood<C>] };
}

export interface SearchHooks {
	/** Called before each decision; throw to stop the search. */
	decision?(v: number, level: number): void;
	conflict?(): void;
	/** The value to try first. `domain` never includes "nothing". Default: the lowest index. */
	choose?(v: number, domain: Mask, current: (u: number) => Mask): number;
}

export type SearchResult<C> =
	{ model: Int32Array; conflict?: undefined } | { model?: undefined; conflict: Nogood<C> };

interface Step<C> {
	v: number;
	after: Mask;
	before: Mask;
	level: number;
	reason: Nogood<C> | null;
}

export function emptyMask(size: number): Mask {
	return new Uint32Array((size >>> 5) + 1);
}

export function setBit(mask: Mask, i: number): void {
	mask[i >>> 5] = (mask[i >>> 5] as number) | (1 << (i & 31));
}

export function hasBit(mask: Mask, i: number): boolean {
	return ((mask[i >>> 5] as number) & (1 << (i & 31))) !== 0;
}

/** Every choice of a variable of `size` values, "nothing" included. */
export function fullMask(size: number): Mask {
	const out = emptyMask(size);
	for (let i = 0; i <= size; i++) setBit(out, i);
	return out;
}

/** The choices of a variable of `size` values that are not in `mask`. */
export function complement(mask: Mask, size: number): Mask {
	const out = fullMask(size);
	for (let i = 0; i < out.length; i++) out[i] = (out[i] as number) & ~(mask[i] as number);
	return out;
}

export function isEmpty(mask: Mask): boolean {
	for (const word of mask) if (word !== 0) return false;
	return true;
}

export function countBits(mask: Mask): number {
	let n = 0;
	for (let word of mask) {
		word -= (word >>> 1) & 0x55555555;
		word = (word & 0x33333333) + ((word >>> 2) & 0x33333333);
		n += (((word + (word >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
	}
	return n;
}

export function firstBit(mask: Mask): number {
	for (let i = 0; i < mask.length; i++) {
		const word = mask[i] as number;
		if (word !== 0) return i * 32 + (31 - Math.clz32(word & -word));
	}
	return -1;
}

function subset(a: Mask, b: Mask): boolean {
	for (let i = 0; i < a.length; i++)
		if (((a[i] as number) & ~(b[i] as number)) !== 0) return false;
	return true;
}

function disjoint(a: Mask, b: Mask): boolean {
	for (let i = 0; i < a.length; i++)
		if (((a[i] as number) & (b[i] as number)) !== 0) return false;
	return true;
}

export class Search<C> {
	readonly #sizes: number[] = [];
	#domain: Mask[] = [];
	readonly #history: number[][] = [];
	readonly #occurs: Nogood<C>[][] = [];
	readonly #initial: Mask[] = [];
	readonly #learned = new Set<Nogood<C>>();
	// nogoods that can be left unmet by variables nothing forces yet; see #openChoice
	readonly #choices: Nogood<C>[] = [];
	readonly #all: Nogood<C>[] = [];
	#trail: Step<C>[] = [];
	#level = 0;
	#queue: number[] = [];
	#contradiction: Nogood<C> | undefined;
	learnedUses = 0;
	maxLevel = 0;

	addVar(size: number): number {
		const v = this.#sizes.length;
		this.#sizes.push(size);
		this.#domain.push(fullMask(size));
		this.#initial.push(fullMask(size));
		this.#history.push([]);
		this.#occurs.push([]);
		return v;
	}

	add(terms: readonly Term[], input: C): void {
		const merged = this.#merge(terms);
		if (!merged) return;
		const nogood: Nogood<C> = { terms: merged, cause: { input } };
		if (merged.length === 0) this.#contradiction ??= nogood;
		else {
			this.#attach(nogood);
			const nothing = merged.filter((t) => hasBit(t.mask, this.#sizes[t.v] as number));
			if (nothing.length > 1) this.#choices.push(nogood);
		}
	}

	// one term per variable; undefined when the nogood can never hold
	#merge(terms: readonly Term[]): Term[] | undefined {
		const byVar = new Map<number, Mask>();
		for (const t of terms) {
			const have = byVar.get(t.v);
			if (!have) byVar.set(t.v, t.mask.slice());
			else
				for (let i = 0; i < have.length; i++)
					have[i] = (have[i] as number) & (t.mask[i] as number);
		}
		const out: Term[] = [];
		for (const [v, mask] of byVar) {
			if (isEmpty(mask)) return undefined;
			if (!subset(this.#initial[v] as Mask, mask)) out.push({ v, mask });
		}
		return out;
	}

	#attach(nogood: Nogood<C>): void {
		this.#all.push(nogood);
		for (const t of nogood.terms) (this.#occurs[t.v] as Nogood<C>[]).push(nogood);
	}

	#assign(v: number, after: Mask, reason: Nogood<C> | null): void {
		(this.#history[v] as number[]).push(this.#trail.length);
		this.#trail.push({
			v,
			after,
			before: this.#domain[v] as Mask,
			level: this.#level,
			reason
		});
		this.#domain[v] = after;
		this.#queue.push(v);
	}

	/** Applies one nogood. Returns it when every term already holds. */
	#check(nogood: Nogood<C>): Nogood<C> | undefined {
		let open: Term | undefined;
		for (const t of nogood.terms) {
			const domain = this.#domain[t.v] as Mask;
			if (subset(domain, t.mask)) continue;
			if (open || disjoint(domain, t.mask)) return undefined;
			open = t;
		}
		if (!open) return nogood;
		const domain = this.#domain[open.v] as Mask;
		const next = domain.slice();
		for (let i = 0; i < next.length; i++)
			next[i] = (next[i] as number) & ~(open.mask[i] as number);
		if (this.#learned.has(nogood)) this.learnedUses++;
		this.#assign(open.v, next, nogood);
		return undefined;
	}

	#propagate(): Nogood<C> | undefined {
		for (let head = 0; head < this.#queue.length; head++) {
			for (const nogood of this.#occurs[this.#queue[head] as number] as Nogood<C>[]) {
				const conflict = this.#check(nogood);
				if (conflict) return conflict;
			}
		}
		this.#queue = [];
		return undefined;
	}

	/** The trail index at which the term first held, or -1 when it held before any assignment. */
	#satisfier(t: Term): number {
		if (subset(this.#initial[t.v] as Mask, t.mask)) return -1;
		for (const i of this.#history[t.v] as number[])
			if (subset((this.#trail[i] as Step<C>).after, t.mask)) return i;
		return -1;
	}

	#backjump(level: number): void {
		while (this.#trail.length > 0 && (this.#trail.at(-1) as Step<C>).level > level) {
			const step = this.#trail.pop() as Step<C>;
			this.#domain[step.v] = step.before;
			(this.#history[step.v] as number[]).pop();
		}
		this.#level = level;
		this.#queue = [];
	}

	/** Turns a conflict into a learned nogood and jumps back. Returns it when nothing can. */
	#resolve(conflict: Nogood<C>): Nogood<C> | undefined {
		let current = conflict;
		for (;;) {
			if (current.terms.length === 0) return current;
			const at = current.terms.map((t) => this.#satisfier(t));
			let k = 0;
			for (let i = 1; i < at.length; i++) if ((at[i] as number) > (at[k] as number)) k = i;
			const index = at[k] as number;
			if (index < 0) return current;
			const step = this.#trail[index] as Step<C>;
			let previous = 0;
			for (let i = 0; i < at.length; i++) {
				if (i === k || (at[i] as number) < 0) continue;
				previous = Math.max(previous, (this.#trail[at[i] as number] as Step<C>).level);
			}
			if (step.level > previous) {
				this.#backjump(previous);
				if (current !== conflict) {
					this.#learned.add(current);
					this.#attach(current);
				}
				this.#check(current);
				return undefined;
			}
			// a decision is always the first step of its level, so this step has a reason
			const reason = step.reason as Nogood<C>;
			current = this.#resolvent(current, reason, step.v);
		}
	}

	#resolvent(a: Nogood<C>, b: Nogood<C>, pivot: number): Nogood<C> {
		const mine = a.terms.find((t) => t.v === pivot) as Term;
		const theirs = b.terms.find((t) => t.v === pivot) as Term;
		const union = mine.mask.slice();
		for (let i = 0; i < union.length; i++)
			union[i] = (union[i] as number) | (theirs.mask[i] as number);
		const rest = [...a.terms, ...b.terms].filter((t) => t.v !== pivot);
		const terms = this.#merge([...rest, { v: pivot, mask: union }]) as Term[];
		return { terms, cause: { from: [a, b] } };
	}

	// a variable that must take a value and has more than one left, fewest first
	#forced(): number {
		let best = -1;
		let size = Infinity;
		for (let v = 0; v < this.#sizes.length; v++) {
			const domain = this.#domain[v] as Mask;
			if (hasBit(domain, this.#sizes[v] as number)) continue;
			const n = countBits(domain);
			if (n > 1 && n < size) {
				best = v;
				size = n;
				if (n === 2) break;
			}
		}
		return best;
	}

	/** A nogood that would hold if every variable free to stay empty did, and a variable to break it. */
	#openChoice(): { v: number; values: Mask } | undefined {
		for (const nogood of this.#choices) {
			const holds = nogood.terms.every((t) => {
				const domain = this.#domain[t.v] as Mask;
				const size = this.#sizes[t.v] as number;
				return hasBit(domain, size) ? hasBit(t.mask, size) : subset(domain, t.mask);
			});
			if (!holds) continue;
			for (const t of nogood.terms) {
				const values = (this.#domain[t.v] as Mask).slice();
				for (let i = 0; i < values.length; i++)
					values[i] = (values[i] as number) & ~(t.mask[i] as number);
				if (!isEmpty(values)) return { v: t.v, values };
			}
		}
		return undefined;
	}

	solve(hooks: SearchHooks = {}): SearchResult<C> {
		if (this.#contradiction) return { conflict: this.#contradiction };
		for (const nogood of this.#all) {
			const conflict = this.#check(nogood);
			if (conflict) return { conflict: this.#resolve(conflict) as Nogood<C> };
		}
		for (;;) {
			const conflict = this.#propagate();
			if (conflict) {
				hooks.conflict?.();
				const root = this.#resolve(conflict);
				if (root) return { conflict: root };
				continue;
			}
			let v = this.#forced();
			let values: Mask | undefined = v >= 0 ? (this.#domain[v] as Mask) : undefined;
			if (v < 0) {
				const open = this.#openChoice();
				if (!open) break;
				({ v, values } = open);
			}
			hooks.decision?.(v, this.#level);
			this.#level++;
			if (this.#level > this.maxLevel) this.maxLevel = this.#level;
			const size = this.#sizes[v] as number;
			const offered = values as Mask;
			const value =
				hooks.choose?.(v, offered, (u) => this.#domain[u] as Mask) ?? firstBit(offered);
			const only = emptyMask(size);
			setBit(only, value);
			this.#assign(v, only, null);
		}
		const model = new Int32Array(this.#sizes.length);
		for (let v = 0; v < model.length; v++) {
			const size = this.#sizes[v] as number;
			const domain = this.#domain[v] as Mask;
			model[v] = hasBit(domain, size) ? -1 : firstBit(domain);
		}
		return { model };
	}
}
