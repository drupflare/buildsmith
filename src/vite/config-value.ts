import type { ConfigResidual } from './types';

/** Where the tree sits for `import.meta.url` and `__dirname`; the Vite root is a directory below it. */
export const TREE_ROOT = '/bundle';

/** An ESTree node as the configured parser returns it. */
export type Node = { type: string; start: number; end: number } & Record<string, any>;

/** One parsed source the reader evaluates. `abs` is where `import.meta.url` points. */
export interface Mod {
	/** Path relative to the Vite root, for residual sites. */
	file: string;
	abs: string;
	text: string;
	lineStarts: number[];
}

export interface Site {
	file: string;
	line: number;
}

/** A value the reader could not know without running code. Carries the reason and where it came from. */
export class Unknown {
	/** True for a value the platform made (a file read, a Set): its methods are built-in methods. */
	constructor(
		readonly kind: ConfigResidual['kind'],
		readonly what: string,
		readonly site: Site,
		readonly builtin = false
	) {}
}

/** A plain object. Keys not in `props` read as undefined unless `opaque` says they might exist. */
export class Obj {
	readonly props = new Map<string, Value>();
	/** Where each literal key was written, for residuals about a key. */
	readonly sites = new Map<string, Site>();
	/** Getter or setter keys, with the scope their function was written in. */
	readonly accessors = new Map<string, Scope>();
	opaque = false;
	/** A host module the reader models in full; its functions write no config value, so taint leaves it. */
	host = false;
}

/** Arrays whose contents the reader no longer knows; every read of one is unknown. */
export const blankedArrays = new WeakSet<Value[]>();

export class Closure {
	constructor(
		readonly node: Node,
		readonly scope: Scope
	) {}
}

export class Native {
	constructor(
		readonly name: string,
		readonly fn: (self: Value, args: Value[]) => Value
	) {}
}

/** A binding imported from an npm or project module the reader does not evaluate. */
export class Ref {
	constructor(
		readonly source: string,
		readonly name: string
	) {}
}

/** The result of calling a Ref: a plugin when the source is a known plugin package. */
export class PluginCall {
	constructor(
		readonly source: string,
		readonly name: string,
		readonly args: Value[],
		readonly site: Site
	) {}
}

export class RegexV {
	constructor(
		readonly pattern: string,
		readonly flags: string
	) {}
}

export type Value =
	| string
	| number
	| boolean
	| null
	| undefined
	| Value[]
	| Obj
	| Closure
	| Native
	| Ref
	| PluginCall
	| RegexV
	| Unknown;

export interface Binding {
	value: Value;
	mutable: boolean;
}

export class Scope {
	readonly vars = new Map<string, Binding>();

	constructor(
		readonly parent: Scope | null,
		readonly mod: Mod
	) {}

	find(name: string): Binding | undefined {
		for (let scope: Scope | null = this; scope; scope = scope.parent) {
			const binding = scope.vars.get(name);
			if (binding) return binding;
		}
		return undefined;
	}
}

export function lineOf(mod: Mod, offset: number): number {
	let low = 0;
	let high = mod.lineStarts.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if ((mod.lineStarts[mid] ?? 0) <= offset) low = mid;
		else high = mid - 1;
	}
	return low + 1;
}

export function lineStartsOf(text: string): number[] {
	const starts = [0];
	for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
	return starts;
}
