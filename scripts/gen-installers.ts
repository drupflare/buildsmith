// Generates src/composer/installer-types.ts from the PHP installer classes of composer/installers.
// Usage: bun scripts/gen-installers.ts <Composer/Installers source dir> > src/composer/installer-types.ts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Target = 'name' | 'vendor';
type Lowering = 'lower' | 'ucfirst' | 'ucwords';
type Rule =
	| { var: Target; op: Lowering }
	| { var: Target; op: 'replace'; search: string; replace: string }
	| { var: Target; op: 'regex'; pattern: string; flags: string; replace: string };

interface Token {
	kind: 'var' | 'id' | 'str' | 'num' | 'op';
	text: string;
}

interface Method {
	params: string;
	returns: string;
	body: Token[];
}

interface ClassInfo {
	parent: string;
	methods: Map<string, Method>;
	locations: [string, string][] | undefined;
}

interface Branch {
	types: string[];
	rules: Rule[];
}

interface Inflection {
	flat: Rule[];
	branches: Branch[];
}

type ClassResult =
	| { ok: true; locations: [string, string][]; inflection: Inflection }
	| { ok: false; reason: string };

type Statement =
	| { kind: 'rules'; rules: Rule[] }
	| { kind: 'branch'; types: string[]; method: string }
	| { kind: 'return' };

interface Entry {
	framework: string;
	template: string;
	rules: Rule[];
}

interface Unsupported {
	framework: string;
	installer: string;
	reason: string;
}

// A construct the closed rule set cannot express. Caught per class and reported as unsupported.
class Refusal extends Error {}

function refuse(reason: string): never {
	throw new Refusal(reason);
}

const LEXER =
	/\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|'((?:\\.|[^'\\])*)'|"([^"]*)"|\$[A-Za-z_]\w*|[A-Za-z_\\][\w\\]*|\d+|===|!==|==|!=|=>|->|\|\||&&|[\s\S]/y;

function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let at = 0;
	while (at < source.length) {
		LEXER.lastIndex = at;
		const match = LEXER.exec(source);
		if (!match) throw new Error(`cannot read PHP at offset ${at}`);
		at = LEXER.lastIndex;
		const text = match[0];
		const single = match[1];
		const double = match[2];
		if (single !== undefined) {
			tokens.push({ kind: 'str', text: single.replace(/\\([\\'])/g, '$1') });
		} else if (double !== undefined) {
			// interpolation or escapes: an op token no rule accepts, so the parser refuses it
			tokens.push(
				/[$\\]/.test(double) ? { kind: 'op', text } : { kind: 'str', text: double }
			);
		} else if (/^\s/.test(text) || text.startsWith('//') || text.startsWith('/*')) {
			continue;
		} else if (text[0] === '$' && text.length > 1) {
			tokens.push({ kind: 'var', text });
		} else if (/^[A-Za-z_\\]/.test(text)) {
			tokens.push({ kind: 'id', text });
		} else if (/^\d/.test(text)) {
			tokens.push({ kind: 'num', text });
		} else {
			tokens.push({ kind: 'op', text });
		}
	}
	return tokens;
}

class Cursor {
	private at = 0;

	constructor(private readonly tokens: readonly Token[]) {}

	get done(): boolean {
		return this.at >= this.tokens.length;
	}

	is(text: string, offset = 0): boolean {
		const token = this.tokens[this.at + offset];
		return token !== undefined && token.kind !== 'str' && token.text === text;
	}

	expect(text: string): void {
		if (!this.is(text)) refuse(`expected ${text} near ${this.near()}`);
		this.at++;
	}

	take(): Token {
		const token = this.tokens[this.at];
		if (!token) refuse('unexpected end of input');
		this.at++;
		return token;
	}

	name(): string {
		const token = this.tokens[this.at];
		if (token?.kind !== 'id') refuse(`expected a name near ${this.near()}`);
		this.at++;
		return token.text;
	}

	str(): string {
		const token = this.tokens[this.at];
		if (token?.kind !== 'str') refuse(`expected a string near ${this.near()}`);
		this.at++;
		return token.text;
	}

	group(open: string, close: string): Token[] {
		this.expect(open);
		const start = this.at;
		let depth = 0;
		for (;;) {
			if (this.done) refuse(`unclosed ${open}`);
			if (depth === 0 && this.is(close)) break;
			if (this.is(open)) depth++;
			else if (this.is(close)) depth--;
			this.at++;
		}
		const inner = this.tokens.slice(start, this.at);
		this.at++;
		return inner;
	}

	near(): string {
		return this.tokens
			.slice(this.at, this.at + 4)
			.map((token) => token.text)
			.join(' ');
	}
}

function joined(tokens: readonly Token[]): string {
	return tokens.map((token) => token.text).join(' ');
}

/** The framework key to installer class map from Installer.php's supportedTypes. */
function readClaims(source: string): Map<string, string> {
	const tokens = tokenize(source);
	const at = tokens.findIndex(
		(token) => token.kind === 'var' && token.text === '$supportedTypes'
	);
	if (at < 0) refuse('Installer.php has no $supportedTypes map');
	const c = new Cursor(tokens.slice(at + 1));
	c.expect('=');
	c.expect('array');
	const entries = new Cursor(c.group('(', ')'));
	const claims = new Map<string, string>();
	while (!entries.done) {
		const framework = entries.str();
		entries.expect('=>');
		const installer = entries.str();
		if (claims.has(framework)) refuse(`supportedTypes lists ${framework} twice`);
		claims.set(framework, installer);
		if (!entries.done) entries.expect(',');
	}
	return claims;
}

function classOf(source: string): ClassInfo {
	const tokens = tokenize(source);
	const start = tokens.findIndex((token) => token.kind === 'id' && token.text === 'class');
	const head = new Cursor(tokens.slice(start));
	head.expect('class');
	head.name();
	head.expect('extends');
	const parent = head.name();
	const body = new Cursor(head.group('{', '}'));

	const methods = new Map<string, Method>();
	let locations: [string, string][] | undefined;
	while (!body.done) {
		if (body.is('function')) {
			body.expect('function');
			const name = body.name();
			const params = joined(body.group('(', ')'));
			let returns = '';
			if (body.is(':')) {
				body.expect(':');
				returns = body.name();
			}
			if (methods.has(name)) refuse(`${name} is defined twice`);
			methods.set(name, { params, returns, body: body.group('{', '}') });
		} else if (body.is('$locations')) {
			if (locations !== undefined) refuse('$locations is declared twice');
			body.take();
			body.expect('=');
			const isArray = body.is('array');
			if (isArray) body.expect('array');
			const closer = isArray ? ')' : ']';
			body.expect(isArray ? '(' : '[');
			locations = [];
			while (!body.is(closer)) {
				const key = body.str();
				body.expect('=>');
				locations.push([key, body.str()]);
				if (!body.is(closer)) body.expect(',');
			}
			body.expect(closer);
			body.expect(';');
		} else {
			body.take();
		}
	}
	return { parent, methods, locations };
}

function quote(value: string): string {
	return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

const LOWERINGS = {
	strtolower: 'lower',
	ucfirst: 'ucfirst',
	ucwords: 'ucwords'
} as const;

function listOf(c: Cursor, open: string, close: string): string[] {
	c.expect(open);
	const items: string[] = [];
	while (!c.is(close)) {
		items.push(c.str());
		if (!c.is(close)) c.expect(',');
	}
	c.expect(close);
	return items;
}

/** The PHP pattern becomes a JS regex; PHP's `\1` replacement becomes JS's `$1`. */
function regexRule(target: Target, pattern: string, replacement: string): Rule {
	const delimiter = pattern.charAt(0);
	const end = pattern.lastIndexOf(delimiter);
	if (!/^[/@#~!%|]$/.test(delimiter) || end <= 0) refuse(`pattern ${pattern} has no delimiter`);
	const body = pattern.slice(1, end);
	const flags = pattern.slice(end + 1);
	if (flags !== '' && flags !== 'i') refuse(`pattern flags "${flags}" are not supported`);
	if (replacement.includes('$') || /\\(?!\d)/.test(replacement)) {
		refuse(`replacement "${replacement}" is not supported`);
	}
	try {
		new RegExp(body, flags);
	} catch {
		refuse(`pattern ${pattern} is not a valid regex`);
	}
	return {
		var: target,
		op: 'regex',
		pattern: body,
		flags,
		replace: replacement.replace(/\\(\d)/g, '$$$1')
	};
}

/** The rules a PHP value expression applies to `$vars[target]`, innermost first. */
function valueOf(c: Cursor, target: Target): Rule[] {
	if (c.is('str_replace')) {
		c.expect('str_replace');
		c.expect('(');
		let searches: string[];
		if (c.is('array')) {
			c.expect('array');
			searches = listOf(c, '(', ')');
		} else if (c.is('[')) {
			searches = listOf(c, '[', ']');
		} else {
			searches = [c.str()];
		}
		if (searches.includes('')) refuse('str_replace with an empty search string');
		c.expect(',');
		const replace = c.str();
		c.expect(',');
		const inner = valueOf(c, target);
		c.expect(')');
		return [
			...inner,
			...searches.map((search): Rule => ({ var: target, op: 'replace', search, replace }))
		];
	}
	if (c.is('$this') && c.is('->', 1) && c.is('pregReplace', 2)) {
		c.take();
		c.take();
		c.take();
		c.expect('(');
		const pattern = c.str();
		c.expect(',');
		const replacement = c.str();
		c.expect(',');
		const inner = valueOf(c, target);
		c.expect(')');
		return [...inner, regexRule(target, pattern, replacement)];
	}
	const lowering = (Object.keys(LOWERINGS) as (keyof typeof LOWERINGS)[]).find((name) =>
		c.is(name)
	);
	if (lowering !== undefined) {
		c.expect(lowering);
		c.expect('(');
		const inner = valueOf(c, target);
		c.expect(')');
		return [...inner, { var: target, op: LOWERINGS[lowering] }];
	}
	if (c.is('$vars')) {
		c.expect('$vars');
		c.expect('[');
		const key = c.str();
		c.expect(']');
		if (key !== target) refuse(`reads $vars['${key}'] while it rewrites ${target}`);
		return [];
	}
	refuse(`unsupported value near ${c.near()}`);
}

function isTarget(name: string): name is Target {
	return name === 'name' || name === 'vendor';
}

function assignOf(c: Cursor): Rule[] {
	c.expect('$vars');
	c.expect('[');
	const target = c.str();
	c.expect(']');
	c.expect('=');
	if (!isTarget(target)) refuse(`assigns $vars['${target}'], which no rule covers`);
	const rules = valueOf(c, target);
	c.expect(';');
	return rules;
}

/** One `if ($vars['type'] === '...') { return $this->method($vars); }` block. */
function branchOf(c: Cursor): Statement {
	c.expect('if');
	c.expect('(');
	const types: string[] = [];
	for (;;) {
		c.expect('$vars');
		c.expect('[');
		if (c.str() !== 'type') refuse("branch condition is not on $vars['type']");
		c.expect(']');
		if (!c.is('===') && !c.is('==')) refuse('branch condition is not an equality');
		c.take();
		types.push(c.str());
		if (!c.is('||') && !c.is('or')) break;
		c.take();
	}
	c.expect(')');
	c.expect('{');
	c.expect('return');
	c.expect('$this');
	c.expect('->');
	const method = c.name();
	c.expect('(');
	c.expect('$vars');
	c.expect(')');
	c.expect(';');
	c.expect('}');
	return { kind: 'branch', types, method };
}

function statementsOf(tokens: readonly Token[], dispatch: boolean): Statement[] {
	const c = new Cursor(tokens);
	const out: Statement[] = [];
	while (!c.done) {
		if (dispatch && c.is('if')) {
			out.push(branchOf(c));
		} else if (c.is('return')) {
			c.expect('return');
			c.expect('$vars');
			c.expect(';');
			out.push({ kind: 'return' });
		} else if (c.is('$vars')) {
			out.push({ kind: 'rules', rules: assignOf(c) });
		} else {
			refuse(`unsupported statement near ${c.near()}`);
		}
	}
	if (out.at(-1)?.kind !== 'return') refuse('method does not end with return $vars');
	if (out.slice(0, -1).some((statement) => statement.kind === 'return')) {
		refuse('return $vars is not the last statement');
	}
	return out;
}

function checkSignature(method: Method, name: string): void {
	if (method.params !== 'array $vars' || method.returns !== 'array') {
		refuse(`${name} takes more than $vars or returns something other than array`);
	}
}

function methodRules(cls: ClassInfo, name: string): Rule[] {
	const method = cls.methods.get(name);
	if (method === undefined) refuse(`dispatches to ${name}, which the class does not define`);
	checkSignature(method, name);
	return statementsOf(method.body, false).flatMap((statement) =>
		statement.kind === 'rules' ? statement.rules : []
	);
}

function inflectionOf(cls: ClassInfo): Inflection {
	const top = cls.methods.get('inflectPackageVars');
	if (top === undefined) return { flat: [], branches: [] };
	checkSignature(top, 'inflectPackageVars');
	const flat: Rule[] = [];
	const branches: Branch[] = [];
	for (const statement of statementsOf(top.body, true)) {
		if (statement.kind === 'branch') {
			branches.push({ types: statement.types, rules: methodRules(cls, statement.method) });
		} else if (statement.kind === 'rules') {
			flat.push(...statement.rules);
		}
	}
	if (branches.length > 0 && flat.length > 0) {
		refuse('inflectPackageVars mixes a type switch with direct rules');
	}
	return { flat, branches };
}

function analyze(source: string): ClassResult {
	try {
		const cls = classOf(source);
		if (cls.parent !== 'BaseInstaller') refuse(`extends ${cls.parent}, not BaseInstaller`);
		for (const [name, method] of cls.methods) {
			if (name === 'getLocations') {
				if (joined(method.body) !== 'return $this -> locations ;') {
					refuse('getLocations is overridden with framework-version logic');
				}
			} else if (!/^inflect\w*Vars$/.test(name)) {
				refuse(`overrides ${name}, which the closed rule set does not cover`);
			}
		}
		if (cls.locations === undefined) refuse('no literal $locations map');
		return { ok: true, locations: cls.locations, inflection: inflectionOf(cls) };
	} catch (error) {
		if (error instanceof Refusal) return { ok: false, reason: error.message };
		throw error;
	}
}

function rulesFor(inflection: Inflection, type: string): Rule[] {
	if (inflection.branches.length === 0) return inflection.flat;
	return inflection.branches.find((branch) => branch.types.includes(type))?.rules ?? [];
}

const WIDTH = 100;

function fits(depth: number, text: string): boolean {
	return depth * 4 + text.length <= WIDTH;
}

function ruleText(rule: Rule): string {
	const head = `var: ${quote(rule.var)}, op: ${quote(rule.op)}`;
	if (rule.op === 'replace') {
		return `{ ${head}, search: ${quote(rule.search)}, replace: ${quote(rule.replace)} }`;
	}
	if (rule.op === 'regex') {
		return `{ ${head}, pattern: ${quote(rule.pattern)}, flags: ${quote(rule.flags)}, replace: ${quote(rule.replace)} }`;
	}
	return `{ ${head} }`;
}

function entryLines(type: string, entry: Entry): string[] {
	const key = `\t${quote(type)}: `;
	const props = [`framework: ${quote(entry.framework)}`, `template: ${quote(entry.template)}`];
	if (entry.rules.length === 1) {
		const inline = `{ ${[...props, `inflect: [${ruleText(entry.rules[0] as Rule)}]`].join(', ')} }`;
		if (fits(1, `${key}${inline},`)) return [`${key}${inline},`];
	}
	if (entry.rules.length === 0) {
		const inline = `{ ${props.join(', ')} }`;
		if (fits(1, `${key}${inline},`)) return [`${key}${inline},`];
	}
	const blocks: string[][] = props.map((prop) => [`\t\t${prop}`]);
	const [only] = entry.rules;
	if (only !== undefined && entry.rules.length === 1 && fits(2, `inflect: [${ruleText(only)}]`)) {
		blocks.push([`\t\tinflect: [${ruleText(only)}]`]);
	} else if (entry.rules.length > 0) {
		const last = entry.rules.length - 1;
		blocks.push([
			'\t\tinflect: [',
			...entry.rules.map((rule, i) => `\t\t\t${ruleText(rule)}${i < last ? ',' : ''}`),
			'\t\t]'
		]);
	}
	const lines = [`${key}{`];
	blocks.forEach((block, i) => {
		block[block.length - 1] += i < blocks.length - 1 ? ',' : '';
		lines.push(...block);
	});
	lines.push('\t},');
	return lines;
}

/** Prettier writes no comma after the last member of an object or array (trailingComma none). */
function withoutTrailingComma(lines: string[]): string[] {
	const last = lines.length - 1;
	return lines.map((line, i) => (i === last ? line.replace(/,$/, '') : line));
}

function unsupportedLines(item: Unsupported): string[] {
	const props = [
		`framework: ${quote(item.framework)}`,
		`installer: ${quote(item.installer)}`,
		`reason: ${quote(item.reason)}`
	];
	const inline = `{ ${props.join(', ')} },`;
	if (fits(1, inline)) return [`\t${inline}`];
	return [
		'\t{',
		...props.map((prop, i) => `\t\t${prop}${i < props.length - 1 ? ',' : ''}`),
		'\t},'
	];
}

/** Reads composer/installers' PHP installer classes under `dir` and returns the generated TypeScript module. */
export interface InstallerData {
	claims: Map<string, string>;
	entries: Map<string, Entry>;
	unsupported: Unsupported[];
}

/** Reads the installer classes under `dir`, which holds composer/installers' Composer/Installers source. */
export function readInstallers(dir: string): InstallerData {
	const claims = readClaims(readFileSync(join(dir, 'Installer.php'), 'utf8'));
	const analyses = new Map<string, ClassResult>();
	const entries = new Map<string, Entry>();
	const unsupported: Unsupported[] = [];

	for (const framework of [...claims.keys()].sort()) {
		const installer = claims.get(framework) ?? '';
		let analysis = analyses.get(installer);
		if (analysis === undefined) {
			analysis = analyze(readFileSync(join(dir, `${installer}.php`), 'utf8'));
			analyses.set(installer, analysis);
		}
		if (!analysis.ok) {
			unsupported.push({ framework, installer, reason: analysis.reason });
			continue;
		}
		for (const [key, template] of analysis.locations) {
			const type = `${framework}-${key}`;
			if (entries.has(type)) throw new Error(`two installers claim type ${type}`);
			entries.set(type, {
				framework,
				template,
				rules: rulesFor(analysis.inflection, type)
			});
		}
	}
	return { claims, entries, unsupported };
}

/** Renders the TypeScript module for the data `readInstallers` returns. */
export function renderInstallerTypes({ claims, entries, unsupported }: InstallerData): string {
	const frameworks = [...claims.keys()].sort();
	const out: string[] = [
		'// Generated by scripts/gen-installers.ts from the composer/installers PHP installer classes. Do not edit.',
		'',
		'export type InstallerRule =',
		"\t| { var: 'name' | 'vendor'; op: 'lower' | 'ucfirst' | 'ucwords' }",
		"\t| { var: 'name' | 'vendor'; op: 'replace'; search: string; replace: string }",
		"\t| { var: 'name' | 'vendor'; op: 'regex'; pattern: string; flags: string; replace: string };",
		'',
		'export interface InstallerType {',
		'\tframework: string;',
		'\ttemplate: string;',
		'\tinflect?: InstallerRule[];',
		'}',
		'',
		'export interface UnsupportedInstaller {',
		'\tframework: string;',
		'\tinstaller: string;',
		'\treason: string;',
		'}',
		'',
		'/** Framework key to installer class, for every key in composer/installers supportedTypes. */',
		'export const INSTALLER_FRAMEWORKS: Readonly<Record<string, string>> = {'
	];
	out.push(
		...withoutTrailingComma(
			frameworks.map((framework) => {
				const key = /^[A-Za-z_]\w*$/.test(framework) ? framework : quote(framework);
				return `\t${key}: ${quote(claims.get(framework) ?? '')},`;
			})
		),
		'};',
		''
	);

	out.push('/** Every installable type, keyed by full package type. */');
	out.push('export const INSTALLER_TYPES: Readonly<Record<string, InstallerType>> = {');
	out.push(
		...withoutTrailingComma(
			[...entries.keys()]
				.sort()
				.flatMap((type) => entryLines(type, entries.get(type) as Entry))
		),
		'};',
		''
	);

	out.push('/** Frameworks whose installer class the closed rule set cannot express. */');
	out.push('export const UNSUPPORTED_INSTALLERS: readonly UnsupportedInstaller[] = [');
	out.push(...withoutTrailingComma(unsupported.flatMap(unsupportedLines)), '];', '');

	return out.join('\n');
}

/** Reads the installer classes under `dir` and returns the generated TypeScript module. */
export function generateInstallerTypes(dir: string): string {
	return renderInstallerTypes(readInstallers(dir));
}

if (import.meta.main) {
	const dir = process.argv[2];
	if (dir === undefined) {
		throw new Error('usage: bun scripts/gen-installers.ts <Composer/Installers source dir>');
	}
	process.stdout.write(generateInstallerTypes(dir));
}
