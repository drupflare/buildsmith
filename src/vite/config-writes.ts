import type { Interp } from './config-eval';
import {
	Closure,
	Native,
	Obj,
	PluginCall,
	Ref,
	RegexV,
	Scope,
	TREE_ROOT,
	Unknown,
	type Node,
	type Value
} from './config-value';

export type HookScan = { writes: string[] } | { reason: string };

/** `fs` calls that write a file; the value is the argument index of the path written. */
const FS_WRITE_PATH: Record<string, number> = {
	writeFileSync: 0,
	appendFileSync: 0,
	copyFileSync: 1
};
const FS_READS = new Set(['existsSync', 'readFileSync', 'statSync', 'readdirSync', 'globSync']);
/** `mkdirSync` only creates directories, which carry no build output. */
const FS_HARMLESS = new Set(['mkdirSync']);
/** Natives that neither write nor run project code. */
const PURE_NATIVE = /^(console\.|JSON\.|path\.|url\.)/;
const GLOBAL_FNS = new Set(['String', 'Number', 'Boolean', 'Error', 'TypeError', 'parseInt']);
const GLOBAL_METHODS: Record<string, Set<string>> = {
	JSON: new Set(['parse', 'stringify']),
	Object: new Set(['entries', 'keys', 'values', 'fromEntries', 'assign']),
	Array: new Set(['isArray', 'from']),
	Number: new Set(['isInteger', 'isNaN', 'isFinite']),
	Math: new Set(['random', 'min', 'max', 'floor', 'ceil', 'round', 'abs']),
	console: new Set(['log', 'warn', 'error', 'info', 'debug'])
};
const NEW_OK = new Set(['Set', 'Map', 'Error', 'TypeError', 'RegExp', 'URL']);
/** Methods of strings, arrays, RegExp, Map and Set. */
const BUILTIN_METHODS = new Set([
	'map',
	'filter',
	'forEach',
	'reduce',
	'reduceRight',
	'some',
	'every',
	'find',
	'findIndex',
	'includes',
	'indexOf',
	'lastIndexOf',
	'join',
	'slice',
	'split',
	'sort',
	'concat',
	'flat',
	'flatMap',
	'push',
	'pop',
	'shift',
	'unshift',
	'reverse',
	'at',
	'keys',
	'values',
	'entries',
	'has',
	'get',
	'set',
	'add',
	'replace',
	'replaceAll',
	'match',
	'matchAll',
	'test',
	'exec',
	'search',
	'startsWith',
	'endsWith',
	'trim',
	'trimStart',
	'trimEnd',
	'toLowerCase',
	'toUpperCase',
	'padStart',
	'padEnd',
	'repeat',
	'charAt',
	'codePointAt',
	'substring',
	'substr',
	'localeCompare',
	'normalize',
	'toString',
	'toFixed',
	'hasOwnProperty'
]);

/** Names every plain object inherits. The reader does not model them, so a call on one is never taken as a missing method. */
const OBJECT_PROTOTYPE = new Set([
	'toString',
	'toLocaleString',
	'valueOf',
	'hasOwnProperty',
	'isPrototypeOf',
	'propertyIsEnumerable',
	'constructor',
	'__proto__',
	'__defineGetter__',
	'__defineSetter__',
	'__lookupGetter__',
	'__lookupSetter__'
]);

/** Array methods that call their first argument once per item, with the item, its index and the array. */
const ITEM_CALLBACKS = new Set([
	'map',
	'forEach',
	'filter',
	'some',
	'every',
	'find',
	'findIndex',
	'flatMap'
]);

class Refused {
	constructor(readonly reason: string) {}
}

function refuse(reason: string): never {
	throw new Refused(reason);
}

/**
 * Lists the files a plugin hook writes, following the calls it makes into the project's own modules.
 * Returns the reason instead when the hook calls code the reader cannot read, or writes a path it
 * cannot evaluate. A method call is taken as built-in when its receiver is built-in or a value the
 * reader cannot see and the name is a standard method; a package value is never taken that way.
 */
export function scanHook(hook: Closure, interp: Interp): HookScan {
	const scan = new Scan(interp);
	try {
		scan.run(hook, undefined, true);
		return { writes: scan.writes };
	} catch (error) {
		if (error instanceof Refused) return { reason: error.reason };
		throw error;
	}
}

class Scan {
	readonly writes: string[] = [];
	private readonly stack: Node[] = [];
	private readonly locals = new Set<Scope>();
	private calls = 0;

	constructor(private readonly interp: Interp) {}

	/** Scans one function. `args` undefined means the caller is unknown, so every parameter is unknown. */
	run(fn: Closure, args: Value[] | undefined, top: boolean): void {
		// A function already on the stack is being listed by the call that entered it.
		if (this.stack.includes(fn.node)) return;
		if (++this.calls > 500) refuse('calls more code than the reader lists');
		this.stack.push(fn.node);
		const scope = this.child(fn.scope);
		const unknownArg = () => this.interp.unkHere('expression', 'argument');
		(fn.node.params as Node[]).forEach((param, index) => {
			if (param.type === 'RestElement') {
				const rest = args ? args.slice(index) : unknownArg();
				this.interp.bindPattern(param.argument, rest, scope, true);
				return;
			}
			this.interp.bindPattern(param, args ? args[index] : unknownArg(), scope, true);
		});
		if (fn.node.expression) {
			if (top) this.returnValue(fn.node.body as Node);
			this.visit(fn.node.body as Node, scope, top);
		} else {
			this.statements(fn.node.body.body as Node[], scope, top);
		}
		this.stack.pop();
	}

	private child(parent: Scope): Scope {
		const scope = new Scope(parent, parent.mod);
		this.locals.add(scope);
		return scope;
	}

	private statements(list: Node[], scope: Scope, top: boolean): void {
		for (const stmt of list) {
			if (stmt.type === 'FunctionDeclaration') {
				scope.vars.set(stmt.id.name, { value: new Closure(stmt, scope), mutable: false });
			}
		}
		for (const stmt of list) this.visit(stmt, scope, top);
	}

	private visit(node: Node | null | undefined, scope: Scope, top: boolean): void {
		if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
		switch (node.type) {
			case 'ReturnStatement':
				if (top && node.argument) this.returnValue(node.argument);
				this.visitChildren(node, scope, top);
				return;
			case 'ConditionalExpression': {
				const dead = this.deadBranch(node.test, scope);
				this.visit(node.test, scope, top);
				if (dead !== 'consequent') this.visit(node.consequent, scope, top);
				if (dead !== 'alternate') this.visit(node.alternate, scope, top);
				return;
			}
			case 'IfStatement': {
				const dead = this.deadBranch(node.test, scope);
				this.visit(node.test, scope, top);
				if (dead !== 'consequent') this.visit(node.consequent, scope, top);
				if (dead !== 'alternate') this.visit(node.alternate, scope, top);
				return;
			}
			case 'FunctionDeclaration':
				scope.vars.set(node.id.name, { value: new Closure(node, scope), mutable: false });
				return;
			case 'FunctionExpression':
			case 'ArrowFunctionExpression':
				this.run(new Closure(node, scope), undefined, false);
				return;
			case 'ClassDeclaration':
			case 'ClassExpression':
				refuse('defines a class the reader does not run');
				return;
			case 'BlockStatement':
				this.statements(node.body as Node[], this.child(scope), top);
				return;
			case 'VariableDeclaration':
				for (const declarator of node.declarations as Node[]) {
					this.visit(declarator.init, scope, top);
					const value = declarator.init
						? this.interp.evalIn(declarator.init, scope)
						: undefined;
					this.interp.bindPattern(declarator.id, value, scope, node.kind !== 'const');
				}
				return;
			case 'AssignmentExpression':
				this.target(node.left, scope);
				this.visit(node.right, scope, top);
				return;
			case 'UpdateExpression':
				this.target(node.argument, scope);
				return;
			case 'UnaryExpression':
				if (node.operator === 'delete') this.target(node.argument, scope);
				else this.visitChildren(node, scope, top);
				return;
			case 'NewExpression': {
				const ctor = node.callee.type === 'Identifier' ? node.callee.name : undefined;
				if (!ctor || !NEW_OK.has(ctor) || scope.find(ctor)) {
					refuse(`constructs ${ctor ?? 'a value'}, which the reader does not run`);
				}
				this.visitChildren(node, scope, top);
				return;
			}
			case 'CallExpression':
				this.call(node, scope);
				return;
			default:
				this.visitChildren(node, scope, top);
		}
	}

	private visitChildren(node: Node, scope: Scope, top: boolean): void {
		for (const key of Object.keys(node)) {
			if (key === 'type') continue;
			const value = (node as Record<string, unknown>)[key];
			for (const item of Array.isArray(value) ? value : [value]) {
				if (item && typeof item === 'object' && typeof (item as Node).type === 'string') {
					this.visit(item as Node, scope, top);
				}
			}
		}
	}

	/**
	 * The branch an `if` test can never take, when the value it tests is known: `typeof` against a
	 * primitive type and `Array.isArray` of a value the reader holds as a plain object or array.
	 */
	private deadBranch(test: Node, scope: Scope): 'consequent' | 'alternate' | undefined {
		const known = (expr: Node): Value | undefined => {
			if (expr.type !== 'Identifier') return undefined;
			const binding = scope.find(expr.name);
			return binding?.value;
		};
		if (
			test.type === 'BinaryExpression' &&
			(test.operator === '===' || test.operator === '==')
		) {
			const typed =
				test.left.type === 'UnaryExpression' && test.left.operator === 'typeof'
					? test.left.argument
					: undefined;
			const type = test.right.type === 'Literal' ? test.right.value : undefined;
			if (!typed || typeof type !== 'string') return undefined;
			const value = known(typed);
			if (value === undefined || value instanceof Unknown) return undefined;
			if (value instanceof Obj || Array.isArray(value)) {
				return ['string', 'number', 'boolean', 'undefined', 'bigint', 'symbol'].includes(
					type
				)
					? 'consequent'
					: undefined;
			}
			if (
				typeof value === 'string' ||
				typeof value === 'number' ||
				typeof value === 'boolean'
			) {
				return typeof value === type ? undefined : 'consequent';
			}
			return undefined;
		}
		if (test.type === 'CallExpression' && test.callee.type === 'MemberExpression') {
			const callee = test.callee;
			const isArray =
				callee.object.type === 'Identifier' &&
				callee.object.name === 'Array' &&
				!callee.computed &&
				callee.property.name === 'isArray' &&
				this.isGlobal('Array', scope);
			const arg = test.arguments[0] as Node | undefined;
			if (!isArray || !arg) return undefined;
			const value = known(arg);
			if (value instanceof Obj) return 'consequent';
			if (Array.isArray(value)) return 'alternate';
		}
		return undefined;
	}

	/** A hook's return value could change the build, so a non-empty return refuses the scan. */
	private returnValue(node: Node): void {
		const nullish =
			(node.type === 'Literal' && node.value === null) ||
			(node.type === 'Identifier' && node.name === 'undefined');
		if (!nullish) refuse('returns a value');
	}

	/** Assignments may only touch values this function made; anything else can change later reads. */
	private target(node: Node, scope: Scope): void {
		let root: Node = node;
		while (root.type === 'MemberExpression') root = root.object as Node;
		if (root.type === 'Identifier' && this.isLocal(root.name, scope)) {
			if (node.type === 'Identifier') {
				const binding = scope.find(node.name);
				if (binding) binding.value = this.interp.unkHere('expression', node.name);
			}
			return;
		}
		refuse('assigns a value outside the function');
	}

	private isLocal(name: string, scope: Scope): boolean {
		for (let s: Scope | null = scope; s; s = s.parent) {
			if (s.vars.has(name)) return this.locals.has(s);
		}
		return false;
	}

	private isGlobal(name: string, scope: Scope): boolean {
		const found = scope.find(name);
		return found === undefined || found === this.interp.global.vars.get(name);
	}

	private call(node: Node, scope: Scope): void {
		const callee = (
			node.callee.type === 'ChainExpression' ? node.callee.expression : node.callee
		) as Node;
		const args = node.arguments as Node[];
		if (callee.type === 'MemberExpression') {
			const name = !callee.computed
				? (callee.property.name as string)
				: callee.property.type === 'Literal' && typeof callee.property.value === 'string'
					? callee.property.value
					: undefined;
			if (name === undefined) refuse('calls code the reader does not run');
			const object = callee.object as Node;
			// a call inside the receiver (x.map(cb).sort()) runs code too, so it is scanned as well
			this.visit(object, scope, false);
			if (object.type === 'Identifier' && this.isGlobal(object.name, scope)) {
				if (GLOBAL_METHODS[object.name]?.has(name)) {
					this.scanArgs(args, scope);
					return;
				}
				refuse(`calls ${object.name}.${name}, which the reader does not run`);
			}
			const recv = this.interp.evalIn(object, scope);
			if (this.iterated(recv, name, args, scope)) return;
			this.method(recv, name, this.scanArgs(args, scope));
			return;
		}
		const values = this.scanArgs(args, scope);

		if (
			callee.type === 'Identifier' &&
			this.isGlobal(callee.name, scope) &&
			GLOBAL_FNS.has(callee.name)
		) {
			return;
		}
		this.invoke(this.interp.evalIn(callee, scope), callee, values);
	}

	/** Scans every argument, then evaluates it; a spread argument is unknown. */
	private scanArgs(args: Node[], scope: Scope): Value[] {
		for (const arg of args)
			this.visit(arg.type === 'SpreadElement' ? arg.argument : arg, scope, false);
		return args.map((arg) =>
			arg.type === 'SpreadElement'
				? this.interp.unkHere('expression', 'spread argument')
				: this.interp.evalIn(arg, scope)
		);
	}

	/**
	 * A callback given to a method of a known array, or of a platform list, runs once per item. The
	 * scan runs it with the item values, or with built-in items for a platform list. Returns false for
	 * any other call, which the caller scans as usual.
	 */
	private iterated(recv: Value, name: string, args: Node[], scope: Scope): boolean {
		const callback = args[0];
		if (!callback || !ITEM_CALLBACKS.has(name)) return false;
		if (callback.type !== 'FunctionExpression' && callback.type !== 'ArrowFunctionExpression') {
			return false;
		}
		const platform = recv instanceof Unknown && recv.builtin;
		if (!Array.isArray(recv) && !platform) return false;
		for (const arg of args.slice(1)) this.visit(arg, scope, false);
		const fn = new Closure(callback, scope);
		if (Array.isArray(recv)) {
			recv.forEach((item, index) => this.run(fn, [item, index, recv], false));
		} else {
			this.run(
				fn,
				[this.interp.builtinHere('item'), this.interp.builtinHere('index'), recv],
				false
			);
		}
		this.method(recv, name, []);
		return true;
	}

	private method(recv: Value, name: string, values: Value[]): void {
		if (recv instanceof Obj && recv.props.has('globSync')) {
			if (name in FS_WRITE_PATH) {
				const path = values[FS_WRITE_PATH[name] as number];
				if (typeof path !== 'string' || !path.startsWith(`${TREE_ROOT}/`)) {
					refuse('writes a path the reader cannot read');
				}
				this.writes.push(path);
				return;
			}
			if (FS_READS.has(name) || FS_HARMLESS.has(name)) return;
			refuse(`calls fs.${name}, which the reader does not run`);
		}
		if (recv instanceof Obj && recv.props.has('dirname') && recv.props.has('join')) return;
		if (recv instanceof Obj && !recv.opaque && recv.props.has(name)) {
			const member = recv.props.get(name);
			if (member instanceof Closure) return this.run(member, values, false);
			if (member instanceof Native && PURE_NATIVE.test(member.name)) return;
			refuse(`calls ${name}, which the reader does not run`);
		}
		// a method the value does not have throws before anything is written; a primitive has no state to change
		if (typeof recv === 'string' || typeof recv === 'number' || typeof recv === 'boolean')
			return;
		if (
			recv instanceof Obj &&
			!recv.opaque &&
			!recv.accessors.has(name) &&
			!OBJECT_PROTOTYPE.has(name)
		) {
			return;
		}
		if (recv instanceof Ref || recv instanceof PluginCall) {
			refuse(`calls ${name}, which the reader does not run`);
		}
		if (recv instanceof Unknown && recv.builtin) return;
		if (
			BUILTIN_METHODS.has(name) &&
			(typeof recv === 'string' || Array.isArray(recv) || recv instanceof RegexV)
		) {
			return;
		}
		refuse(`calls ${name}, which the reader does not run`);
	}

	private invoke(fn: Value, callee: Node, values: Value[]): void {
		if (fn instanceof Closure) return this.run(fn, values, false);
		if (fn instanceof Native && PURE_NATIVE.test(fn.name)) return;
		const name = callee.type === 'Identifier' ? callee.name : 'a value';
		refuse(`calls ${name}, which the reader does not run`);
	}
}
