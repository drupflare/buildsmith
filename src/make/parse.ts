import { BuildsmithError, isBuildsmithError } from '../core/errors';

export type MakeFormat = 'ini' | 'yaml';

/** Where a project or library comes from. */
export interface MakeDownload {
	type?: string;
	url?: string;
	revision?: string;
	tag?: string;
	branch?: string;
	full_version?: string;
}

/** One patch URL. `key` is the name of the keyed form, an issue number for example. */
export interface MakePatch {
	key?: string;
	url: string;
	/** The line that names the patch. Absent for YAML. */
	line?: number;
}

/** A project or library, with its options read and merged across includes. */
export interface MakeEntry {
	name: string;
	/** The make file that last set this entry. */
	file: string;
	/** The first line of the make file that sets this entry. Absent for YAML. */
	line?: number;
	version?: string;
	type?: string;
	subdir?: string;
	directoryName?: string;
	destination?: string;
	overwrite?: string;
	download?: MakeDownload;
	patches: MakePatch[];
	/** Option names kept as written but not acted on, such as `custom_download`. */
	unhandled: string[];
}

/**
 * One thing the reader or the plan did to a make file. `repaired` means the line was read after a fix,
 * `skipped` means an entry or line was left out, and `kept` means the file or entry was read despite a
 * rule that would refuse it, such as an unpinned git download or an api other than 2. A plan-level
 * warning names its entry in `text`, and its `line` is the entry's first line when the file has one.
 */
export interface MakeWarning {
	file: string;
	line?: number;
	text: string;
	action: 'repaired' | 'skipped' | 'kept';
	/** The line as read after the repair. */
	repaired?: string;
	reason: string;
}

/** One make file as written, before its includes are followed. */
export interface MakeFile {
	file: string;
	format: MakeFormat;
	api?: string;
	core?: string;
	includes: string[];
	defaults: { projects: Record<string, string>; libraries: Record<string, string> };
	/** A `null` value removes an entry an included file set. */
	projects: Map<string, MakeEntry | null>;
	libraries: Map<string, MakeEntry | null>;
	/** Repairs and skips made while reading. Empty when the file needed none. */
	warnings: MakeWarning[];
}

/** The shape both the INI and YAML readers produce before normalization. */
export type MakeNode = string | null | MakeNode[] | Map<string, MakeNode>;

interface Ctx {
	file: string;
	/** Line of each assigned key, by its bracketed path such as `projects[views][version]`. */
	lines: Map<string, number[]>;
	/** Each line trimmed, indexed by line number minus one. Empty for YAML. */
	source: string[];
	warnings: MakeWarning[];
}

const LINE = /^([A-Za-z_][A-Za-z0-9_]*)((?:\[[^\]]*\])*)\s*=\s*(.*)$/;
const BRACKET = /\[([^\]]*)\]/g;
const ENTRY_OPTIONS = ['version', 'type', 'subdir', 'directory_name', 'destination', 'overwrite'];
const DOWNLOAD_FIELDS = ['type', 'url', 'revision', 'tag', 'branch', 'full_version'];

function locate(ctx: Ctx, path: string): string {
	const line = ctx.lines.get(path)?.[0];
	return line === undefined ? ctx.file : `${ctx.file}:${line}`;
}

function refuse(ctx: Ctx, path: string, message: string, remedy: string): BuildsmithError {
	return new BuildsmithError('UnsupportedFeature', `${locate(ctx, path)} ${message}`, {
		stage: 'inspect',
		remedy,
		detail: { file: ctx.file, path }
	});
}

function malformed(file: string, line: number, message: string): BuildsmithError {
	return new BuildsmithError('Unsatisfiable', `${file}:${line} ${message}`, {
		stage: 'inspect',
		remedy: 'fix the line named in the message',
		detail: { file, line }
	});
}

/** Reads the value after `=`: a quoted string, or the text up to a trailing `;` comment. */
function readValue(raw: string): string | undefined {
	const value = raw.trim();
	const quote = value[0];
	if (quote === '"' || quote === "'") {
		const end = value.indexOf(quote, 1);
		return end < 0 ? undefined : value.slice(1, end);
	}
	return value.replace(/\s+;.*$/, '').trim();
}

/** Stores one assignment. A key assigned again becomes a list, and `[]` always appends. */
function assign(
	root: Map<string, MakeNode>,
	keys: string[],
	append: boolean,
	value: string,
	at: { file: string; line: number; path: string; lines: Map<string, number[]> }
): void {
	let table = root;
	for (const key of keys.slice(0, -1)) {
		let next = table.get(key);
		if (next === undefined) {
			next = new Map<string, MakeNode>();
			table.set(key, next);
		}
		if (!(next instanceof Map)) {
			throw malformed(at.file, at.line, `${key} is a value, so it cannot hold a nested key`);
		}
		table = next;
	}
	const last = keys[keys.length - 1] as string;
	const prior = table.get(last);
	if (prior instanceof Map) {
		throw malformed(at.file, at.line, `${last} is a table, so it cannot take a value`);
	}
	at.lines.set(at.path, [...(at.lines.get(at.path) ?? []), at.line]);
	if (append) {
		const list = Array.isArray(prior) ? prior : prior === undefined ? [] : [prior];
		list.push(value);
		table.set(last, list);
		return;
	}
	if (prior === undefined) table.set(last, value);
	else if (prior === value) return;
	else if (Array.isArray(prior)) prior.push(value);
	else table.set(last, [prior as string, value]);
}

const KEY = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])*$/;

/** Rewrites a key the strict reader refuses into one it reads, or returns undefined when it cannot. */
function repairKey(raw: string, repairs: string[]): string | undefined {
	const spaced = raw.replace(/\s+/g, '');
	if (spaced !== raw) repairs.push('removed whitespace from the key');
	const opened = spaced.replace(/\](\w+)\]/g, (_, word: string) => `][${word}]`);
	if (opened !== spaced) repairs.push('added the [ that opens a key segment');
	const closed = opened.replace(/\[(\w+)$/, '[$1]');
	if (closed !== opened) repairs.push('added the ] that closes the key');
	return KEY.test(closed) ? closed : undefined;
}

/** Rewrites a malformed key line into one the line pattern reads, or returns undefined. */
function repairLine(line: string, repairs: string[]): string | undefined {
	const eq = line.indexOf('=');
	if (eq < 0) return undefined;
	const key = repairKey(line.slice(0, eq), repairs);
	return key === undefined ? undefined : `${key}=${line.slice(eq + 1)}`;
}

/**
 * Stores one INI line and returns the line as read. Defects are repaired and noted in `repairs`; a
 * defect that cannot be repaired throws `Unsatisfiable`, and the caller skips the line.
 */
function applyLine(
	root: Map<string, MakeNode>,
	ctx: Ctx,
	line: string,
	number: number,
	repairs: string[]
): string {
	let text = line;
	let match = LINE.exec(text);
	if (match === null) {
		const fixed = repairLine(line, repairs);
		match = fixed === undefined ? null : LINE.exec(fixed);
		if (fixed !== undefined) text = fixed;
	}
	if (match === null) throw malformed(ctx.file, number, 'expected key = value');
	const rest = match[3] as string;
	let value = readValue(rest);
	if (value === undefined) throw malformed(ctx.file, number, 'unterminated quoted value');
	if (!/^["']/.test(rest.trim())) {
		const stripped = value.replace(/\s*[;#]+$/, '');
		if (stripped !== value && stripped !== '') {
			value = stripped;
			repairs.push('removed a stray comment marker after the value');
		}
	}
	const brackets = [...(match[2] as string).matchAll(BRACKET)].map((m) => m[1] as string);
	const append = brackets.length > 0 && brackets[brackets.length - 1] === '';
	const inner = append ? brackets.slice(0, -1) : brackets;
	if (inner.some((key) => key === '')) {
		throw malformed(ctx.file, number, 'an empty [] is only allowed at the end of a key');
	}
	const name = match[1] as string;
	const path = name + inner.map((key) => `[${key}]`).join('') + (append ? '[]' : '');
	assign(root, [name, ...inner], append, value, {
		file: ctx.file,
		line: number,
		path,
		lines: ctx.lines
	});
	return repairs.length > 0 ? `${path} = ${value}` : text;
}

/**
 * Reads INI-style make text (`projects[name][version] = 1.0`) into a node tree. A line that cannot be
 * read is skipped with a warning. A file in which no line can be read throws `Unsatisfiable`.
 */
function treeOfIni(text: string, ctx: Ctx): Map<string, MakeNode> {
	const root = new Map<string, MakeNode>();
	let content = 0;
	let applied = 0;
	ctx.source = text.split(/\r?\n/).map((raw) => raw.trim());
	ctx.source.forEach((line, index) => {
		if (line === '' || line.startsWith(';')) return;
		content += 1;
		const number = index + 1;
		const repairs: string[] = [];
		try {
			const shown = applyLine(root, ctx, line, number, repairs);
			applied += 1;
			if (repairs.length > 0) {
				ctx.warnings.push({
					file: ctx.file,
					line: number,
					text: line,
					action: 'repaired',
					repaired: shown,
					reason: repairs.join('; ')
				});
			}
		} catch (error) {
			if (!isBuildsmithError(error)) throw error;
			ctx.warnings.push({
				file: ctx.file,
				line: number,
				text: line,
				action: 'skipped',
				reason: error.message
			});
		}
	});
	if (content > 0 && applied === 0) {
		throw new BuildsmithError('Unsatisfiable', `${ctx.file} has no line the reader can use`, {
			stage: 'inspect',
			remedy: 'write the file as key = value lines',
			detail: { file: ctx.file, skipped: ctx.warnings.length }
		});
	}
	return root;
}

/** Converts a value from a YAML parser into the node shape. Nulls stay null. */
export function treeOfYaml(value: unknown): MakeNode {
	if (value === null || value === undefined || value === '~') return null;
	if (Array.isArray(value)) return value.map((item) => treeOfYaml(item));
	if (typeof value === 'object') {
		return new Map(
			Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, treeOfYaml(v)])
		);
	}
	return String(value);
}

/** Lists line numbers as `1`, `1 and 2`, or `1, 2 and 3`. */
function listed(lines: number[]): string {
	const last = lines[lines.length - 1];
	const head = lines.slice(0, -1);
	return head.length === 0 ? `${last}` : `${head.join(', ')} and ${last}`;
}

function scalar(ctx: Ctx, node: MakeNode | undefined, path: string): string | undefined {
	if (node === undefined || node === null) return undefined;
	if (typeof node === 'string') return node;
	const lines = ctx.lines.get(path) ?? [];
	const kept = Array.isArray(node) ? node[node.length - 1] : undefined;
	if (typeof kept === 'string' && lines.length > 1) {
		const first = lines[0] as number;
		const last = lines[lines.length - 1] as number;
		ctx.warnings.push({
			file: ctx.file,
			line: first,
			text: ctx.source[first - 1] ?? '',
			action: 'repaired',
			repaired: `${path} = ${kept}`,
			reason: `set on lines ${listed(lines)} with different values; line ${last} wins`
		});
		return kept;
	}
	const where = lines.map((line) => `${ctx.file}:${line}`).join(' and ') || ctx.file;
	throw new BuildsmithError('UnsupportedFeature', `${where} ${path} has more than one value`, {
		stage: 'inspect',
		remedy: `keep one value for ${path}`,
		detail: { file: ctx.file, path, lines }
	});
}

function table(ctx: Ctx, node: MakeNode | undefined, path: string): Map<string, MakeNode> {
	if (node === undefined || node === null) return new Map();
	if (node instanceof Map) return node;
	throw refuse(ctx, path, `${path} must be a table`, `write ${path} with keys`);
}

function stringsOf(ctx: Ctx, node: MakeNode | undefined, path: string): string[] {
	if (node === undefined || node === null) return [];
	if (typeof node === 'string') return [node];
	if (Array.isArray(node)) {
		return node.map((item) => {
			if (typeof item === 'string') return item;
			throw refuse(ctx, path, `${path} must be a list of values`, `write ${path} as strings`);
		});
	}
	throw refuse(ctx, path, `${path} must be a list`, `write ${path} as a list`);
}

/** The first line that sets `path` or a key below it, or undefined when the file has no lines. */
function firstLine(ctx: Ctx, path: string): number | undefined {
	let first: number | undefined;
	for (const [key, lines] of ctx.lines) {
		if (key !== path && !key.startsWith(`${path}[`)) continue;
		const line = lines[0];
		if (line !== undefined && (first === undefined || line < first)) first = line;
	}
	return first;
}

/** Records one patch the reader leaves out, naming its line and why. */
function skipPatch(ctx: Ctx, path: string, reason: string): void {
	const line = firstLine(ctx, path);
	ctx.warnings.push({
		file: ctx.file,
		line,
		text: line === undefined ? path : (ctx.source[line - 1] ?? path),
		action: 'skipped',
		reason
	});
}

/** The line field for a patch, left out when the file has no line for it. */
function lineAt(line: number | undefined): { line?: number } {
	return line === undefined ? {} : { line };
}

/** Reads the patch option. A nested patch is skipped with a warning; the rest are kept with their lines. */
function patchesOf(ctx: Ctx, node: MakeNode | undefined, base: string): MakePatch[] {
	const path = `${base}[patch]`;
	if (node === undefined || node === null) return [];
	if (typeof node === 'string') return [{ url: node, ...lineAt(firstLine(ctx, path)) }];
	const patches: MakePatch[] = [];
	if (Array.isArray(node)) {
		const lines = ctx.lines.get(`${path}[]`) ?? [];
		node.forEach((item, index) => {
			if (typeof item === 'string') patches.push({ url: item, ...lineAt(lines[index]) });
			else skipPatch(ctx, `${path}[]`, 'a patch list item is not a plain URL; it is skipped');
		});
		return patches;
	}
	for (const [key, value] of node) {
		const at = `${path}[${key}]`;
		if (typeof value === 'string') {
			patches.push({ key, url: value, ...lineAt(firstLine(ctx, at)) });
		} else {
			skipPatch(
				ctx,
				at,
				`patch ${key} uses a nested form (such as an md5 field); only a plain URL is read, so it is skipped`
			);
		}
	}
	return patches;
}

function downloadOf(ctx: Ctx, node: MakeNode | undefined, base: string, unhandled: string[]) {
	if (node === undefined || node === null) return undefined;
	const path = `${base}[download]`;
	const block = table(ctx, node, path);
	const download: MakeDownload = {};
	for (const [key, value] of block) {
		if (DOWNLOAD_FIELDS.includes(key)) {
			download[key as keyof MakeDownload] = scalar(ctx, value, `${path}[${key}]`);
		} else {
			unhandled.push(`download[${key}]`);
		}
	}
	return download;
}

function entryOf(
	ctx: Ctx,
	name: string,
	value: MakeNode | undefined,
	kind: string
): MakeEntry | null {
	const base = `${kind}[${name}]`;
	if (value === null) return null;
	const line = firstLine(ctx, base);
	if (typeof value === 'string') {
		return { name, file: ctx.file, line, patches: [], unhandled: [], version: value };
	}
	const options = table(ctx, value, base);
	const entry: MakeEntry = { name, file: ctx.file, line, patches: [], unhandled: [] };
	for (const [key, node] of options) {
		if (ENTRY_OPTIONS.includes(key)) {
			const field = key === 'directory_name' ? 'directoryName' : key;
			const text = scalar(ctx, node, `${base}[${key}]`);
			(entry as unknown as Record<string, string | undefined>)[field] = text;
		} else if (key === 'download') {
			entry.download = downloadOf(ctx, node, base, entry.unhandled);
		} else if (key === 'patch') {
			entry.patches = patchesOf(ctx, node, base);
		} else {
			entry.unhandled.push(key);
		}
	}
	return entry;
}

function entriesOf(
	ctx: Ctx,
	node: MakeNode | undefined,
	kind: string
): Map<string, MakeEntry | null> {
	const out = new Map<string, MakeEntry | null>();
	if (node === undefined || node === null) return out;
	if (Array.isArray(node)) {
		for (const name of stringsOf(ctx, node, kind))
			out.set(name, entryOf(ctx, name, undefined, kind));
		return out;
	}
	if (typeof node === 'string') {
		throw refuse(ctx, kind, `${kind} must be a table`, `write ${kind} with names`);
	}
	for (const [name, value] of node) out.set(name, entryOf(ctx, name, value, kind));
	return out;
}

function defaultsOf(ctx: Ctx, node: MakeNode | undefined, kind: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of table(ctx, node, `defaults[${kind}]`)) {
		const text = scalar(ctx, value, `defaults[${kind}][${key}]`);
		if (text !== undefined) out[key] = text;
	}
	return out;
}

/** Builds a typed make file from a node tree. Shared by the INI and YAML readers. */
function makeFileOf(tree: Map<string, MakeNode>, ctx: Ctx, format: MakeFormat): MakeFile {
	const defaults = table(ctx, tree.get('defaults'), 'defaults');
	const api = scalar(ctx, tree.get('api'), 'api');
	if (api !== undefined && api !== '2') {
		const line = firstLine(ctx, 'api');
		ctx.warnings.push({
			file: ctx.file,
			line,
			text: line === undefined ? `api = ${api}` : (ctx.source[line - 1] ?? ''),
			action: 'kept',
			reason: `api ${api} is read with the api 2 rules`
		});
	}
	const file: Omit<MakeFile, 'warnings'> = {
		file: ctx.file,
		format,
		api,
		core: scalar(ctx, tree.get('core'), 'core'),
		includes: stringsOf(ctx, tree.get('includes'), 'includes'),
		defaults: {
			projects: defaultsOf(ctx, defaults.get('projects'), 'projects'),
			libraries: defaultsOf(ctx, defaults.get('libraries'), 'libraries')
		},
		projects: entriesOf(ctx, tree.get('projects'), 'projects'),
		libraries: entriesOf(ctx, tree.get('libraries'), 'libraries')
	};
	const warnings = [...ctx.warnings].sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
	return { ...file, warnings };
}

/**
 * Reads INI-style make text. An obvious typo is repaired and recorded in `warnings`, and a line that
 * cannot be read is skipped and recorded. A repeated option with different values keeps the last one
 * and records both lines. A file with no readable line throws `Unsatisfiable`, and a nested patch
 * form throws `UnsupportedFeature`.
 */
export function parseMakeIni(text: string, file: string): MakeFile {
	const ctx: Ctx = { file, lines: new Map(), source: [], warnings: [] };
	return makeFileOf(treeOfIni(text, ctx), ctx, 'ini');
}

/**
 * Reads an already-parsed YAML make document. Pass the output of any YAML parser; the messages name
 * the file without a line number, because a parsed value carries none.
 */
export function parseMakeYaml(value: unknown, file: string): MakeFile {
	const tree = treeOfYaml(value);
	if (!(tree instanceof Map)) {
		throw new BuildsmithError('UnsupportedFeature', `${file} is not a make mapping`, {
			stage: 'inspect',
			remedy: 'write the make file as a YAML mapping'
		});
	}
	return makeFileOf(tree, { file, lines: new Map(), source: [], warnings: [] }, 'yaml');
}
