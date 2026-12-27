import type { Interp } from './config-eval';
import { normalizePosix } from './config-natives';
import {
	Closure,
	type Node,
	Obj,
	PluginCall,
	type Site,
	TREE_ROOT,
	Unknown,
	type Value,
	lineOf
} from './config-value';
import { scanHook } from './config-writes';
import type { AssetNames, ConfigResidual, KnownPlugin } from './types';

/** What the plugin list contributed to the BuildConfig. */
export interface PluginReading {
	plugins: KnownPlugin[];
	skipped: { name: string; files: string[] }[];
	residual: ConfigResidual[];
}

/** Hooks that run before the bundle is built and so can only change the files they write. */
const PRE_BUNDLE_HOOKS = /^(buildStart|config|configResolved|configEnvironment)$/;
/** The hooks the isolate runs for a residual plugin: the ones it can call with the arguments it has. */
const ISOLATE_HOOKS = /^(buildStart|config|configResolved)$/;

const DEV_HOOKS = new Set([
	'configureServer',
	'configurePreviewServer',
	'handleHotUpdate',
	'hotUpdate'
]);
const META_KEYS = new Set(['name', 'apply', 'enforce']);
const LARAVEL_KEYS = new Set([
	'input',
	'ssr',
	'publicDirectory',
	'buildDirectory',
	'assets',
	'refresh',
	'detectTls',
	'valetTls',
	'hotFile'
]);

/** Adds one plugin-list entry: a known npm plugin, a project plugin object, or something unreadable. */
export function readPluginEntry(
	value: Value,
	interp: Interp,
	tree: ReadonlySet<string>,
	out: PluginReading
): void {
	if (value === undefined || value === null || value === false) return;
	if (Array.isArray(value)) {
		for (const item of value) readPluginEntry(item, interp, tree, out);
		return;
	}
	if (value instanceof Unknown) {
		out.residual.push(residual(value.kind, value.what, value.site, true));
		return;
	}
	if (value instanceof PluginCall) {
		knownOrResidual(value, out);
		return;
	}
	if (value instanceof Obj) {
		projectPlugin(value, interp, tree, out);
		return;
	}
	out.residual.push(
		residual('plugin', 'plugin entry that is not a plugin object', interp.siteHere(), true)
	);
}

function residual(
	kind: ConfigResidual['kind'],
	what: string,
	site: { file: string; line: number },
	needed: boolean,
	plugin?: string,
	runnable?: boolean,
	buildStartOnly?: boolean
): ConfigResidual {
	const out: ConfigResidual = { kind, what, file: site.file, line: site.line, needed };
	if (plugin !== undefined) out.plugin = plugin;
	if (runnable !== undefined) out.runnable = runnable;
	if (buildStartOnly !== undefined) out.buildStartOnly = buildStartOnly;
	return out;
}

function knownOrResidual(call: PluginCall, out: PluginReading): void {
	const key = `${call.source}#${call.name}`;
	const reason = knownPlugin(key, call.args, out);
	if (reason) out.residual.push(residual('plugin', `${key}: ${reason}`, call.site, true));
}

/** Pushes a recognized plugin and returns undefined, or returns why the plugin is not understood. */
function knownPlugin(key: string, args: Value[], out: PluginReading): string | undefined {
	const first = args[0];
	switch (key) {
		case 'laravel-vite-plugin#default': {
			const plugin = laravelOptions(first);
			if (typeof plugin === 'string') return plugin;
			out.plugins.push(plugin);
			return undefined;
		}
		case '@tailwindcss/vite#default':
		case '@tailwindcss/vite#tailwindcss':
			if (!emptyOptions(first)) return 'options';
			out.plugins.push({ name: 'tailwind' });
			return undefined;
		case '@roots/vite-plugin#wordpressPlugin':
			if (!emptyOptions(first)) return 'options';
			out.plugins.push({ name: 'wordpress' });
			return undefined;
		case '@roots/vite-plugin#wordpressThemeJson': {
			const options = plainOptions(first);
			if (!options) return 'options that are not plain values';
			out.plugins.push({ name: 'wordpress-theme-json', options });
			return undefined;
		}
		case '@vitejs/plugin-vue#default':
			if (!emptyOptions(first)) return 'options';
			out.plugins.push({ name: 'vue' });
			return undefined;
		case '@vitejs/plugin-react#default':
			if (!emptyOptions(first)) return 'options';
			out.plugins.push({ name: 'react' });
			return undefined;
		default:
			return 'not a plugin the reader knows';
	}
}

function emptyOptions(value: Value): boolean {
	if (value === undefined) return true;
	return value instanceof Obj && !value.opaque && value.props.size === 0;
}

function plainOptions(value: Value): Record<string, unknown> | undefined {
	if (!(value instanceof Obj) || value.opaque) return undefined;
	const out: Record<string, unknown> = {};
	for (const [key, item] of value.props) {
		if (
			item === null ||
			typeof item === 'string' ||
			typeof item === 'number' ||
			typeof item === 'boolean'
		) {
			out[key] = item;
		} else {
			return undefined;
		}
	}
	return out;
}

function stringList(value: Value): string[] | undefined {
	if (typeof value === 'string') return [value];
	if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value as string[];
	return undefined;
}

function laravelOptions(value: Value): KnownPlugin | string {
	const shorthand = stringList(value);
	if (shorthand && !(value instanceof Obj)) {
		return {
			name: 'laravel',
			input: shorthand,
			publicDirectory: 'public',
			buildDirectory: 'build',
			assets: []
		};
	}
	if (!(value instanceof Obj) || value.opaque) return 'options that are not a literal object';
	for (const key of value.props.keys()) {
		if (!LARAVEL_KEYS.has(key)) return `option ${key} is not modeled`;
	}
	const input = stringList(value.props.get('input'));
	if (!input) return 'input is not a literal list';
	const publicDirectory = value.props.has('publicDirectory')
		? value.props.get('publicDirectory')
		: 'public';
	const buildDirectory = value.props.has('buildDirectory')
		? value.props.get('buildDirectory')
		: 'build';
	const assets = value.props.has('assets') ? stringList(value.props.get('assets')) : [];
	const ssr = value.props.has('ssr') ? stringList(value.props.get('ssr')) : [];
	if (typeof publicDirectory !== 'string' || typeof buildDirectory !== 'string' || !assets) {
		return 'publicDirectory, buildDirectory or assets is not a literal';
	}
	// ssr entries are for the server build only; a client build reads input.
	if (!ssr) return 'ssr is not a literal list';
	const plugin: KnownPlugin = { name: 'laravel', input, publicDirectory, buildDirectory, assets };
	if (ssr.length > 0) plugin.ssr = ssr;
	return plugin;
}

/**
 * A plugin object the project wrote. Dev-server hooks are ignored; other hooks may change the build, so
 * the plugin is skipped only when every hook is a console line or a write of a file that is already in the tree.
 */
function projectPlugin(
	obj: Obj,
	interp: Interp,
	tree: ReadonlySet<string>,
	out: PluginReading
): void {
	const name =
		typeof obj.props.get('name') === 'string' ? (obj.props.get('name') as string) : '(unnamed)';
	if (obj.opaque) {
		out.residual.push(
			residual('plugin', `${name}: object with spreads`, interp.siteHere(), true)
		);
		return;
	}
	if (obj.props.get('apply') === 'serve') {
		out.residual.push(
			residual('plugin', `${name} (dev server only)`, interp.siteHere(), false)
		);
		return;
	}
	const runnable = [...obj.props].every(
		([key, value]) =>
			META_KEYS.has(key) ||
			DEV_HOOKS.has(key) ||
			value === undefined ||
			ISOLATE_HOOKS.test(key)
	);
	const buildStartOnly = [...obj.props].every(
		([key, value]) =>
			META_KEYS.has(key) || DEV_HOOKS.has(key) || value === undefined || key === 'buildStart'
	);
	const writes: string[] = [];
	let runsLater: string | undefined;
	for (const [key, value] of obj.props) {
		if (META_KEYS.has(key) || DEV_HOOKS.has(key) || value === undefined) continue;
		if (!(value instanceof Closure)) {
			out.residual.push(
				residual(
					'plugin',
					`${name}.${key} is not a function`,
					interp.siteHere(),
					true,
					name,
					runnable,
					buildStartOnly
				)
			);
			return;
		}
		const scan = scanHook(value, interp);
		if ('reason' in scan) {
			out.residual.push(
				residual(
					'plugin',
					`${name}.${key} ${scan.reason}`,
					siteOfFn(value),
					true,
					name,
					runnable,
					buildStartOnly
				)
			);
			return;
		}
		if (scan.writes.length > 0 && !PRE_BUNDLE_HOOKS.test(key)) runsLater ??= key;
		writes.push(...scan.writes);
	}
	if (writes.length === 0) return;
	if (runsLater !== undefined) {
		out.residual.push(
			residual(
				'plugin',
				`${name}.${runsLater} writes files while the bundle runs, which is not skipped`,
				siteOfFn(obj.props.get(runsLater) as Closure),
				true,
				name,
				runnable
			)
		);
		return;
	}
	const files: string[] = [];
	for (const abs of writes) {
		const rel = normalizePosix(abs).slice(TREE_ROOT.length + 1);
		files.push(rel);
	}
	const missing = files.filter((file) => !tree.has(file));
	if (missing.length === 0) {
		out.skipped.push({ name, files: [...new Set(files)] });
		return;
	}
	out.residual.push(
		residual(
			'plugin',
			`${name} writes ${missing[0]}, which is not in the tree`,
			interp.siteHere(),
			true,
			name,
			runnable,
			buildStartOnly
		)
	);
}

function siteOfFn(fn: Closure): Site {
	return { file: fn.scope.mod.file, line: lineOf(fn.scope.mod, fn.node.start) };
}

/**
 * The `assetFileNames` function shapes the sample uses: a run of `if (name matches an extension) return`
 * ending in a default `return`. Any other body is not recognized.
 */
export function readAssetNames(fn: Closure): AssetNames | undefined {
	const params = fn.node.params as Node[];
	if (params.length !== 1) return undefined;
	const [param] = params as [Node];
	let isName: (expr: Node) => boolean;
	if (param.type === 'Identifier') {
		const base = param.name as string;
		isName = (expr) =>
			expr.type === 'MemberExpression' &&
			!expr.computed &&
			expr.property.name === 'name' &&
			expr.object.type === 'Identifier' &&
			expr.object.name === base;
	} else if (
		param.type === 'ObjectPattern' &&
		param.properties.length === 1 &&
		param.properties[0].type === 'Property'
	) {
		const local = param.properties[0].value as Node;
		if (local.type !== 'Identifier' || param.properties[0].key.name !== 'name')
			return undefined;
		isName = (expr) => expr.type === 'Identifier' && expr.name === local.name;
	} else {
		return undefined;
	}
	const nameExpr = (expr: Node): boolean =>
		isName(expr) ||
		(expr.type === 'LogicalExpression' &&
			expr.operator === '??' &&
			isName(expr.left) &&
			expr.right.type === 'Literal' &&
			expr.right.value === '');

	const testExts = (test: Node): string[] | undefined => {
		if (test.type === 'ChainExpression') return testExts(test.expression);
		if (test.type === 'LogicalExpression' && test.operator === '&&' && isName(test.left))
			return testExts(test.right);
		if (test.type !== 'CallExpression' || test.callee.type !== 'MemberExpression')
			return undefined;
		const method = test.callee.property.name as string;
		const receiver = test.callee.object as Node;
		const arg = test.arguments[0] as Node | undefined;
		if (!arg) return undefined;
		if (method === 'test' && receiver.type === 'Literal' && receiver.regex && nameExpr(arg)) {
			return regexExtensions(receiver.regex.pattern, receiver.regex.flags);
		}
		if (method === 'match' && isName(receiver) && arg.type === 'Literal' && arg.regex) {
			return regexExtensions(arg.regex.pattern, arg.regex.flags);
		}
		if (
			method === 'endsWith' &&
			isName(receiver) &&
			arg.type === 'Literal' &&
			typeof arg.value === 'string' &&
			/^\.[a-z0-9]+$/.test(arg.value)
		) {
			return [arg.value.slice(1)];
		}
		return undefined;
	};
	const literal = (node: Node | undefined): string | undefined => {
		if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
		if (node?.type === 'TemplateLiteral' && node.expressions.length === 0)
			return node.quasis[0].value.cooked as string;
		return undefined;
	};
	const returned = (stmt: Node): string | undefined => {
		if (stmt.type === 'ReturnStatement') return literal(stmt.argument);
		if (
			stmt.type === 'BlockStatement' &&
			stmt.body.length === 1 &&
			stmt.body[0].type === 'ReturnStatement'
		) {
			return literal(stmt.body[0].argument);
		}
		return undefined;
	};

	const byExtension: Record<string, string> = {};
	const addRule = (exts: string[], template: string) => {
		for (const ext of exts) if (!(ext in byExtension)) byExtension[ext] = template;
	};
	const body = fn.node.body as Node;
	if (fn.node.expression) {
		if (body.type !== 'ConditionalExpression') return undefined;
		const exts = testExts(body.test);
		const yes = literal(body.consequent);
		const no = literal(body.alternate);
		if (!exts || yes === undefined || no === undefined) return undefined;
		addRule(exts, yes);
		return { default: no, byExtension };
	}
	const stmts = body.body as Node[];
	const last = stmts[stmts.length - 1];
	const fallback = last
		? literal(last.type === 'ReturnStatement' ? last.argument : undefined)
		: undefined;
	if (!last || last.type !== 'ReturnStatement' || fallback === undefined) return undefined;
	for (const stmt of stmts.slice(0, -1)) {
		if (stmt.type !== 'IfStatement' || stmt.alternate) return undefined;
		const exts = testExts(stmt.test);
		const template = returned(stmt.consequent);
		if (!exts || template === undefined) return undefined;
		addRule(exts, template);
	}
	return { default: fallback, byExtension };
}

/** The extensions a literal regex matches as `\.(a|b?c)$`; undefined for any other shape. */
function regexExtensions(pattern: string, flags: string): string[] | undefined {
	if (flags !== '') return undefined;
	const match = /^\\\.(\(([a-z0-9?|]+)\)|([a-z0-9?]+))\$$/.exec(pattern);
	if (!match) return undefined;
	const body = match[2] ?? match[3] ?? '';
	const out: string[] = [];
	for (const alt of body.split('|')) {
		const expanded = expandOptional(alt);
		if (!expanded) return undefined;
		out.push(...expanded);
	}
	return out;
}

/** Expands `jpe?g` into `jpeg` and `jpg`; undefined when a `?` has nothing before it. */
function expandOptional(text: string): string[] | undefined {
	let variants = [''];
	for (let i = 0; i < text.length; i++) {
		const ch = text[i] as string;
		if (ch === '?') return undefined;
		if (text[i + 1] === '?') {
			variants = variants.flatMap((v) => [v + ch, v]);
			i++;
			continue;
		}
		variants = variants.map((v) => v + ch);
	}
	return variants.filter((v) => v !== '');
}
