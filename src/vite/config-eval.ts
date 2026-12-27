import {
	MISSING,
	nativeMember,
	nativeModule,
	normalizePosix,
	platformGlobals
} from './config-natives';
import {
	blankedArrays,
	Closure,
	lineOf,
	type Mod,
	Native,
	type Node,
	Obj,
	PluginCall,
	Ref,
	RegexV,
	Scope,
	type Site,
	Unknown,
	type Value
} from './config-value';
import type { ConfigResidual } from './types';

type Completion = { kind: 'return'; value: Value } | { kind: 'throw' } | undefined;

const MAX_DEPTH = 200;

/** Constructors whose instances are built-in objects, so their methods are built-in methods. */
const BUILTIN_CTORS = new Set(['Set', 'Map', 'Error', 'TypeError', 'RegExp']);

/** Nodes that can run code the reader does not run, so a region holding one may change any binding. */
const CODE_NODES = new Set([
	'CallExpression',
	'NewExpression',
	'TaggedTemplateExpression',
	'ClassDeclaration',
	'ClassExpression',
	'ImportExpression',
	'AwaitExpression',
	'YieldExpression'
]);

/** Adds the names and member expressions that a write target can assign to, through any pattern. */
function writeTargets(target: Node | null, names: Set<string>, members: Node[]): void {
	if (!target) return;
	switch (target.type) {
		case 'Identifier':
			names.add(target.name);
			return;
		case 'MemberExpression':
			members.push(target);
			return;
		case 'ObjectPattern':
			for (const prop of target.properties as Node[]) {
				writeTargets(
					prop.type === 'RestElement' ? prop.argument : prop.value,
					names,
					members
				);
			}
			return;
		case 'ArrayPattern':
			for (const el of target.elements as (Node | null)[]) writeTargets(el, names, members);
			return;
		case 'AssignmentPattern':
			writeTargets(target.left, names, members);
			return;
		case 'RestElement':
			writeTargets(target.argument, names, members);
			return;
		default:
			walk(target, (n) => {
				if (n.type === 'Identifier') names.add(n.name);
			});
	}
}

/** The first await in a function body; its writes may run after the call that started it returns. */
function firstAwait(fnNode: Node): Node | undefined {
	let found: Node | undefined;
	walk(fnNode.body, (n) => {
		if (!found && (n.type === 'AwaitExpression' || (n.type === 'ForOfStatement' && n.await))) {
			found = n;
		}
	});
	return found;
}

function isPrimitive(value: Value): boolean {
	return (
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean' ||
		value === null ||
		value === undefined
	);
}

/** Calls `visit` on every ESTree node under `node`, parents first. */
export function walk(node: unknown, visit: (node: Node) => void): void {
	if (Array.isArray(node)) {
		for (const child of node) walk(child, visit);
		return;
	}
	if (!node || typeof node !== 'object' || typeof (node as Node).type !== 'string') return;
	visit(node as Node);
	for (const key of Object.keys(node))
		if (key !== 'type') walk((node as Record<string, unknown>)[key], visit);
}

/**
 * Evaluates a config module without running it. Anything it cannot know is an Unknown that keeps
 * its reason and source line, so the caller can turn it into a residual.
 */
export class Interp {
	cur!: Mod;
	readonly processEnv: Obj;
	readonly global: Scope;
	/** Config-time writes the reader saw and did not run. */
	readonly effects: Site[] = [];
	/** Parsed JSON modules the config imports, by absolute path under the tree root. */
	readonly json = new Map<string, Value>();
	/** Project modules the config imports, read from the tree before evaluation, by absolute path. */
	readonly modules = new Map<string, { mod: Mod; program: Node }>();
	private readonly moduleValues = new Map<string, Obj>();
	private callNode: Node | undefined;
	private depth = 0;
	/** Set once an object literal has a getter or setter; any read or write of one may run code. */
	private hasAccessor = false;

	constructor(
		env: Record<string, string>,
		readonly mode: string,
		/** Tree paths of every file in the Vite project's tree, for `fs.globSync`. */
		readonly treeFiles: readonly string[]
	) {
		const seed = { file: '', abs: '', text: '', lineStarts: [0] } satisfies Mod;
		this.global = new Scope(null, seed);
		this.processEnv = new Obj();
		for (const [key, value] of Object.entries(env)) this.processEnv.props.set(key, value);
		const processObj = new Obj();
		processObj.props.set('env', this.processEnv);
		processObj.opaque = true;
		this.global.vars.set('process', { value: processObj, mutable: false });
		this.global.vars.set('undefined', { value: undefined, mutable: false });
		this.global.vars.set('NaN', { value: Number.NaN, mutable: false });
		this.global.vars.set('Infinity', { value: Number.POSITIVE_INFINITY, mutable: false });
		const console = new Obj();
		for (const name of ['log', 'warn', 'error', 'info', 'debug']) {
			console.props.set(name, new Native(`console.${name}`, () => undefined));
		}
		this.global.vars.set('console', { value: console, mutable: false });
		const json = new Obj();
		json.props.set(
			'stringify',
			new Native('JSON.stringify', (_self, args) => {
				const value = args[0];
				if (value === undefined) return undefined;
				if (isPrimitive(value)) return JSON.stringify(value);
				return this.unkHere('expression', 'JSON.stringify of an object');
			})
		);
		json.props.set('parse', new Native('JSON.parse', () => this.builtinHere('JSON.parse')));
		this.global.vars.set('JSON', { value: json, mutable: false });
		for (const [name, value] of platformGlobals(this)) {
			this.global.vars.set(name, { value, mutable: false });
		}
	}

	unk(kind: ConfigResidual['kind'], what: string, node?: Node): Unknown {
		return new Unknown(kind, what, this.siteOf(node));
	}

	siteOf(node?: Node): Site {
		if (!node) return { file: this.cur.file, line: 1 };
		return { file: this.cur.file, line: lineOf(this.cur, node.start) };
	}

	/** Unknown at the call being evaluated; natives use this because they get no node. */
	unkHere(kind: ConfigResidual['kind'], what: string): Unknown {
		return new Unknown(kind, what, this.siteHere());
	}

	/** A value the platform returns (a file read, a Set): unknown here, but its methods are built-in. */
	builtinHere(what: string): Unknown {
		return new Unknown('expression', what, this.siteHere(), true);
	}

	siteHere(): Site {
		return this.siteOf(this.callNode);
	}

	truthyOf(value: Value): boolean | Unknown {
		return this.truthy(value);
	}

	/** A value that comes from a module the reader does not run. */
	fromModule(): Unknown {
		return new Unknown(
			'import',
			'value from a module the reader does not run',
			this.siteHere()
		);
	}

	/** Runs a module's top-level statements in a fresh scope and returns that scope. */
	runModule(mod: Mod, program: Node, bindings: Record<string, Value>): Scope {
		const previous = this.cur;
		this.cur = mod;
		const scope = new Scope(this.global, mod);
		for (const [name, value] of Object.entries(bindings)) {
			scope.vars.set(name, { value, mutable: false });
		}
		try {
			this.bindImports(program, scope);
			this.execStatements(program.body, scope);
		} finally {
			this.cur = previous;
		}
		return scope;
	}

	/** Evaluates an expression in a scope of the module currently being read. */
	evalIn(node: Node, scope: Scope): Value {
		const previous = this.cur;
		this.cur = scope.mod;
		try {
			return this.eval(node, scope);
		} finally {
			this.cur = previous;
		}
	}

	/** Runs a project module once and returns its exports; an import cycle sees an unknown namespace. */
	projectModule(abs: string): Obj | undefined {
		const cached = this.moduleValues.get(abs);
		if (cached) return cached;
		const loaded = this.modules.get(abs);
		if (!loaded) return undefined;
		const ns = new Obj();
		ns.opaque = true;
		this.moduleValues.set(abs, ns);
		const env = new Map(this.processEnv.props);
		const envOpaque = this.processEnv.opaque;
		const scope = this.runModule(loaded.mod, loaded.program, {});
		// A script guard on process.argv blanks env here; the config is read against the env it was given.
		this.processEnv.props.clear();
		for (const [key, value] of env) this.processEnv.props.set(key, value);
		this.processEnv.opaque = envOpaque;
		const exported = (name: string, local: string) => {
			ns.props.set(name, scope.vars.get(local)?.value);
		};
		for (const stmt of loaded.program.body as Node[]) {
			if (stmt.type === 'ExportDefaultDeclaration') {
				exported('default', 'default');
			} else if (stmt.type === 'ExportNamedDeclaration') {
				const decl = stmt.declaration as Node | null;
				if (decl?.type === 'FunctionDeclaration') exported(decl.id.name, decl.id.name);
				for (const declarator of (decl?.declarations ?? []) as Node[]) {
					if (declarator.id.type === 'Identifier')
						exported(declarator.id.name, declarator.id.name);
					else ns.opaque = true;
				}
				for (const spec of (stmt.specifiers ?? []) as Node[]) {
					exported(String(spec.exported.name ?? spec.exported.value), spec.local.name);
				}
			}
		}
		ns.opaque = false;
		return ns;
	}

	private bindImports(program: Node, scope: Scope): void {
		for (const stmt of program.body as Node[]) {
			if (stmt.type !== 'ImportDeclaration') continue;
			const source = stmt.source.value as string;
			const native = nativeModule(source, this);
			const abs = source.startsWith('.')
				? normalizePosix(`${scope.mod.abs}/../${source}`)
				: undefined;
			const json = abs !== undefined ? this.json.get(abs) : undefined;
			const project =
				abs !== undefined && json === undefined ? this.projectModule(abs) : undefined;
			for (const spec of stmt.specifiers as Node[]) {
				let value: Value;
				const local = spec.local.name as string;
				const imported =
					spec.type === 'ImportSpecifier'
						? String(spec.imported.name ?? spec.imported.value)
						: undefined;
				if (native) {
					value =
						imported === undefined ? native : this.getMember(native, imported, spec);
				} else if (json !== undefined) {
					value = imported === undefined ? json : this.getMember(json, imported, spec);
				} else if (project) {
					value =
						spec.type === 'ImportSpecifier'
							? this.getMember(project, imported as string, spec)
							: spec.type === 'ImportDefaultSpecifier'
								? this.getMember(project, 'default', spec)
								: project;
				} else {
					const name =
						spec.type === 'ImportSpecifier'
							? String(spec.imported.name ?? spec.imported.value)
							: spec.type === 'ImportDefaultSpecifier'
								? 'default'
								: '*';
					value = new Ref(source, name);
				}
				scope.vars.set(local, { value, mutable: false });
			}
		}
	}

	private execStatements(stmts: Node[], scope: Scope): Completion {
		for (const stmt of stmts) {
			const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
			if (decl?.type === 'FunctionDeclaration') {
				scope.vars.set(decl.id.name, { value: new Closure(decl, scope), mutable: false });
			}
		}
		for (const stmt of stmts) {
			const done = this.exec(stmt, scope);
			if (done) return done;
		}
		return undefined;
	}

	private exec(stmt: Node, scope: Scope): Completion {
		switch (stmt.type) {
			case 'ImportDeclaration':
			case 'FunctionDeclaration':
			case 'EmptyStatement':
			case 'BreakStatement':
			case 'ContinueStatement':
				return undefined;
			case 'ExportNamedDeclaration':
				return stmt.declaration ? this.exec(stmt.declaration, scope) : undefined;
			case 'ExportDefaultDeclaration':
				this.declareExportDefault(stmt, scope);
				return undefined;
			case 'ExpressionStatement':
				this.eval(stmt.expression, scope);
				return undefined;
			case 'VariableDeclaration':
				for (const decl of stmt.declarations as Node[]) {
					const value = decl.init ? this.eval(decl.init, scope) : undefined;
					if (stmt.kind === 'var') this.shadowOuter(decl.id, scope);
					this.bindPattern(decl.id, value, scope, stmt.kind !== 'const');
				}
				return undefined;
			case 'ReturnStatement':
				return {
					kind: 'return',
					value: stmt.argument ? this.eval(stmt.argument, scope) : undefined
				};
			case 'ThrowStatement':
				return { kind: 'throw' };
			case 'BlockStatement':
				return this.execStatements(stmt.body, new Scope(scope, scope.mod));
			case 'IfStatement': {
				const test = this.truthy(this.eval(stmt.test, scope));
				if (test instanceof Unknown) {
					this.havoc(stmt, scope, test);
					return this.containsReturn(stmt) ? { kind: 'return', value: test } : undefined;
				}
				if (test) return this.exec(stmt.consequent, scope);
				return stmt.alternate ? this.exec(stmt.alternate, scope) : undefined;
			}
			default:
				// loops, try, switch and anything else: the state they touch becomes unknown.
				this.havoc(stmt, scope);
				return this.containsReturn(stmt)
					? { kind: 'return', value: this.unk('expression', stmt.type, stmt) }
					: undefined;
		}
	}

	private declareExportDefault(stmt: Node, scope: Scope): void {
		const decl = stmt.declaration as Node;
		if (decl.type === 'FunctionDeclaration') {
			scope.vars.set('default', { value: new Closure(decl, scope), mutable: false });
		} else {
			scope.vars.set('default', { value: this.eval(decl, scope), mutable: false });
		}
	}

	private containsReturn(node: Node): boolean {
		let found = false;
		walk(node, (n) => {
			if (n.type === 'ReturnStatement') found = true;
		});
		return found;
	}

	/**
	 * Makes unknown everything the region can write: its names (through any pattern), the objects
	 * its member writes name, and every mutable binding when the region can run code.
	 */
	private havoc(node: Node, scope: Scope, cause?: Unknown): void {
		const names = new Set<string>();
		const members: Node[] = [];
		let code = this.hasAccessor;
		walk(node, (n) => {
			if (CODE_NODES.has(n.type)) code = true;
			if (n.type === 'AssignmentExpression') writeTargets(n.left, names, members);
			else if (n.type === 'UpdateExpression') writeTargets(n.argument, names, members);
			else if (n.type === 'UnaryExpression' && n.operator === 'delete') {
				writeTargets(n.argument, names, members);
			} else if (
				(n.type === 'ForInStatement' || n.type === 'ForOfStatement') &&
				n.left.type !== 'VariableDeclaration'
			) {
				writeTargets(n.left, names, members);
			}
		});
		for (const name of names) {
			const binding = scope.find(name);
			if (binding) binding.value = cause ?? this.unk('expression', name, node);
		}
		for (const member of members) {
			const held = this.peek(member.object, scope);
			if (held === MISSING) this.taintScope(scope, true);
			else this.taintValue(held, true);
		}
		if (code) {
			for (let s: Scope | null = scope; s && s !== this.global; s = s.parent) {
				for (const binding of s.vars.values()) {
					if (binding.mutable)
						binding.value = cause ?? this.unk('expression', 'call', node);
				}
			}
			this.blankObj(this.processEnv, node, cause);
		}
	}

	/** The value a plain name or `this` holds, without running code; MISSING for any other expression. */
	private peek(node: Node, scope: Scope): Value | typeof MISSING {
		if (node.type === 'Identifier') {
			const binding = scope.find(node.name);
			return binding ? binding.value : this.unk('expression', node.name, node);
		}
		if (node.type === 'ThisExpression') return scope.find('this')?.value;
		return MISSING;
	}

	private blankObj(obj: Obj, node?: Node, cause?: Unknown): void {
		for (const key of obj.props.keys())
			obj.props.set(key, cause ?? this.unk('expression', key, node));
		obj.opaque = true;
	}

	/**
	 * Makes what a value holds unknown. A list or object is blanked when `blank` is set; a closure
	 * can write every mutable binding of the scope it was written in.
	 */
	taintValue(value: Value, blank: boolean, seen = new Set<object>()): void {
		if (typeof value !== 'object' || value === null || seen.has(value)) return;
		if (value instanceof Closure) {
			seen.add(value);
			this.taintScope(value.scope, blank, seen);
			return;
		}
		if (
			value instanceof Unknown ||
			value instanceof Native ||
			value instanceof Ref ||
			value instanceof PluginCall ||
			value instanceof RegexV
		) {
			return;
		}
		seen.add(value);
		if (Array.isArray(value)) {
			for (const item of value) this.taintValue(item, blank, seen);
			if (blank) {
				value.splice(0, value.length, this.unkHere('expression', 'array'));
				blankedArrays.add(value);
			}
			return;
		}
		if (value instanceof Obj) {
			for (const item of value.props.values()) this.taintValue(item, blank, seen);
			if (blank && !value.host) this.blankObj(value);
		}
	}

	/** Makes every mutable binding from `scope` up to the globals unknown, and what each one holds. */
	taintScope(scope: Scope, blank: boolean, seen = new Set<object>()): void {
		for (let s: Scope | null = scope; s && s !== this.global; s = s.parent) {
			for (const binding of s.vars.values()) {
				const held = binding.value;
				if (binding.mutable) binding.value = this.unkHere('expression', 'binding');
				this.taintValue(held, blank, seen);
			}
		}
	}

	/** A call the reader does not run: what it is handed or can reach may change, so the result is unknown. */
	private unknownCall(fn: Value, self: Value, args: Value[], node?: Node): Unknown {
		if (fn instanceof Closure) this.taintScope(fn.scope, true);
		this.taintValue(self, true);
		for (const arg of args) this.taintValue(arg, true);
		return fn instanceof Unknown ? fn : this.unk('expression', 'call', node);
	}

	/** A `var` in a block writes the binding of its function; the block's own copy must not leave that stale. */
	private shadowOuter(pattern: Node, scope: Scope): void {
		const names = new Set<string>();
		writeTargets(pattern, names, []);
		for (const name of names) {
			const outer = scope.parent?.find(name);
			if (outer) outer.value = this.unkHere('expression', name);
		}
	}

	bindPattern(pattern: Node, value: Value, scope: Scope, mutable: boolean): void {
		switch (pattern.type) {
			case 'Identifier':
				scope.vars.set(pattern.name, { value, mutable });
				return;
			case 'AssignmentPattern': {
				if (value instanceof Unknown) {
					// the default runs only when the value is undefined, which is not known here
					this.havoc(pattern.right, scope);
					this.bindPattern(pattern.left, value, scope, mutable);
					return;
				}
				const given = value === undefined ? this.eval(pattern.right, scope) : value;
				this.bindPattern(pattern.left, given, scope, mutable);
				return;
			}
			case 'ObjectPattern': {
				const used = new Set<string>();
				for (const prop of pattern.properties as Node[]) {
					if (prop.type !== 'Property') {
						this.bindRest(prop, value, used, scope, mutable);
						continue;
					}
					const key = this.keyOf(prop, scope);
					if (key !== undefined) used.add(key);
					const got =
						key === undefined
							? this.unk('expression', 'destructuring key', prop)
							: this.getMember(value, key, prop);
					this.bindPattern(prop.value, got, scope, mutable);
				}
				return;
			}
			case 'ArrayPattern':
				pattern.elements.forEach((el: Node | null, index: number) => {
					if (!el) return;
					const got =
						Array.isArray(value) && !blankedArrays.has(value)
							? value[index]
							: this.unk('expression', 'array pattern', el);
					this.bindPattern(el, got, scope, mutable);
				});
				return;
			default:
				this.bindUnknown(pattern, scope, mutable);
		}
	}

	/** An object pattern's rest: a copy of the keys the pattern did not name, when the reader knows them all. */
	private bindRest(
		rest: Node,
		value: Value,
		used: Set<string>,
		scope: Scope,
		mutable: boolean
	): void {
		if (!(value instanceof Obj) || value.opaque || value.accessors.size > 0) {
			this.bindUnknown(rest, scope, mutable);
			return;
		}
		const copy = new Obj();
		for (const [key, item] of value.props) if (!used.has(key)) copy.props.set(key, item);
		this.bindPattern(rest.argument, copy, scope, mutable);
	}

	private bindUnknown(pattern: Node, scope: Scope, mutable: boolean): void {
		walk(pattern, (n) => {
			if (n.type === 'Identifier')
				scope.vars.set(n.name, { value: this.unk('expression', n.name, n), mutable });
		});
	}

	private keyOf(prop: Node, scope: Scope): string | undefined {
		if (!prop.computed) return String(prop.key.name ?? prop.key.value);
		const key = this.eval(prop.key, scope);
		return typeof key === 'string' || typeof key === 'number' ? String(key) : undefined;
	}

	/** Known truthiness, or the Unknown it depends on. */
	truthy(value: Value): boolean | Unknown {
		if (value instanceof Unknown) return value;
		if (value instanceof Ref || value instanceof PluginCall) return this.fromModule();
		if (
			value === null ||
			value === undefined ||
			value === false ||
			value === '' ||
			value === 0 ||
			(typeof value === 'number' && Number.isNaN(value))
		) {
			return false;
		}
		return true;
	}

	eval(node: Node, scope: Scope): Value {
		if (++this.depth > MAX_DEPTH) {
			this.depth--;
			return this.unk('expression', 'depth', node);
		}
		try {
			return this.evalNode(node, scope);
		} finally {
			this.depth--;
		}
	}

	private evalNode(node: Node, scope: Scope): Value {
		switch (node.type) {
			case 'Literal':
				if (node.regex) return new RegexV(node.regex.pattern, node.regex.flags);
				if (typeof node.value === 'bigint') return this.unk('expression', 'bigint', node);
				return node.value as Value;
			case 'TemplateLiteral': {
				let out = '';
				for (let i = 0; i < node.quasis.length; i++) {
					out += node.quasis[i].value.cooked;
					if (i < node.expressions.length) {
						const part = this.eval(node.expressions[i], scope);
						if (part instanceof Unknown) {
							this.havoc(node, scope);
							return part;
						}
						if (!isPrimitive(part)) {
							this.havoc(node, scope);
							return this.unk('expression', 'template', node);
						}
						out += String(part);
					}
				}
				return out;
			}
			case 'Identifier': {
				const binding = scope.find(node.name);
				return binding ? binding.value : this.unk('expression', node.name, node);
			}
			case 'ThisExpression': {
				const binding = scope.find('this');
				return binding ? binding.value : this.unk('expression', 'this', node);
			}
			case 'MetaProperty': {
				const meta = new Obj();
				meta.props.set('url', `file://${scope.mod.abs}`);
				meta.props.set('filename', scope.mod.abs);
				meta.props.set('dirname', normalizePosix(`${scope.mod.abs}/..`));
				meta.opaque = true;
				return meta;
			}
			case 'ObjectExpression':
				return this.evalObject(node, scope);
			case 'ArrayExpression':
				return this.evalArray(node, scope);
			case 'FunctionExpression':
			case 'ArrowFunctionExpression':
				return new Closure(node, scope);
			case 'UnaryExpression':
				return this.evalUnary(node, scope);
			case 'BinaryExpression':
				return this.evalBinary(node, scope);
			case 'LogicalExpression': {
				const left = this.eval(node.left, scope);
				if (left instanceof Unknown) {
					this.havoc(node.right, scope);
					return left;
				}
				if (node.operator === '??') {
					return left === null || left === undefined
						? this.eval(node.right, scope)
						: left;
				}
				const truth = this.truthy(left);
				if (truth instanceof Unknown) {
					this.havoc(node.right, scope);
					return truth;
				}
				if (node.operator === '&&') return truth ? this.eval(node.right, scope) : left;
				return truth ? left : this.eval(node.right, scope);
			}
			case 'ConditionalExpression': {
				const test = this.truthy(this.eval(node.test, scope));
				if (test instanceof Unknown) {
					this.havoc(node.consequent, scope);
					this.havoc(node.alternate, scope);
					return test;
				}
				return this.eval(test ? node.consequent : node.alternate, scope);
			}
			case 'MemberExpression':
				return this.evalMember(node, scope);
			case 'ChainExpression':
				return this.eval(node.expression, scope);
			case 'CallExpression':
				return this.evalCall(node, scope);
			case 'AssignmentExpression':
				return this.evalAssign(node, scope);
			case 'UpdateExpression':
				this.havoc(node, scope);
				return this.unk('expression', 'update', node);
			case 'SequenceExpression': {
				let last: Value = undefined;
				for (const expr of node.expressions) last = this.eval(expr, scope);
				return last;
			}
			case 'NewExpression':
				return this.evalNewUrl(node, scope);
			case 'AwaitExpression':
				return this.eval(node.argument, scope);
			case 'TSAsExpression':
			case 'TSSatisfiesExpression':
			case 'TSNonNullExpression':
			case 'TSTypeAssertion':
			case 'ParenthesizedExpression':
				return this.eval(node.expression, scope);
			default:
				this.havoc(node, scope);
				return this.unk('expression', node.type, node);
		}
	}

	/** `new URL(relative, fileUrl)` as the file URL string it names; any other use is unknown. */
	private evalNewUrl(node: Node, scope: Scope): Value {
		const isGlobalUrl =
			node.callee.type === 'Identifier' && node.callee.name === 'URL' && !scope.find('URL');
		if (!isGlobalUrl || node.arguments.length !== 2) {
			const ctor = node.callee.type === 'Identifier' ? node.callee.name : '';
			const builtin = BUILTIN_CTORS.has(ctor) && !scope.find(ctor);
			const callee = this.eval(node.callee, scope);
			const args = (node.arguments as Node[]).map((arg) =>
				this.eval(arg.type === 'SpreadElement' ? arg.argument : arg, scope)
			);
			const result = this.unknownCall(callee, undefined, args, node);
			return builtin ? new Unknown('expression', 'new', this.siteOf(node), true) : result;
		}
		const rel = this.eval(node.arguments[0], scope);
		const base = this.eval(node.arguments[1], scope);
		if (typeof rel !== 'string' || typeof base !== 'string' || !base.startsWith('file://')) {
			return this.unk('expression', 'new URL', node);
		}
		if (rel.startsWith('/')) return `file://${normalizePosix(rel)}`;
		return `file://${normalizePosix(`${base.slice('file://'.length)}/../${rel}`)}`;
	}

	private evalObject(node: Node, scope: Scope): Value {
		const obj = new Obj();
		for (const prop of node.properties as Node[]) {
			if (prop.type === 'SpreadElement') {
				const source = this.eval(prop.argument, scope);
				if (source instanceof Obj) {
					for (const [key, value] of source.props) obj.props.set(key, value);
					for (const accessor of source.accessors.values())
						this.taintScope(accessor, true);
					obj.opaque ||= source.opaque;
				} else {
					obj.opaque = true;
				}
				continue;
			}
			const key = this.keyOf(prop, scope);
			if (key === undefined) {
				obj.opaque = true;
				this.havoc(prop, scope);
				continue;
			}
			if (prop.kind === 'get' || prop.kind === 'set') {
				this.hasAccessor = true;
				obj.props.set(key, this.unk('expression', key, prop));
				obj.accessors.set(key, scope);
			} else {
				obj.props.set(key, this.eval(prop.value, scope));
				obj.accessors.delete(key);
			}
			obj.sites.set(key, this.siteOf(prop));
		}
		return obj;
	}

	private evalArray(node: Node, scope: Scope): Value {
		const out: Value[] = [];
		for (const el of node.elements as (Node | null)[]) {
			if (!el) {
				out.push(undefined);
				continue;
			}
			if (el.type === 'SpreadElement') {
				const spread = this.eval(el.argument, scope);
				if (!Array.isArray(spread) || blankedArrays.has(spread)) {
					this.taintValue(spread, true);
					this.havoc(node, scope);
					return this.unk('expression', 'array spread', el);
				}
				out.push(...spread);
				continue;
			}
			out.push(this.eval(el, scope));
		}
		return out;
	}

	/** `delete` removes a key of a known object; anything else it may touch is taken as unknown. */
	private evalDelete(node: Node, scope: Scope): Value {
		const target = node.argument as Node;
		if (target.type !== 'MemberExpression') return this.unk('expression', 'delete', node);
		const obj = this.eval(target.object, scope);
		const key = target.computed ? this.eval(target.property, scope) : target.property.name;
		if (obj instanceof Obj && (typeof key === 'string' || typeof key === 'number')) {
			obj.props.delete(String(key));
			obj.accessors.delete(String(key));
			return true;
		}
		this.taintValue(obj, true);
		return this.unk('expression', 'delete', node);
	}

	private evalUnary(node: Node, scope: Scope): Value {
		if (node.operator === 'delete') return this.evalDelete(node, scope);
		const arg = this.eval(node.argument, scope);
		if (node.operator === 'void') return undefined;
		if (arg instanceof Unknown) return arg;
		if (node.operator === '!') {
			const truth = this.truthy(arg);
			return truth instanceof Unknown ? truth : !truth;
		}
		if (node.operator === 'typeof') {
			if (typeof arg === 'string' || typeof arg === 'number' || typeof arg === 'boolean')
				return typeof arg;
			if (arg === undefined) return 'undefined';
			return this.unk('expression', 'typeof', node);
		}
		if (typeof arg !== 'number') return this.unk('expression', node.operator, node);
		if (node.operator === '-') return -arg;
		if (node.operator === '+') return arg;
		return this.unk('expression', node.operator, node);
	}

	private evalBinary(node: Node, scope: Scope): Value {
		const left = this.eval(node.left, scope);
		const right = this.eval(node.right, scope);
		if (left instanceof Unknown) return left;
		if (right instanceof Unknown) return right;
		if (
			left instanceof Ref ||
			left instanceof PluginCall ||
			right instanceof Ref ||
			right instanceof PluginCall
		) {
			return this.fromModule();
		}
		if (!isPrimitive(left) || !isPrimitive(right)) {
			if (node.operator === '===') return left === right;
			if (node.operator === '!==') return left !== right;
			return this.unk('expression', node.operator, node);
		}
		const l = left as string | number | boolean | null | undefined;
		const r = right as string | number | boolean | null | undefined;
		switch (node.operator) {
			case '+':
				return (l as any) + (r as any);
			case '-':
				return (l as number) - (r as number);
			case '===':
				return l === r;
			case '!==':
				return l !== r;
			case '==':
				return l == r;
			case '!=':
				return l != r;
			case '<':
				return (l as any) < (r as any);
			case '>':
				return (l as any) > (r as any);
			case '<=':
				return (l as any) <= (r as any);
			case '>=':
				return (l as any) >= (r as any);
			default:
				return this.unk('expression', node.operator, node);
		}
	}

	private evalMember(node: Node, scope: Scope): Value {
		const obj = this.eval(node.object, scope);
		if (obj instanceof Unknown) {
			if (node.computed) this.havoc(node.property, scope);
			return obj;
		}
		if (node.optional && (obj === null || obj === undefined)) return undefined;
		const key = node.computed ? this.eval(node.property, scope) : node.property.name;
		if (key instanceof Unknown) return key;
		if (typeof key !== 'string' && typeof key !== 'number')
			return this.unk('expression', 'member key', node);
		return this.getMember(obj, String(key), node);
	}

	/** Reads a property; unknown where the object might hold it. */
	getMember(obj: Value, key: string, node?: Node): Value {
		if (obj instanceof Unknown) return obj;
		if (obj instanceof Obj) {
			const accessor = obj.accessors.get(key);
			if (accessor) {
				this.taintScope(accessor, true);
				return this.unk('expression', key, node);
			}
			if (obj.props.has(key)) return obj.props.get(key);
			return obj.opaque ? this.unk('expression', key, node) : undefined;
		}
		if (obj instanceof Ref) return new Ref(obj.source, key);
		const member = nativeMember(obj, key, this);
		if (member !== MISSING) return member;
		if (obj === null || obj === undefined)
			return this.unk('expression', `read of ${key}`, node);
		return this.unk('expression', key, node);
	}

	private evalCall(node: Node, scope: Scope): Value {
		let self: Value = undefined;
		let fn: Value;
		if (node.callee.type === 'MemberExpression') {
			self = this.eval(node.callee.object, scope);
			if (node.callee.optional && (self === null || self === undefined)) return undefined;
			const key = node.callee.computed
				? this.eval(node.callee.property, scope)
				: node.callee.property.name;
			if (typeof key !== 'string' && typeof key !== 'number') {
				this.havoc(node, scope);
				return this.unk('expression', 'call key', node);
			}
			fn = this.getMember(self, String(key), node.callee);
		} else {
			fn = this.eval(node.callee, scope);
		}
		if (node.optional && (fn === null || fn === undefined)) return undefined;
		const args: Value[] = [];
		for (const arg of node.arguments as Node[]) {
			if (arg.type === 'SpreadElement') {
				const spread = this.eval(arg.argument, scope);
				if (!Array.isArray(spread) || blankedArrays.has(spread)) {
					this.taintValue(spread, true);
					this.havoc(node, scope);
					return this.unknownCall(fn, self, args, node);
				}
				args.push(...spread);
			} else {
				args.push(this.eval(arg, scope));
			}
		}
		return this.callValue(fn, self, args, node);
	}

	callValue(fn: Value, self: Value, args: Value[], node?: Node): Value {
		if (fn instanceof Unknown) return this.unknownCall(fn, self, args, node);
		if (fn instanceof Ref) {
			// the factory can call a function it was handed; its options stay readable for the plugin reader
			for (const arg of args) this.taintValue(arg, false);
			return new PluginCall(fn.source, fn.name, args, this.siteOf(node));
		}
		if (fn instanceof Native) {
			const outer = this.callNode;
			this.callNode = node ?? outer;
			try {
				const result = fn.fn(self, args);
				// a native that gave up may still have called a callback it was handed
				if (result instanceof Unknown) this.unknownCall(undefined, self, args, node);
				return result;
			} finally {
				this.callNode = outer;
			}
		}
		if (!(fn instanceof Closure))
			return this.unk('expression', 'call of a value that is not a function', node);
		return this.callClosure(fn, args, node, self);
	}

	/**
	 * Runs a closure with `args` bound and `this` set to `self`. A throw or an unknown branch return
	 * makes the result unknown. A generator, or an async function that awaits, runs its body later
	 * than this call, so its writes cannot be placed here: its result is unknown and its writes are taken.
	 */
	callClosure(fn: Closure, args: Value[], node?: Node, self: Value = undefined): Value {
		const fnNode = fn.node;
		const suspends = fnNode.generator ? fnNode : fnNode.async ? firstAwait(fnNode) : undefined;
		if (suspends) {
			this.taintScope(fn.scope, true);
			this.taintValue(self, true);
			for (const arg of args) this.taintValue(arg, true);
			const what = fnNode.generator
				? 'generator body runs when iterated'
				: 'async body awaits';
			return this.unk('expression', what, suspends);
		}
		const scope = new Scope(fn.scope, fn.scope.mod);
		if (fnNode.type !== 'ArrowFunctionExpression') {
			scope.vars.set('this', { value: self, mutable: false });
		}
		const previous = this.cur;
		this.cur = fn.scope.mod;
		try {
			fnNode.params.forEach((param: Node, index: number) => {
				if (param.type === 'RestElement') {
					this.bindPattern(param.argument, args.slice(index), scope, true);
					return;
				}
				this.bindPattern(param, args[index], scope, true);
			});
			if (fnNode.expression) return this.eval(fnNode.body, scope);
			const done = this.execStatements(fnNode.body.body, scope);
			if (!done) return undefined;
			if (done.kind === 'throw') return this.unk('expression', 'throw', node);
			return done.value;
		} finally {
			this.cur = previous;
		}
	}

	private evalAssign(node: Node, scope: Scope): Value {
		if (node.operator !== '=') {
			this.havoc(node, scope);
			return this.unk('expression', node.operator, node);
		}
		const value = this.eval(node.right, scope);
		const target = node.left as Node;
		if (target.type === 'Identifier') {
			const binding = scope.find(target.name);
			if (binding) binding.value = value;
			else this.global.vars.set(target.name, { value, mutable: true });
			return value;
		}
		if (target.type === 'MemberExpression') {
			const obj = this.eval(target.object, scope);
			const key = target.computed ? this.eval(target.property, scope) : target.property.name;
			if (obj instanceof Obj && (typeof key === 'string' || typeof key === 'number')) {
				const name = String(key);
				const accessor = obj.accessors.get(name);
				if (accessor) {
					// a setter runs code in the scope it was written in
					this.taintScope(accessor, true);
					this.taintValue(value, true);
					obj.props.set(name, this.unk('expression', name, node));
				} else {
					obj.props.set(name, value);
				}
				return value;
			}
			this.taintValue(value, true);
			this.havoc(node, scope);
			return value;
		}
		this.taintValue(value, true);
		this.havoc(node, scope);
		return value;
	}
}
