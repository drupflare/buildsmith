import type { BuildEvent, Digest, Host, TreeEntry } from '../core/types';
import { readBytes } from '../storage/cas';
import { assertSafePath } from '../storage/manifest';
import { buildVite } from '../vite/build';
import { readViteConfig } from '../vite/config';
import type {
	BuildConfig,
	Bundler,
	CssTransformer,
	IsolateStep,
	ReadFile,
	ReadViteConfigOptions,
	TailwindCompiler,
	ViteProject
} from '../vite/types';

type Op = '&&' | ';' | null;
type Env = Record<string, string>;
type Status = 'ok' | 'failed' | 'unknown';

/** A path argument. `glob` is set when the shell or the tool would expand it. */
export interface ScriptPath {
	/** Relative to the project directory, without a trailing slash. */
	path: string;
	glob: boolean;
	/** The argument ended in a slash. */
	dir: boolean;
}

export interface ViteCommand {
	tool: 'vite';
	config?: string;
	mode?: string;
	base?: string;
	outDir?: string;
}

export type ScriptCommand =
	| ViteCommand
	| { tool: 'rm'; paths: ScriptPath[]; recursive: boolean; force: boolean }
	| { tool: 'rimraf'; paths: ScriptPath[] }
	| { tool: 'mkdir'; paths: ScriptPath[]; parents: boolean }
	| { tool: 'cp'; sources: ScriptPath[]; dest: ScriptPath; recursive: boolean }
	| { tool: 'cpy'; patterns: ScriptPath[]; dest: ScriptPath; flat: boolean }
	| { tool: 'mv'; sources: ScriptPath[]; dest: ScriptPath };

/** One step of a planned script. `op` is the operator before it; null when it runs with its group. */
export type PlanNode =
	| { kind: 'task'; op: Op; text: string; env: Env; command: ScriptCommand }
	| { kind: 'refused'; op: Op; text: string; why: string }
	| { kind: 'script'; op: Op; name: string; env: Env; items: PlanNode[] };

export interface BuildScriptPlan {
	name: string;
	root: PlanNode;
}

export interface ScriptTaskResult {
	text: string;
	status: 'ok' | 'failed' | 'unsupported' | 'skipped';
	why?: string;
	warnings: string[];
}

export interface BuildScriptResult {
	status: Status;
	tasks: ScriptTaskResult[];
	/** Tree paths, in the order the tree sorts them. */
	changed: { added: string[]; replaced: string[]; removed: string[] };
	entries: TreeEntry[];
}

export interface RunBuildScriptOptions {
	/** The package.json `scripts` object. */
	scripts: Record<string, string>;
	/** The script to run. Default `build`. */
	name?: string;
	/** The tree and the project directory inside it, which the script's paths are relative to. */
	project: { entries: readonly TreeEntry[]; read: ReadFile; dir?: string };
	host: Pick<Host, 'blobs'>;
	bundler: Bundler;
	tailwind?: TailwindCompiler;
	css?: CssTransformer;
	isolate?: Pick<IsolateStep, 'loader' | 'compatibilityDate'>;
	parse: ReadViteConfigOptions['parse'];
	/** Environment the script starts with. Default empty. */
	env?: Record<string, string>;
	onEvent?: (event: BuildEvent) => void;
	signal?: AbortSignal;
}

const TASK = 'build-script';
const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;
const VITE_FLAGS = new Map([
	['--config', 'config'],
	['-c', 'config'],
	['--mode', 'mode'],
	['-m', 'mode'],
	['--base', 'base'],
	['--outDir', 'outDir']
]);
const PACKAGE_MANAGERS = new Set(['npm', 'yarn', 'pnpm', 'bun']);

class Refusal extends Error {}

function refuse(why: string): never {
	throw new Refusal(why);
}

type Source = { tree: string } | { blob: Digest };
interface Node {
	entry: TreeEntry;
	source: Source;
}

interface Word {
	value: string;
	/** An unquoted `*` or `?`. */
	glob: boolean;
	quoted: boolean;
}

interface Segment {
	op: '&&' | ';' | null;
	text: string;
	words: Word[];
	/** The first construct the shell would interpret and this runner does not, such as `|`. */
	syntax: string | null;
}

/** Splits a script on `&&`, `;` and newlines, outside quotes, and records shell syntax it cannot run. */
function segmentsOf(source: string): Segment[] {
	const out: Segment[] = [];
	const cur: {
		op: Segment['op'];
		start: number;
		words: Word[];
		word: Word | null;
		syntax: string | null;
	} = {
		op: null,
		start: 0,
		words: [],
		word: null,
		syntax: null
	};
	let quote: '"' | "'" | null = null;

	const endWord = () => {
		if (cur.word) cur.words.push(cur.word);
		cur.word = null;
	};
	const add = (ch: string, glob = false) => {
		cur.word ??= { value: '', glob: false, quoted: false };
		cur.word.value += ch;
		if (glob) cur.word.glob = true;
	};
	const mark = (what: string) => {
		cur.syntax ??= what;
	};
	const cut = (end: number, next: '&&' | ';', width: number) => {
		endWord();
		out.push({
			op: cur.op,
			text: source.slice(cur.start, end).trim(),
			words: cur.words,
			syntax: cur.syntax
		});
		cur.words = [];
		cur.syntax = null;
		cur.op = next;
		cur.start = end + width;
	};

	for (let i = 0; i < source.length; i++) {
		const ch = source[i]!;
		if (quote === "'") {
			if (ch === "'") quote = null;
			else add(ch);
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			else if (ch === '$' || ch === '`' || ch === '\\') mark(ch);
			else add(ch);
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			cur.word ??= { value: '', glob: false, quoted: false };
			cur.word.quoted = true;
		} else if (ch === ' ' || ch === '\t' || ch === '\r') {
			endWord();
		} else if (ch === '\n' || ch === ';') {
			cut(i, ';', 1);
		} else if (ch === '&') {
			if (source[i + 1] === '&') {
				cut(i, '&&', 2);
				i++;
			} else mark('&');
		} else if (ch === '|') {
			if (source[i + 1] === '|') {
				mark('||');
				i++;
			} else mark('|');
		} else if ('<>()`${}\\#[~'.includes(ch)) {
			mark(ch);
		} else if (ch === '*' || ch === '?') {
			add(ch, true);
		} else {
			add(ch);
		}
	}
	if (quote) mark('unterminated quote');
	endWord();
	out.push({
		op: cur.op,
		text: source.slice(cur.start).trim(),
		words: cur.words,
		syntax: cur.syntax
	});
	return out;
}

interface PathRules {
	/** The tool expands `*` and `?` itself. */
	globs: boolean;
	/** The tool expands `**`. */
	globstar: boolean;
}

function pathOf(value: string, glob: boolean, rules: PathRules): ScriptPath {
	const dir = value.length > 1 && value.endsWith('/');
	const path = dir ? value.replace(/\/+$/, '') : value;
	if (path === '') refuse('empty path');
	if (path.startsWith('/')) refuse(`absolute path ${value} is not run`);
	try {
		assertSafePath(path);
	} catch (error) {
		refuse(`${value}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (path.split('/').some((segment) => segment.toLowerCase() === '.git'))
		refuse(`${value} is inside .git`);
	if (path.includes('**')) {
		const segments = path.split('/');
		if (!rules.globstar || segments.some((s) => s.includes('**') && s !== '**')) {
			refuse(`** in ${value} is not modeled for this command`);
		}
		if (segments.at(-1) === '**') refuse(`${value} ends in ** and is not modeled`);
	}
	if (glob && !rules.globs) refuse(`glob ${value} is not modeled for this command`);
	return { path, glob, dir };
}

/** Which flags a tool takes: short letters, and long names mapped to the letter or word they set. */
function flagsOf(args: Word[], short: string, long: Map<string, string>) {
	const flags = new Set<string>();
	const operands: Word[] = [];
	let ended = false;
	for (const word of args) {
		const v = word.value;
		if (!ended && v === '--') {
			ended = true;
		} else if (!ended && v.startsWith('--')) {
			const mapped = long.get(v);
			if (!mapped) refuse(`flag ${v} is not modeled`);
			flags.add(mapped);
		} else if (!ended && v.length > 1 && v.startsWith('-')) {
			for (const letter of v.slice(1)) {
				if (!short.includes(letter)) refuse(`flag ${v} is not modeled`);
				flags.add(letter);
			}
		} else {
			operands.push(word);
		}
	}
	return { flags, operands };
}

function viteCommand(args: Word[]): ViteCommand {
	if (args[0]?.value !== 'build' || args[0].glob) refuse('only `vite build` is modeled');
	const command: ViteCommand = { tool: 'vite' };
	const none: PathRules = { globs: false, globstar: false };
	for (let k = 1; k < args.length; k++) {
		const raw = args[k]!.value;
		const eq = raw.indexOf('=');
		const flag = eq >= 0 ? raw.slice(0, eq) : raw;
		const field = VITE_FLAGS.get(flag);
		if (!field) refuse(`vite build ${flag} is not modeled`);
		let value: string;
		if (eq >= 0) {
			value = raw.slice(eq + 1);
		} else {
			const next = args[++k];
			if (!next) refuse(`${flag} needs a value`);
			value = next.value;
		}
		if (field === 'config') command.config = pathOf(value, false, none).path;
		else if (field === 'outDir') command.outDir = pathOf(value, false, none).path;
		else if (field === 'mode') command.mode = value;
		else command.base = value;
	}
	return command;
}

/** A command or a script reference, read from one segment's words. */
type Parsed =
	| { kind: 'task'; env: Env; command: ScriptCommand }
	| { kind: 'ref'; manager: string; name: string; env: Env };

function parseWords(words: Word[]): Parsed {
	const env: Env = {};
	let i = 0;
	const assignments = () => {
		for (; i < words.length; i++) {
			const word = words[i]!;
			const match = word.quoted || word.glob ? null : ASSIGN.exec(word.value);
			if (!match) return;
			env[match[1]!] = match[2]!;
		}
	};
	assignments();
	const wrapper = words[i];
	if (wrapper && !wrapper.quoted && wrapper.value === 'cross-env') {
		i++;
		if (words[i]?.value.startsWith('-')) refuse('cross-env flags are not modeled');
		assignments();
	}
	const program = words[i];
	if (!program)
		refuse(
			Object.keys(env).length ? 'environment assignments without a command' : 'empty command'
		);
	if (program.glob) refuse('a glob as the command is not modeled');
	const args = words.slice(i + 1);
	const name = program.value;

	if (PACKAGE_MANAGERS.has(name)) {
		if (args.length !== 2 || args[0]!.value !== 'run' || args[1]!.value.startsWith('-')) {
			refuse(`only \`${name} run <script>\` is modeled`);
		}
		return { kind: 'ref', manager: name, name: args[1]!.value, env };
	}
	if (name === 'vite') return { kind: 'task', env, command: viteCommand(args) };

	switch (name) {
		case 'rm': {
			const { flags, operands } = flagsOf(
				args,
				'rRf',
				new Map([
					['--recursive', 'r'],
					['--force', 'f']
				])
			);
			if (operands.length === 0) refuse('rm needs a path');
			const paths = operands.map((w) =>
				pathOf(w.value, w.glob, { globs: true, globstar: false })
			);
			return {
				kind: 'task',
				env,
				command: {
					tool: 'rm',
					paths,
					recursive: flags.has('r') || flags.has('R'),
					force: flags.has('f')
				}
			};
		}
		case 'rimraf': {
			const { operands } = flagsOf(args, '', new Map());
			if (operands.length === 0) refuse('rimraf needs a path');
			const paths = operands.map((w) =>
				pathOf(w.value, /[*?]/.test(w.value), { globs: true, globstar: true })
			);
			return { kind: 'task', env, command: { tool: 'rimraf', paths } };
		}
		case 'mkdir': {
			const { flags, operands } = flagsOf(args, 'p', new Map([['--parents', 'p']]));
			if (operands.length === 0) refuse('mkdir needs a path');
			const paths = operands.map((w) =>
				pathOf(w.value, w.glob, { globs: false, globstar: false })
			);
			return {
				kind: 'task',
				env,
				command: { tool: 'mkdir', paths, parents: flags.has('p') }
			};
		}
		case 'cp': {
			const { flags, operands } = flagsOf(
				args,
				'rRaf',
				new Map([
					['--recursive', 'r'],
					['--force', 'f']
				])
			);
			if (operands.length < 2) refuse('cp needs a source and a destination');
			const last = operands[operands.length - 1]!;
			const sources = operands
				.slice(0, -1)
				.map((w) => pathOf(w.value, w.glob, { globs: true, globstar: false }));
			const dest = pathOf(last.value, last.glob, { globs: false, globstar: false });
			return {
				kind: 'task',
				env,
				command: {
					tool: 'cp',
					sources,
					dest,
					recursive: flags.has('r') || flags.has('R') || flags.has('a')
				}
			};
		}
		case 'cpy': {
			const { flags, operands } = flagsOf(args, '', new Map([['--flat', 'flat']]));
			if (operands.length < 2) refuse('cpy needs a pattern and a destination');
			const last = operands[operands.length - 1]!;
			const patterns = operands
				.slice(0, -1)
				.map((w) => pathOf(w.value, /[*?]/.test(w.value), { globs: true, globstar: true }));
			const dest = pathOf(last.value, last.glob, { globs: false, globstar: false });
			return {
				kind: 'task',
				env,
				command: { tool: 'cpy', patterns, dest, flat: flags.has('flat') }
			};
		}
		case 'mv': {
			const { operands } = flagsOf(args, 'f', new Map([['--force', 'f']]));
			if (operands.length < 2) refuse('mv needs a source and a destination');
			const last = operands[operands.length - 1]!;
			const sources = operands
				.slice(0, -1)
				.map((w) => pathOf(w.value, w.glob, { globs: true, globstar: false }));
			const dest = pathOf(last.value, last.glob, { globs: false, globstar: false });
			return { kind: 'task', env, command: { tool: 'mv', sources, dest } };
		}
		default:
			refuse(`unknown tool ${name}`);
	}
}

/**
 * Plans a package script the way `npm run <name>` reads it: the `pre` and `post` hooks wrap it, and
 * `npm|yarn|pnpm|bun run <script>` references expand in place. Nothing runs here.
 */
export function planBuildScript(scripts: Record<string, string>, name = 'build'): BuildScriptPlan {
	return { name, root: scriptNode(scripts, name, 'npm', [], null, {}) };
}

function scriptNode(
	scripts: Record<string, string>,
	name: string,
	manager: string,
	stack: string[],
	op: Op,
	env: Env
): PlanNode {
	const text = `${manager} run ${name}`;
	if (!Object.hasOwn(scripts, name))
		return { kind: 'refused', op, text, why: `no script named ${name}` };
	if (stack.includes(name)) {
		return { kind: 'refused', op, text, why: `script cycle ${[...stack, name].join(' -> ')}` };
	}
	const pre = `pre${name}`;
	const post = `post${name}`;
	const hasPre = Object.hasOwn(scripts, pre);
	const hasPost = Object.hasOwn(scripts, post);
	if ((hasPre || hasPost) && manager !== 'npm') {
		return {
			kind: 'refused',
			op,
			text,
			why: `${manager} run does not model pre and post hooks`
		};
	}
	const inner = [...stack, name];
	const items: PlanNode[] = [];
	if (hasPre) items.push(scriptNode(scripts, pre, 'npm', inner, null, {}));
	items.push({
		kind: 'script',
		op: hasPre ? '&&' : null,
		name,
		env: {},
		items: bodyOf(scripts, scripts[name]!, inner)
	});
	if (hasPost) items.push(scriptNode(scripts, post, 'npm', inner, '&&', {}));
	return { kind: 'script', op, name, env, items };
}

function bodyOf(scripts: Record<string, string>, text: string, stack: string[]): PlanNode[] {
	const items: PlanNode[] = [];
	for (const seg of segmentsOf(text)) {
		if (seg.words.length === 0 && seg.syntax === null) {
			if (seg.op === '&&')
				items.push({
					kind: 'refused',
					op: seg.op,
					text: seg.text,
					why: 'empty command after &&'
				});
			continue;
		}
		if (seg.syntax !== null) {
			items.push({
				kind: 'refused',
				op: seg.op,
				text: seg.text,
				why: `shell syntax ${seg.syntax} is not run`
			});
			continue;
		}
		try {
			const parsed = parseWords(seg.words);
			if (parsed.kind === 'ref') {
				items.push(
					scriptNode(scripts, parsed.name, parsed.manager, stack, seg.op, parsed.env)
				);
			} else {
				items.push({
					kind: 'task',
					op: seg.op,
					text: seg.text,
					env: parsed.env,
					command: parsed.command
				});
			}
		} catch (error) {
			if (!(error instanceof Refusal)) throw error;
			items.push({ kind: 'refused', op: seg.op, text: seg.text, why: error.message });
		}
	}
	return items;
}

/** Translates a glob with `*`, `?` and whole-segment `**` into a regex over one relative path. */
function globRegExp(pattern: string): RegExp {
	const segments = pattern.split('/');
	let source = '';
	segments.forEach((segment, i) => {
		const last = i === segments.length - 1;
		if (segment === '**') {
			source += '(?:(?!\\.)[^/]+/)*';
			return;
		}
		const lead = /^[*?]/.test(segment) ? '(?!\\.)' : '';
		const body = [...segment]
			.map((ch) =>
				ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
			)
			.join('');
		source += lead + body + (last ? '' : '/');
	});
	return new RegExp(`^${source}$`);
}

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);

class ScriptFailure extends Error {}

/**
 * Runs a package script's planned commands as Buildsmith tasks: `vite build` through the Vite reader
 * and bundler, and the file commands over the tree. Nothing is executed as a shell command.
 *
 * A command that fails or is unsupported ends its `&&` chain; the `;` commands after it still run. A
 * file command that fails changes nothing, where sh might have done part of the work before it failed.
 */
export async function runBuildScript(options: RunBuildScriptOptions): Promise<BuildScriptResult> {
	const plan = planBuildScript(options.scripts, options.name ?? 'build');
	const dir = options.project.dir ?? '';
	const files = new Map<string, Node>();
	for (const entry of options.project.entries)
		files.set(entry.path, { entry, source: { tree: entry.path } });
	const initial = new Set(files.keys());
	const dirs = new Set<string>();
	const touched = new Set<string>();
	const tasks: ScriptTaskResult[] = [];
	let eventSeq = 0;
	const emit = (severity: BuildEvent['severity'], message: string) =>
		options.onEvent?.({ seq: ++eventSeq, task: TASK, stage: 'execute', severity, message });

	const full = (rel: string) => (dir ? `${dir}/${rel}` : rel);
	const rel = (key: string) => (dir ? key.slice(dir.length + 1) : key);
	const inScope = (key: string) => !dir || key.startsWith(`${dir}/`);
	const under = (node: string, key: string) => key === node || key.startsWith(`${node}/`);
	const isDir = (node: string) =>
		dirs.has(node) || [...files.keys()].some((key) => key.startsWith(`${node}/`));
	const exists = (node: string) => files.has(node) || isDir(node);

	/** Tree paths a pattern names: files and directories, or files only for `filesOnly`. */
	const candidates = (pattern: ScriptPath, filesOnly: boolean): string[] => {
		const re = globRegExp(pattern.path);
		const seen = new Set<string>();
		const consider = (key: string) => {
			if (!inScope(key)) return;
			const parts = rel(key).split('/');
			for (let n = 1; n <= parts.length; n++) {
				if (filesOnly && n < parts.length) continue;
				const prefix = parts.slice(0, n).join('/');
				if (re.test(prefix)) seen.add(full(prefix));
			}
		};
		for (const key of files.keys()) consider(key);
		if (!filesOnly) for (const d of dirs) consider(d);
		return [...seen].sort();
	};

	const resolve = (p: ScriptPath): string[] => {
		if (p.glob) return candidates(p, false);
		return exists(full(p.path)) ? [full(p.path)] : [];
	};

	const removeNode = (node: string) => {
		for (const key of [...files.keys()]) {
			if (under(node, key)) {
				files.delete(key);
				touched.add(key);
			}
		}
		for (const d of [...dirs]) if (under(node, d)) dirs.delete(d);
	};

	const rm = (command: { paths: ScriptPath[]; recursive: boolean; force: boolean }) => {
		const targets: string[] = [];
		for (const p of command.paths) {
			const found = resolve(p);
			if (found.length === 0) {
				if (command.force) continue;
				throw new ScriptFailure(`${p.path}: no such file or directory`);
			}
			for (const node of found) {
				if (isDir(node) && !command.recursive)
					throw new ScriptFailure(`${p.path}: is a directory`);
				targets.push(node);
			}
		}
		for (const node of targets) removeNode(node);
	};

	const mkdir = (command: { paths: ScriptPath[]; parents: boolean }, warnings: string[]) => {
		for (const p of command.paths) {
			const parts = p.path.split('/');
			const node = full(p.path);
			if (files.has(node) || (isDir(node) && !command.parents))
				throw new ScriptFailure(`${p.path}: file exists`);
			if (
				!command.parents &&
				parts.length > 1 &&
				!isDir(full(parts.slice(0, -1).join('/')))
			) {
				throw new ScriptFailure(`${p.path}: no such file or directory`);
			}
			for (let n = 1; n <= parts.length; n++) {
				const ancestor = parts.slice(0, n).join('/');
				if (files.has(full(ancestor)))
					throw new ScriptFailure(`${ancestor}: not a directory`);
			}
			for (let n = 1; n <= parts.length; n++) dirs.add(full(parts.slice(0, n).join('/')));
		}
		warnings.push(
			'a tree holds files only, so mkdir records no entry; directories exist while the run does'
		);
	};

	/** Refuses a write whose parent is a file or a link: a materialized tree would follow the link. */
	const assertUnderDirs = (to: string) => {
		const parts = to.split('/');
		for (let n = 1; n < parts.length; n++) {
			const parent = parts.slice(0, n).join('/');
			if (files.has(parent)) throw new ScriptFailure(`${rel(parent)}: not a directory`);
		}
	};
	// a relative link means something else at another depth, and could then leave the tree
	const assertPlain = (from: string, entry: TreeEntry) => {
		if (entry.mode === '120000')
			throw new ScriptFailure(`${rel(from)}: copying or moving a symlink is not supported`);
	};

	/** Copies or moves whole sources into a destination. Every source is checked before any changes. */
	const transfer = (
		sources: ScriptPath[],
		destPath: ScriptPath,
		recursive: boolean,
		move: boolean
	) => {
		const found: string[] = [];
		for (const s of sources) {
			const matched = resolve(s);
			if (matched.length === 0)
				throw new ScriptFailure(`${s.path}: no such file or directory`);
			found.push(...matched);
		}
		const dest = full(destPath.path);
		if (destPath.dir && !isDir(dest))
			throw new ScriptFailure(`${destPath.path}: no such directory`);
		const intoDir = isDir(dest);
		if (found.length > 1 && !intoDir)
			throw new ScriptFailure(`${destPath.path}: target is not a directory`);

		const moves: { to: string; node: Node }[] = [];
		const dirMoves: string[] = [];
		for (const src of found) {
			const srcIsDir = isDir(src);
			if (srcIsDir && !recursive) throw new ScriptFailure(`${rel(src)}: omitting directory`);
			const target = intoDir ? `${dest}/${basename(src)}` : dest;
			if (target === src || target.startsWith(`${src}/`)) {
				throw new ScriptFailure(`${rel(src)} cannot be copied or moved into itself`);
			}
			if (srcIsDir && files.has(target)) {
				throw new ScriptFailure(`${rel(target)}: cannot overwrite a file with a directory`);
			}
			for (const key of files.keys()) {
				const node = files.get(key)!;
				if (under(src, key)) moves.push({ to: target + key.slice(src.length), node });
			}
			for (const d of dirs) if (under(src, d)) dirMoves.push(target + d.slice(src.length));
		}
		for (const m of moves) {
			assertPlain(m.node.entry.path, m.node.entry);
			assertUnderDirs(m.to);
		}
		if (move) for (const src of found) removeNode(src);
		for (const m of moves) {
			files.set(m.to, { entry: { ...m.node.entry, path: m.to }, source: m.node.source });
			touched.add(m.to);
		}
		for (const to of dirMoves) dirs.add(to);
	};

	const copyPatterns = (command: { patterns: ScriptPath[]; dest: ScriptPath; flat: boolean }) => {
		const dest = full(command.dest.path);
		const pairs: [string, string][] = [];
		for (const p of command.patterns) {
			const segments = p.path.split('/');
			if (!p.glob) {
				const node = full(p.path);
				if (!files.has(node)) throw new ScriptFailure(`${p.path}: no such file`);
				pairs.push([node, `${dest}/${basename(p.path)}`]);
				continue;
			}
			const re = globRegExp(p.path);
			const base = segments
				.slice(
					0,
					segments.findIndex((s) => /[*?]/.test(s))
				)
				.join('/');
			const matched = [...files.keys()]
				.filter((key) => inScope(key) && re.test(rel(key)))
				.sort();
			if (matched.length === 0) throw new ScriptFailure(`${p.path}: no files matched`);
			for (const key of matched) {
				const r = rel(key);
				const below = base && r.startsWith(`${base}/`) ? r.slice(base.length + 1) : r;
				pairs.push([key, `${dest}/${command.flat ? basename(r) : below}`]);
			}
		}
		for (const [from, to] of pairs) {
			assertPlain(from, files.get(from)!.entry);
			assertUnderDirs(to);
		}
		for (const [from, to] of pairs) {
			const node = files.get(from)!;
			files.set(to, { entry: { ...node.entry, path: to }, source: node.source });
			touched.add(to);
		}
	};

	const readCurrent = async (path: string): Promise<Uint8Array | null> => {
		const node = files.get(path);
		if (!node) return null;
		return 'tree' in node.source
			? options.project.read(node.source.tree)
			: readBytes(options.host.blobs, node.source.blob);
	};

	const vite = async (command: ViteCommand, env: Env, warnings: string[]) => {
		const view: ViteProject = {
			entries: [...files.values()].map((n) => n.entry),
			dir,
			read: readCurrent
		};
		const config: BuildConfig = await readViteConfig({
			project: view,
			env,
			mode: command.mode ?? 'production',
			parse: options.parse,
			...(command.config !== undefined ? { file: command.config } : {})
		});
		if (command.base !== undefined) config.base = command.base;
		if (command.outDir !== undefined) config.outDir = command.outDir;

		const result = await buildVite({
			project: view,
			config,
			host: options.host,
			bundler: options.bundler,
			...(options.tailwind ? { tailwind: options.tailwind } : {}),
			...(options.css ? { css: options.css } : {}),
			...(options.isolate ? { isolate: { ...options.isolate, env } } : {}),
			...(options.onEvent ? { onEvent: options.onEvent } : {}),
			...(options.signal ? { signal: options.signal } : {})
		});

		const clean = (p: string) => p.replace(/^\.\/+|\/+$/g, '');
		const out = clean(config.outDir);
		const root = [dir, clean(config.root)].filter(Boolean).join('/');
		const outInside = out !== '' && !out.startsWith('/') && !out.split('/').includes('..');
		if (outInside) {
			const outFull = [root, out].filter(Boolean).join('/');
			for (const key of [...files.keys()]) {
				if (key.startsWith(`${outFull}/`) && !key.split('/').includes('.git')) {
					files.delete(key);
					touched.add(key);
				}
			}
		}
		for (const file of result.files) {
			if (!file.digest) throw new ScriptFailure(`${file.path}: no digest from the build`);
			if (file.path.split('/').some((s) => s.toLowerCase() === '.git')) {
				throw new ScriptFailure(`${file.path} is inside .git`);
			}
			assertUnderDirs(file.path);
			files.set(file.path, { entry: file, source: { blob: file.digest } });
			touched.add(file.path);
		}
		warnings.push(...result.warnings);
	};

	const runTask = async (
		node: Extract<PlanNode, { kind: 'task' }>,
		env: Env
	): Promise<Status> => {
		const warnings: string[] = [];
		options.signal?.throwIfAborted();
		emit('info', node.text);
		try {
			const command = node.command;
			switch (command.tool) {
				case 'vite':
					await vite(command, env, warnings);
					break;
				case 'rm':
					rm(command);
					break;
				case 'rimraf':
					rm({ paths: command.paths, recursive: true, force: true });
					break;
				case 'mkdir':
					mkdir(command, warnings);
					break;
				case 'cp':
					transfer(command.sources, command.dest, command.recursive, false);
					break;
				case 'mv':
					transfer(command.sources, command.dest, true, true);
					break;
				case 'cpy':
					copyPatterns(command);
					break;
			}
			tasks.push({ text: node.text, status: 'ok', warnings });
			return 'ok';
		} catch (error) {
			if (options.signal?.aborted) throw error;
			const message = error instanceof Error ? error.message : String(error);
			tasks.push({ text: node.text, status: 'failed', why: message, warnings });
			emit('error', message);
			return 'failed';
		}
	};

	const skip = (node: PlanNode, state: Status) => {
		if (node.kind === 'script') {
			for (const item of node.items) skip(item, state);
		} else if (node.kind === 'refused') {
			tasks.push({ text: node.text, status: 'unsupported', why: node.why, warnings: [] });
		} else {
			const why =
				state === 'unknown'
					? 'an earlier command in its && chain is unsupported'
					: 'an earlier command in its && chain failed';
			tasks.push({ text: node.text, status: 'skipped', why, warnings: [] });
		}
	};

	const run = async (node: PlanNode, env: Env): Promise<Status> => {
		if (node.kind === 'refused') {
			tasks.push({ text: node.text, status: 'unsupported', why: node.why, warnings: [] });
			return 'unknown';
		}
		if (node.kind === 'script') return seq(node.items, { ...env, ...node.env });
		return runTask(node, { ...env, ...node.env });
	};

	const seq = async (items: PlanNode[], env: Env): Promise<Status> => {
		let state: Status = 'ok';
		for (const item of items) {
			if (item.op === '&&' && state !== 'ok') {
				skip(item, state);
				continue;
			}
			state = await run(item, env);
		}
		return state;
	};

	const status = await run(plan.root, { ...options.env });

	const changed = { added: [] as string[], replaced: [] as string[], removed: [] as string[] };
	for (const path of [...touched].sort()) {
		const present = files.has(path);
		const was = initial.has(path);
		if (present && was) changed.replaced.push(path);
		else if (present) changed.added.push(path);
		else if (was) changed.removed.push(path);
	}
	const entries = [...files.values()]
		.map((n) => n.entry)
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { status, tasks, changed, entries };
}
