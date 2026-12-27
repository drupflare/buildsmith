import type { Interp } from './config-eval';
import {
	blankedArrays,
	Closure,
	Native,
	Obj,
	RegexV,
	TREE_ROOT,
	Unknown,
	type Value
} from './config-value';

/** Returned by `nativeMember` when the receiver has no native member of that name. */
export const MISSING: unique symbol = Symbol('missing');

/** `fs` calls that change files. At config time they are recorded as effects, never run. */
const WRITE_FNS = [
	'writeFileSync',
	'appendFileSync',
	'copyFileSync',
	'cpSync',
	'mkdirSync',
	'rmSync',
	'unlinkSync',
	'renameSync'
];

/** Node's `path.posix.normalize`, for the separators a tree path uses. */
export function normalizePosix(p: string): string {
	const abs = p.startsWith('/');
	const out: string[] = [];
	for (const seg of p.split('/')) {
		if (seg === '' || seg === '.') continue;
		if (seg === '..') {
			if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
			else if (!abs) out.push('..');
			continue;
		}
		out.push(seg);
	}
	const joined = out.join('/');
	return abs ? `/${joined}` : joined || '.';
}

function dirnamePosix(p: string): string {
	const trimmed = p.length > 1 ? p.replace(/\/+$/, '') : p;
	const idx = trimmed.lastIndexOf('/');
	if (idx < 0) return '.';
	if (idx === 0) return '/';
	return trimmed.slice(0, idx);
}

function basenamePosix(p: string, ext?: string): string {
	const trimmed = p.length > 1 ? p.replace(/\/+$/, '') : p;
	const base = trimmed.slice(trimmed.lastIndexOf('/') + 1);
	if (ext && base !== ext && base.endsWith(ext)) return base.slice(0, -ext.length);
	return base;
}

function extnamePosix(p: string): string {
	const base = basenamePosix(p);
	const idx = base.lastIndexOf('.');
	return idx <= 0 ? '' : base.slice(idx);
}

/** Translates one glob into a regex over tree paths; undefined for syntax the reader does not model. */
export function globToRegex(pattern: string): RegExp | undefined {
	const body = translateGlob(pattern);
	return body === undefined ? undefined : new RegExp(`^${body}$`);
}

function translateGlob(pattern: string): string | undefined {
	if (/[[\]()!+@]/.test(pattern)) return undefined;
	let out = '';
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i] as string;
		if (c === '*') {
			if (pattern[i + 1] === '*' && pattern[i + 2] === '/') {
				out += '(?:[^/]*/)*';
				i += 2;
			} else {
				out += '[^/]*';
			}
		} else if (c === '?') {
			out += '[^/]';
		} else if (c === '{') {
			const end = pattern.indexOf('}', i);
			if (end < 0) return undefined;
			const alts = pattern
				.slice(i + 1, end)
				.split(',')
				.map(translateGlob);
			if (alts.some((alt) => alt === undefined)) return undefined;
			out += `(?:${alts.join('|')})`;
			i = end;
		} else {
			out += c.replace(/[.+^$|\\(){}[\]*?]/g, '\\$&');
		}
	}
	return out;
}

/** `*` and `**` skip dot segments unless the pattern names one literally. */
function globMatchesDot(pattern: string): boolean {
	return pattern.startsWith('.') || pattern.includes('/.');
}

function fn(name: string, body: (self: Value, args: Value[]) => Value): Native {
	return new Native(name, body);
}

function opaqueObj(props: [string, Value][] = []): Obj {
	const obj = new Obj();
	for (const [key, value] of props) obj.props.set(key, value);
	obj.opaque = true;
	obj.host = true;
	return obj;
}

/**
 * Platform globals the reader models. Their results are data the platform made, so they are built-in
 * unknowns unless the argument is a plain literal object the reader can read in full.
 */
export function platformGlobals(interp: Interp): [string, Value][] {
	const listing = (pick: (o: Obj) => Value[]) =>
		fn('Object.listing', (_self, args) => {
			const obj = args[0];
			if (!(obj instanceof Obj) || obj.opaque || obj.accessors.size > 0) {
				return interp.builtinHere('Object listing');
			}
			return pick(obj);
		});
	const unknown = (what: string) => fn(what, () => interp.builtinHere(what));
	const object = opaqueObj([
		['entries', listing((o) => [...o.props].map(([key, value]) => [key, value]))],
		['keys', listing((o) => [...o.props.keys()])],
		['values', listing((o) => [...o.props.values()])],
		['fromEntries', unknown('Object.fromEntries')],
		[
			'assign',
			fn('Object.assign', (_self, args) => {
				interp.taintValue(args[0], true);
				return interp.builtinHere('Object.assign');
			})
		]
	]);
	const array = opaqueObj([
		[
			'isArray',
			fn('Array.isArray', (_self, args) => {
				const value = args[0];
				if (value instanceof Unknown) return value;
				return Array.isArray(value);
			})
		]
	]);
	return [
		['Object', object],
		['Array', array]
	];
}

/** The module object for an import of `source`, or undefined when the reader does not model it. */
export function nativeModule(source: string, interp: Interp): Obj | undefined {
	const name = source.startsWith('node:') ? source.slice(5) : source;
	switch (name) {
		case 'path':
			return pathModule(interp);
		case 'url':
			return urlModule(interp);
		case 'fs':
			return fsModule(interp);
		case 'os':
			return opaqueObj();
		case 'process':
			return opaqueObj([['env', interp.processEnv]]);
		case 'vite':
			return viteModule(interp);
		default:
			return undefined;
	}
}

function pathModule(interp: Interp): Obj {
	const stringArg = (args: Value[], name: string): string | Unknown => {
		const [first] = args;
		return typeof first === 'string' ? first : interp.unkHere('expression', name);
	};
	return opaqueObj([
		['sep', '/'],
		['delimiter', ':'],
		[
			'resolve',
			fn('path.resolve', (_self, args) => {
				for (const arg of args)
					if (typeof arg !== 'string')
						return interp.unkHere('expression', 'path.resolve');
				const parts = args as string[];
				let start = parts.length - 1;
				while (start >= 0 && !parts[start]?.startsWith('/')) start--;
				if (start < 0)
					return interp.unkHere(
						'expression',
						'path.resolve of a relative path (process.cwd)'
					);
				return normalizePosix(parts.slice(start).join('/'));
			})
		],
		[
			'join',
			fn('path.join', (_self, args) => {
				for (const arg of args)
					if (typeof arg !== 'string') return interp.unkHere('expression', 'path.join');
				return normalizePosix((args as string[]).join('/') || '.');
			})
		],
		[
			'normalize',
			fn('path.normalize', (_self, args) => {
				const p = stringArg(args, 'path.normalize');
				return p instanceof Unknown ? p : normalizePosix(p);
			})
		],
		[
			'dirname',
			fn('path.dirname', (_self, args) => {
				const p = stringArg(args, 'path.dirname');
				return p instanceof Unknown ? p : dirnamePosix(p);
			})
		],
		[
			'basename',
			fn('path.basename', (_self, args) => {
				const p = stringArg(args, 'path.basename');
				if (p instanceof Unknown) return p;
				const ext = args[1];
				return basenamePosix(p, typeof ext === 'string' ? ext : undefined);
			})
		],
		[
			'extname',
			fn('path.extname', (_self, args) => {
				const p = stringArg(args, 'path.extname');
				return p instanceof Unknown ? p : extnamePosix(p);
			})
		],
		[
			'isAbsolute',
			fn('path.isAbsolute', (_self, args) => {
				const p = stringArg(args, 'path.isAbsolute');
				return p instanceof Unknown ? p : p.startsWith('/');
			})
		]
	]);
}

function urlModule(interp: Interp): Obj {
	return opaqueObj([
		[
			'fileURLToPath',
			fn('url.fileURLToPath', (_self, args) => {
				const url = args[0];
				if (typeof url !== 'string' || !url.startsWith('file://')) {
					return interp.unkHere(
						'expression',
						'fileURLToPath of a value that is not a file URL'
					);
				}
				return decodeURIComponent(url.slice('file://'.length));
			})
		]
	]);
}

/** `fs` with `globSync` over the tree; reads are unknown and writes are recorded as effects. */
function fsModule(interp: Interp): Obj {
	const globSync = fn('fs.globSync', (_self, args) => {
		const [patterns, options] = args;
		const cwd = options instanceof Obj ? options.props.get('cwd') : undefined;
		if (typeof cwd !== 'string' || !(cwd === TREE_ROOT || cwd.startsWith(`${TREE_ROOT}/`))) {
			return interp.builtinHere('fs.globSync without a cwd inside the tree');
		}
		const list = Array.isArray(patterns) ? patterns : [patterns];
		const matchers: { regex: RegExp; dot: boolean }[] = [];
		for (const pattern of list) {
			if (typeof pattern !== 'string')
				return interp.unkHere('expression', 'fs.globSync pattern');
			const regex = globToRegex(pattern);
			if (!regex) return interp.unkHere('expression', `fs.globSync pattern ${pattern}`);
			matchers.push({ regex, dot: globMatchesDot(pattern) });
		}
		const prefix = cwd.slice(TREE_ROOT.length).replace(/^\//, '');
		const out: string[] = [];
		for (const file of interp.treeFiles) {
			if (prefix && !file.startsWith(`${prefix}/`)) continue;
			const rel = prefix ? file.slice(prefix.length + 1) : file;
			const hidden = rel.split('/').some((seg) => seg.startsWith('.'));
			if (hidden && !matchers.some((m) => m.dot)) continue;
			if (matchers.some((m) => m.regex.test(rel)) && !out.includes(rel)) out.push(rel);
		}
		return out;
	});
	const reads = ['existsSync', 'readFileSync', 'statSync', 'readdirSync'].map(
		(name): [string, Value] => [name, fn(`fs.${name}`, () => interp.builtinHere(`fs.${name}`))]
	);
	const writes = WRITE_FNS.map((name): [string, Value] => [
		name,
		fn(`fs.${name}`, () => {
			interp.effects.push(interp.siteHere());
			return undefined;
		})
	]);
	return opaqueObj([['globSync', globSync], ...reads, ...writes]);
}

/** `vite`: `defineConfig` runs a callback with the build's context; `loadEnv` reads files outside the tree. */
function viteModule(interp: Interp): Obj {
	return opaqueObj([
		[
			'defineConfig',
			fn('vite.defineConfig', (_self, args) => {
				const config = args[0];
				if (!(config instanceof Closure)) return config;
				const ctx = new Obj();
				ctx.props.set('mode', interp.mode);
				ctx.props.set('command', 'build');
				ctx.props.set('isSsrBuild', false);
				ctx.props.set('isPreview', false);
				return interp.callClosure(config, [ctx]);
			})
		],
		[
			'loadEnv',
			fn('vite.loadEnv', () =>
				interp.unkHere('expression', 'loadEnv reads .env files outside the tree')
			)
		],
		[
			'normalizePath',
			fn('vite.normalizePath', (_self, args) => {
				const p = args[0];
				return typeof p === 'string'
					? p.replace(/\\/g, '/')
					: interp.unkHere('expression', 'normalizePath');
			})
		]
	]);
}

/** Methods and indexes of arrays, strings and regular expressions. Objects are read by the evaluator. */
export function nativeMember(obj: Value, key: string, interp: Interp): Value | typeof MISSING {
	if (Array.isArray(obj)) {
		if (blankedArrays.has(obj)) return interp.unkHere('expression', key);
		return arrayMember(obj, key, interp);
	}
	if (typeof obj === 'string') return stringMember(obj, key, interp);
	if (obj instanceof RegexV) return regexMember(obj, key, interp);
	return MISSING;
}

function arrayMember(arr: Value[], key: string, interp: Interp): Value | typeof MISSING {
	if (/^\d+$/.test(key)) return arr[Number(key)];
	switch (key) {
		case 'length':
			return arr.length;
		case 'map':
			return fn('Array.map', (_self, args) => {
				const callback = args[0];
				if (callback instanceof Unknown) return callback;
				return arr.map((item, index) =>
					interp.callValue(callback, undefined, [item, index, arr])
				);
			});
		case 'filter':
			return fn('Array.filter', (_self, args) => {
				const callback = args[0];
				if (callback instanceof Unknown) return callback;
				const out: Value[] = [];
				for (const [index, item] of arr.entries()) {
					const keep = interp.truthyOf(
						interp.callValue(callback, undefined, [item, index, arr])
					);
					if (keep instanceof Unknown) return keep;
					if (keep) out.push(item);
				}
				return out;
			});
		case 'join':
			return fn('Array.join', (_self, args) => {
				const sep = args[0] === undefined ? ',' : args[0];
				if (!arr.every(isPrimitive) || typeof sep !== 'string')
					return interp.unkHere('expression', 'join');
				return arr.map((v) => (v === null || v === undefined ? '' : String(v))).join(sep);
			});
		case 'sort':
			return fn('Array.sort', (_self, args) => {
				if (args[0] !== undefined)
					return interp.unkHere('expression', 'sort with a comparator');
				if (!arr.every((v) => typeof v === 'string' || typeof v === 'number')) {
					return interp.unkHere('expression', 'sort of mixed values');
				}
				return arr.sort();
			});
		case 'includes':
			return fn('Array.includes', (_self, args) => {
				if (!arr.every(isPrimitive) || !isPrimitive(args[0]))
					return interp.unkHere('expression', 'includes');
				return arr.includes(args[0] as string);
			});
		case 'pop':
			return fn('Array.pop', () => arr.pop());
		case 'push':
			return fn('Array.push', (_self, args) => arr.push(...args));
		default:
			return MISSING;
	}
}

function stringMember(str: string, key: string, interp: Interp): Value | typeof MISSING {
	if (/^\d+$/.test(key)) return str[Number(key)];
	switch (key) {
		case 'length':
			return str.length;
		case 'split':
			return fn('String.split', (_self, args) => {
				if (args.length > 1 || args[0] instanceof RegexV)
					return interp.unkHere('expression', 'split with a regex or limit');
				const sep = args[0];
				if (sep === undefined) return [str];
				return typeof sep === 'string'
					? str.split(sep)
					: interp.unkHere('expression', 'split');
			});
		case 'startsWith':
			return fn('String.startsWith', (_self, args) => {
				const needle = args[0];
				return typeof needle === 'string'
					? str.startsWith(needle)
					: interp.unkHere('expression', key);
			});
		case 'endsWith':
			return fn('String.endsWith', (_self, args) => {
				const needle = args[0];
				return typeof needle === 'string'
					? str.endsWith(needle)
					: interp.unkHere('expression', key);
			});
		case 'includes':
			return fn('String.includes', (_self, args) => {
				const needle = args[0];
				return typeof needle === 'string'
					? str.includes(needle)
					: interp.unkHere('expression', key);
			});
		case 'replace':
			return fn('String.replace', (_self, args) => {
				const [from, to] = args;
				if (typeof from !== 'string' || typeof to !== 'string' || to.includes('$')) {
					return interp.unkHere('expression', 'replace with a pattern');
				}
				return str.replace(from, to);
			});
		case 'slice':
			return fn('String.slice', (_self, args) => {
				const [start, end] = args;
				const ok = (v: Value) => v === undefined || typeof v === 'number';
				if (!ok(start) || !ok(end)) return interp.unkHere('expression', 'slice');
				return str.slice(start as number | undefined, end as number | undefined);
			});
		case 'match':
			return fn('String.match', (_self, args) => {
				const re = args[0];
				const compiled = re instanceof RegexV ? compileRegex(re) : undefined;
				if (!compiled)
					return interp.unkHere('expression', 'match with a non-regex or stateful regex');
				const found = str.match(compiled);
				return found ? Array.from(found) : null;
			});
		case 'toLowerCase':
			return fn('String.toLowerCase', () => str.toLowerCase());
		case 'toUpperCase':
			return fn('String.toUpperCase', () => str.toUpperCase());
		case 'trim':
			return fn('String.trim', () => str.trim());
		case 'toString':
			return fn('String.toString', () => str);
		default:
			return MISSING;
	}
}

function regexMember(re: RegexV, key: string, interp: Interp): Value | typeof MISSING {
	if (key !== 'test') return MISSING;
	return fn('RegExp.test', (_self, args) => {
		const subject = args[0];
		const compiled = compileRegex(re);
		if (typeof subject !== 'string' || !compiled)
			return interp.unkHere('expression', 'regex test');
		return compiled.test(subject);
	});
}

/** Stateless regexes only: `g` and `y` keep a position between calls. */
function compileRegex(re: RegexV): RegExp | undefined {
	if (/[gy]/.test(re.flags)) return undefined;
	return new RegExp(re.pattern, re.flags);
}

function isPrimitive(v: Value): boolean {
	return (
		typeof v === 'string' ||
		typeof v === 'number' ||
		typeof v === 'boolean' ||
		v === null ||
		v === undefined
	);
}
