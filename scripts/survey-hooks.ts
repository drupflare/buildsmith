// Classifies the install-time hook bodies of Drupal module trees: what each one does, and whether
// Buildsmith could replace it with TypeScript over the module's YAML and static arrays.
//
//   bun scripts/survey-hooks.ts core=<core dir> thunder=<docroot> varbase=<docroot> [--json <file>]
//   bun scripts/survey-hooks.ts --self-check
//
// A distribution root is walked for module and profile directories (an `.info.yml` file), skipping
// its top-level `core` and any `tests`, `vendor` or `themes` path. Procedural hooks come from the
// module's `.install`, `.profile` and `.post_update.php`; OOP hooks come from `#[Hook('...')]`
// attributes on methods under the module's `src`. Helpers a hook calls in the same file are
// followed to depth 3. Only needs node and bun; reads the tree, writes nothing.

import { type PhpToken, tokenize } from '@drupflare/anachron';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Hook =
	| 'install'
	| 'uninstall'
	| 'schema'
	| 'modules_installed'
	| 'requirements'
	| 'install_tasks'
	| 'profile_install'
	| 'post_update'
	| 'task_callback';

const HOOK_NAMES: Record<string, Hook> = {
	install: 'install',
	uninstall: 'uninstall',
	schema: 'schema',
	modules_installed: 'modules_installed',
	requirements: 'requirements',
	install_tasks: 'install_tasks',
	install_tasks_alter: 'install_tasks'
};

const CATS = ['config', 'state', 'permissions', 'weight', 'db', 'entity', 'service'] as const;

const RULES: [string, RegExp][] = [
	['config', /getEditable\(|configFactory\(|\bconfig\(/],
	['state', /\bstate\(\)|::state\(|keyvalue\(|key_value|variable_(?:set|get|del)\(/],
	['permissions', /\bRole::|grantPermission|user_role_grant|->getPermissions|'permissions'/],
	['weight', /module_set_weight|setModuleWeight|system_update_weight|'weight'|->setWeight\(/],
	[
		'db',
		/->(?:insert|update|merge|delete|truncate|query|select|execute|addField|addIndex|createTable|schema|dropField)\(|Database::|\bdatabase\(\)|db_(?:insert|update|merge|delete|query|select|create_table|add_field|add_index)\(/
	],
	[
		'entity',
		/::create\(|createEntity\(|createFromArray\(|createDuplicate\(|entityTypeManager\(|->getStorage\(|entity_create\(|node_add\(|->load(?:ByProperties|Multiple)?\(/
	],
	[
		'service',
		/\\?Drupal::(?!(?:configFactory|config|state|keyValue|keyvalue|database|entityTypeManager)\()|->service\(/
	]
];
const DYNAMIC =
	/\beval\(|\b(?:include|require)(?:_once)?\b|call_user_func|\$\w+\(|->\$\w+\(|\$\w+::|new\$/;
const FLOW = /\b(?:if|elseif|else|foreach|for|while|switch|match|try|catch)\b/;
const EMPTY = /^\{(?:return(?:\[\]|array\(\)|null|NULL)?;|;)*\}$/;
// pure helpers that need no PHP runtime when the TypeScript side has the same meaning
// `get_t` and `legacy_t` are the translation shim and `legacy_implode` the implode shim anachron adds
const PURE_CALLS = new Set([
	't',
	'get_t',
	'legacy_t',
	'legacy_implode',
	'sprintf',
	'count',
	'in_array',
	'array_merge',
	'array_keys',
	'array_values',
	'array_map',
	'array_filter',
	'array_intersect',
	'array_diff',
	'array_key_exists',
	'array_unique',
	'is_array',
	'is_string',
	'is_int',
	'is_bool',
	'is_null',
	'isset',
	'empty',
	'strlen',
	'strpos',
	'substr',
	'str_contains',
	'str_starts_with',
	'strtolower',
	'strtoupper',
	'str_replace',
	'implode',
	'explode',
	'trim',
	'ucfirst',
	'ucwords'
]);
// Drupal database, variable and role calls the rules above already sort into a category
const API_CALLS =
	/^(?:db_|variable_|cache_clear_all$|module_set_weight$|user_role_grant_permissions$|drupal_set_message$)/;

const SKIP = new Set(['T_WHITESPACE', 'T_COMMENT', 'T_DOC_COMMENT']);
const OPENERS = new Set([
	'(',
	'[',
	'{',
	'T_CURLY_OPEN',
	'T_DOLLAR_OPEN_CURLY_BRACES',
	'T_ATTRIBUTE'
]);
const CLOSERS = new Set([')', ']', '}']);
const SKIP_DIRS = new Set(['tests', 'Tests', 'vendor', 'node_modules', 'themes', 'files', '.git']);

interface Fn {
	name: string;
	file: string;
	line: number;
	attrs: string[];
	body: PhpToken[] | null;
	calls: string[];
}

interface Body {
	module: string;
	dist: string;
	hook: Hook;
	file: string;
	line: number;
	fn: string;
	bucket: string;
	cats: string[];
	dynamic: boolean;
	flow: boolean;
	vars: boolean;
	unresolved: string[];
	literal?: string;
	snippet: string;
	tsVerdict: string;
}

function significant(tokens: PhpToken[]): PhpToken[] {
	return tokens.filter((t) => !SKIP.has(t.t));
}

function closeOf(sig: PhpToken[], i: number): number {
	let depth = 0;
	for (let k = i; k < sig.length; k++) {
		if (OPENERS.has(sig[k]!.t)) depth++;
		else if (CLOSERS.has(sig[k]!.t) && --depth === 0) return k;
	}
	return sig.length - 1;
}

function callsIn(body: PhpToken[]): string[] {
	const names: string[] = [];
	for (let i = 0; i + 1 < body.length; i++) {
		const tok = body[i]!;
		if (tok.t !== 'T_STRING' || body[i + 1]!.t !== '(') continue;
		const prev = body[i - 1]?.t ?? '';
		if (['->', '?->', 'T_DOUBLE_COLON', 'T_NEW', 'T_FUNCTION'].includes(prev)) continue;
		if (['->', '?->', '::'].includes(body[i - 1]?.s ?? '')) continue;
		names.push(tok.s);
	}
	return names;
}

/** Reads every function in a PHP file, with the `Hook` attribute arguments that sit before it. */
export function parseFunctions(source: string, file: string): Fn[] {
	const sig = significant(tokenize(source));
	const fns: Fn[] = [];
	let attrs: string[] = [];
	for (let i = 0; i < sig.length; i++) {
		const tok = sig[i]!;
		if (tok.t === 'T_ATTRIBUTE') {
			const end = closeOf(sig, i);
			const group = sig.slice(i, end + 1);
			const isHook = group.some((t) => t.t.startsWith('T_') && /(^|\\)Hook$/.test(t.s));
			if (isHook) {
				for (const t of group) {
					if (t.t === 'T_CONSTANT_ENCAPSED_STRING') attrs.push(t.s.slice(1, -1));
				}
			}
			i = end;
			continue;
		}
		if (tok.t === ';' || tok.t === '{' || tok.t === '}') {
			attrs = [];
			continue;
		}
		if (tok.t !== 'T_FUNCTION') continue;
		const name = sig[i + 1];
		if (name?.t !== 'T_STRING') {
			attrs = [];
			continue;
		}
		const open = i + 2;
		let k = closeOf(sig, open) + 1;
		while (k < sig.length && sig[k]!.t !== '{' && sig[k]!.t !== ';') k++;
		let body: PhpToken[] | null = null;
		let end = k;
		if (sig[k]?.t === '{') {
			end = closeOf(sig, k);
			body = sig.slice(k, end + 1);
		}
		fns.push({
			name: name.s,
			file,
			line: name.line,
			attrs,
			body,
			calls: body ? callsIn(body) : []
		});
		attrs = [];
		i = end;
	}
	return fns;
}

function hookFor(module: string, file: string, fn: Fn): Hook | null {
	for (const a of fn.attrs) {
		if (a.startsWith('post_update')) return 'post_update';
		if (HOOK_NAMES[a]) return HOOK_NAMES[a];
	}
	if (!fn.name.startsWith(`${module}_`)) return null;
	const rest = fn.name.slice(module.length + 1);
	if (file.endsWith('.post_update.php') && rest.startsWith('post_update_')) return 'post_update';
	if (file.endsWith('.profile') && rest === 'install') return 'profile_install';
	if (!file.endsWith('.install') && !file.endsWith('.profile')) return null;
	return HOOK_NAMES[rest] ?? null;
}

interface Verdict {
	cats: Set<string>;
	dynamic: boolean;
	flow: boolean;
	vars: boolean;
	unresolved: Set<string>;
}

function judge(
	body: PhpToken[],
	byName: Map<string, Fn>,
	seen: Set<string>,
	depth: number
): Verdict {
	const code = body.map((t) => t.s).join('');
	// strings stay in `code` for the category keys; the syntax tests read `bare`, so English words
	// inside a translatable string ("module require") do not look like code
	const bare = code.replace(STRINGS, '');
	const v: Verdict = {
		cats: new Set(),
		dynamic: DYNAMIC.test(bare),
		flow: FLOW.test(bare),
		vars: /\$(?!this\b)\w/.test(bare),
		unresolved: new Set()
	};
	for (const [cat, re] of RULES) if (re.test(code)) v.cats.add(cat);
	for (const call of callsIn(body)) {
		const helper = byName.get(call);
		if (helper?.body && depth < 3 && !seen.has(call)) {
			seen.add(call);
			const h = judge(helper.body, byName, seen, depth + 1);
			h.cats.forEach((c) => v.cats.add(c));
			v.dynamic ||= h.dynamic;
			v.flow ||= h.flow;
			v.vars ||= h.vars;
			h.unresolved.forEach((c) => v.unresolved.add(c));
		} else if (!PURE_CALLS.has(call) && !API_CALLS.test(call)) v.unresolved.add(call);
	}
	return v;
}

function bucketOf(body: PhpToken[], v: Verdict): string {
	if (EMPTY.test(body.map((t) => t.s).join('')) && v.cats.size === 0 && !v.unresolved.size) {
		return 'empty';
	}
	if (v.dynamic) return 'dynamic';
	if (v.cats.size === 0) return 'other';
	if (v.cats.size === 1) return [...v.cats][0]!;
	return 'mixed';
}

function verdictFor(bucket: string, v: Verdict, literal: string | undefined): string {
	if (bucket === 'empty') return 'none';
	if (literal === 'pure') return 'literal array, TS candidate';
	if (literal === 'assign') return 'literal assignments, TS candidate';
	if (bucket === 'dynamic' || bucket === 'other' || bucket === 'service') return 'needs PHP';
	const reviewed = v.dynamic || v.flow || v.unresolved.size || v.cats.has('service');
	if (reviewed) return 'needs PHP or review';
	return v.vars ? 'literal logic with variables, review' : 'literal data, TS candidate';
}

const STRINGS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g;
const LITERAL =
	/\breturn\b|\barray\b|\btrue\b|\bfalse\b|\bnull\b|\bTRUE\b|\bFALSE\b|\bNULL\b|\d+(?:\.\d+)?|=>|[{}[\]();,]/g;
function snippetOf(body: PhpToken[]): string {
	return body
		.map((t) => t.s)
		.join('')
		.replace(/\s+/g, ' ')
		.slice(0, 160);
}

/**
 * How literal a schema body is: `pure` when it is one array literal with no variable, `assign` when
 * it only assigns literals into `$schema[...]` and returns them, and `''` when it calls anything.
 */
function literalSchema(body: PhpToken[]): 'pure' | 'assign' | '' {
	const code = body
		.map((t) => t.s)
		.join('')
		.replace(STRINGS, '');
	if (code.replace(LITERAL, '') === '' && !code.includes('$')) return 'pure';
	const rest = code.replace(/\$\w+/g, '').replace(/(?<![=!<>])=(?![=>])/g, '');
	return rest.replace(LITERAL, '') === '' ? 'assign' : '';
}

/** Bodies of the install-time hooks in one file's functions, with their classification. */
export function classifyFile(
	source: string,
	module: string,
	dist: string,
	file: string,
	oop: boolean
): { bodies: Body[]; fns: Fn[] } {
	const fns = parseFunctions(source, file);
	const byName = new Map(fns.map((f) => [f.name, f]));
	const bodies: Body[] = [];
	for (const fn of fns) {
		if (!fn.body) continue;
		const hook = hookFor(module, file, fn);
		if (!hook) continue;
		const v = judge(fn.body, byName, new Set([fn.name]), 0);
		const bucket = bucketOf(fn.body, v);
		const literal = hook === 'schema' ? literalSchema(fn.body) : undefined;
		bodies.push({
			module,
			dist,
			hook,
			file,
			line: fn.line,
			fn: fn.name,
			bucket,
			cats: [...v.cats].sort(),
			dynamic: v.dynamic,
			flow: v.flow,
			vars: v.vars,
			unresolved: [...v.unresolved].sort(),
			literal,
			snippet: snippetOf(fn.body),
			tsVerdict: verdictFor(bucket, v, literal)
		});
	}
	return { bodies, fns };
}

interface Module {
	name: string;
	dist: string;
	dir: string;
	profile: boolean;
}

function walk(dir: string, skipTop: boolean, out: Module[], dist: string, top = true): void {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	const info = entries.find((e) => e.endsWith('.info.yml'));
	if (info) {
		const text = readFileSync(join(dir, info), 'utf8');
		if (!/^type:\s*theme/m.test(text) && !/\/themes\//.test(dir)) {
			out.push({
				name: info.slice(0, -'.info.yml'.length),
				dist,
				dir,
				profile: /^type:\s*profile/m.test(text)
			});
		}
	}
	for (const e of entries) {
		if (SKIP_DIRS.has(e) || (skipTop && top && e === 'core')) continue;
		const full = join(dir, e);
		if (statSync(full).isDirectory()) walk(full, skipTop, out, dist, false);
	}
}

function read(path: string): string | null {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		return null;
	}
}

function scanModule(m: Module): { bodies: Body[]; proc: boolean; oop: boolean } {
	const bodies: Body[] = [];
	let proc = false;
	let oop = false;
	for (const suffix of ['.install', '.profile', '.post_update.php', '.module']) {
		const file = join(m.dir, m.name + suffix);
		const source = read(file);
		if (source === null) continue;
		const { bodies: b, fns } = classifyFile(source, m.name, m.dist, file, false);
		if (fns.length) proc = true;
		bodies.push(...b);
		if (m.profile && suffix === '.profile') {
			const taskBody = fns.find((f) => f.name === `${m.name}_install_tasks`)?.body;
			for (const callback of taskBody ? literalNames(taskBody, m.name) : []) {
				const fn = fns.find((f) => f.name === callback);
				if (!fn?.body) continue;
				const v = judge(
					fn.body,
					new Map(fns.map((f) => [f.name, f])),
					new Set([fn.name]),
					0
				);
				const bucket = bucketOf(fn.body, v);
				bodies.push({
					module: m.name,
					dist: m.dist,
					hook: 'task_callback',
					file,
					line: fn.line,
					fn: fn.name,
					bucket,
					cats: [...v.cats].sort(),
					dynamic: v.dynamic,
					flow: v.flow,
					vars: v.vars,
					unresolved: [...v.unresolved].sort(),
					snippet: snippetOf(fn.body),
					tsVerdict: verdictFor(bucket, v, undefined)
				});
			}
		}
	}
	for (const f of listPhp(join(m.dir, 'src'))) {
		const source = read(f);
		if (source === null || !source.includes('#[')) continue;
		const { bodies: b, fns } = classifyFile(source, m.name, m.dist, f, true);
		if (fns.some((fn) => fn.attrs.length)) oop = true;
		bodies.push(...b);
	}
	return { bodies, proc, oop };
}

function literalNames(body: PhpToken[], module: string): string[] {
	const names = new Set<string>();
	for (const t of body) {
		if (t.t !== 'T_CONSTANT_ENCAPSED_STRING') continue;
		const value = t.s.slice(1, -1);
		if (/^\w+$/.test(value) && value.startsWith(`${module}_`)) names.add(value);
	}
	return [...names];
}

function listPhp(dir: string, out: string[] = []): string[] {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return out;
	}
	for (const e of entries) {
		if (SKIP_DIRS.has(e)) continue;
		const full = join(dir, e);
		if (statSync(full).isDirectory()) {
			if (readdirSync(full).some((x) => x.endsWith('.info.yml'))) continue;
			listPhp(full, out);
		} else if (e.endsWith('.php')) out.push(full);
	}
	return out;
}

function table(rows: Record<string, number | string>[], cols: string[]): string {
	const head = `| ${cols.join(' | ')} |`;
	const rule = `|${cols.map(() => '---').join('|')}|`;
	const body = rows.map((r) => `| ${cols.map((c) => r[c] ?? 0).join(' | ')} |`);
	return [head, rule, ...body].join('\n');
}

function selfCheck(): void {
	const src = `<?php
#[Hook('install')]
function x_install() {
	\\Drupal::configFactory()->getEditable('x.settings')->set('a', 1)->save();
}
function x_schema() { return ['x' => ['fields' => ['id' => ['type' => 'int']]]]; }
function x_uninstall() {}
function x_requirements($phase) { $t = t('Please require the module, include it'); return []; }
function x_modules_installed($modules) {
	foreach ($modules as $m) { \\Drupal::service('foo')->bar($m); }
}
`;
	const pu = `<?php
function x_post_update_one(&$sandbox) { $f = 'raw'; $f(); }
`;
	const bodies = [
		...classifyFile(src, 'x', 'self', 'x.install', false).bodies,
		...classifyFile(pu, 'x', 'self', 'x.post_update.php', false).bodies
	];
	const by = Object.fromEntries(bodies.map((b) => [b.fn, b]));
	const expect: [string, string][] = [
		['x_install', 'config'],
		['x_uninstall', 'empty'],
		['x_requirements', 'other'],
		['x_modules_installed', 'service'],
		['x_post_update_one', 'dynamic']
	];
	for (const [fn, bucket] of expect) {
		if (by[fn]?.bucket !== bucket) throw new Error(`${fn}: ${by[fn]?.bucket}, want ${bucket}`);
	}
	if (by.x_schema?.literal !== 'pure') throw new Error('x_schema: not a literal array');
	console.log(`self-check ok: ${bodies.length} bodies`);
}

function main(): void {
	if (process.argv.includes('--self-check')) return selfCheck();
	const args = process.argv.slice(2);
	const jsonAt = args.indexOf('--json');
	const jsonPath = jsonAt >= 0 ? args[jsonAt + 1] : undefined;
	const roots = args.filter((a, i) => /^\w+=/.test(a) && i !== jsonAt + 1);
	const modules: Module[] = [];
	for (const root of roots) {
		const at = root.indexOf('=');
		const dist = root.slice(0, at);
		walk(root.slice(at + 1), dist !== 'core', modules, dist);
	}
	const names = new Set<string>();
	const unique = modules.filter((m) => {
		if (names.has(m.name)) return false;
		names.add(m.name);
		return true;
	});
	const perDist: Record<string, number> = {};
	for (const m of unique) perDist[m.dist] = (perDist[m.dist] ?? 0) + 1;

	const bodies: Body[] = [];
	const records: Record<string, unknown>[] = [];
	for (const m of unique) {
		const r = scanModule(m);
		bodies.push(...r.bodies);
		const install = r.bodies.filter((b) => b.hook !== 'schema');
		const schemaOnly = r.bodies.filter((b) => b.hook === 'schema');
		records.push({
			module: m.name,
			dist: m.dist,
			profile: m.profile,
			proceduralFunctions: r.proc,
			oopHooks: r.oop,
			installCode: install.some((b) => b.bucket !== 'empty'),
			schema: schemaOnly.length,
			schemaStatic: schemaOnly.every((b) => b.literal === 'pure' || b.literal === 'assign')
		});
	}

	const hooks: Hook[] = [
		'install',
		'uninstall',
		'schema',
		'modules_installed',
		'requirements',
		'post_update',
		'install_tasks',
		'profile_install',
		'task_callback'
	];
	const cols = [
		'hook',
		'bodies',
		'empty',
		...CATS,
		'other',
		'dynamic',
		'mixed',
		'pure',
		'assign'
	];
	const rows = hooks.map((h) => {
		const bs = bodies.filter((b) => b.hook === h);
		const count = (k: string) => bs.filter((b) => b.bucket === k).length;
		return {
			hook: h,
			bodies: bs.length,
			empty: count('empty'),
			...Object.fromEntries(CATS.map((c) => [c, count(c)])),
			other: count('other'),
			dynamic: count('dynamic'),
			mixed: count('mixed'),
			pure: bs.filter((b) => b.literal === 'pure').length,
			assign: bs.filter((b) => b.literal === 'assign').length
		};
	});
	const verdicts = [...new Set(bodies.map((b) => b.tsVerdict))].sort();
	const vrows = verdicts.map((v) => ({
		verdict: v,
		bodies: bodies.filter((b) => b.tsVerdict === v).length,
		modules: new Set(bodies.filter((b) => b.tsVerdict === v).map((b) => b.module)).size
	}));
	const installMods = records.filter((r) => r.installCode).length;
	const mstats = {
		modules: unique.length,
		perDist,
		noPhpHookCode: records.filter((r) => !r.proceduralFunctions && !r.oopHooks).length,
		noInstallCode: records.filter((r) => !r.installCode).length,
		schemaStaticOnly: records.filter((r) => !r.installCode && r.schema > 0 && r.schemaStatic)
			.length,
		withInstallCode: installMods
	};
	console.log(table(rows, cols));
	console.log('');
	console.log(table(vrows, ['verdict', 'bodies', 'modules']));
	console.log('');
	console.log(JSON.stringify(mstats, null, 1));
	if (jsonPath) writeFileSync(jsonPath, JSON.stringify({ mstats, records, bodies }, null, 1));
}

main();
