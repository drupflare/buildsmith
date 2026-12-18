import { parse as parseYamlText } from 'yaml';
import { BuildsmithError } from '../core/errors';
import { publicHttpsRemote } from '../git/transport/http';
import {
	parseMakeIni,
	parseMakeYaml,
	type MakeEntry,
	type MakeFile,
	type MakeWarning
} from './parse';

/** Deepest include chain the reader follows, counted from the entry file as depth 0. */
export const MAX_INCLUDE_DEPTH = 8;

export interface ResolveOptions {
	/**
	 * Reads a make file by its root-relative path, or by its https URL. A URL read should go
	 * through a redirect-checking fetch such as `guardedFetch`, so a 3xx cannot reach a private
	 * address.
	 */
	read(path: string): Promise<string>;
	/** Decides which hosts an include URL may name. Defaults to `publicHttpsRemote`. */
	allowRemote?(url: URL): boolean;
	/** Turns YAML make text into a plain value. Defaults to the `yaml` package. */
	parseYaml?(text: string): unknown;
}

/** The merged make inputs, with defaults applied and every path and URL checked. */
export interface ResolvedMake {
	/** Every make file read, in merge order: included files first, the including file last. */
	files: string[];
	api?: string;
	core?: string;
	projects: Map<string, MakeEntry>;
	libraries: Map<string, MakeEntry>;
	/** Repairs and skips from every file read, in merge order. */
	warnings: MakeWarning[];
}

interface State {
	files: string[];
	api?: string;
	core?: string;
	projects: Map<string, MakeEntry>;
	libraries: Map<string, MakeEntry>;
	defaults: { projects: Record<string, string>; libraries: Record<string, string> };
	warnings: MakeWarning[];
}

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const SHELL = /[`$|;&<>\\\r\n]/;

function policy(message: string, remedy: string): BuildsmithError {
	return new BuildsmithError('PolicyDenied', message, { stage: 'resolve', remedy });
}

function refuseShell(value: string, where: string): void {
	if (SHELL.test(value)) {
		throw policy(
			`${where} ${JSON.stringify(value)} contains shell syntax`,
			'remove the shell syntax; make values are data, not commands'
		);
	}
}

/** Refuses a directory or path value that is absolute or climbs out of the package. */
function refuseEscape(value: string, where: string): void {
	refuseShell(value, where);
	if (value.startsWith('/') || value.split('/').includes('..')) {
		throw policy(`${where} ${value} leaves the package root`, 'use a path under the package');
	}
}

/** Joins a relative path onto the directory of the file that names it, refusing any escape. */
function under(base: readonly string[], raw: string, where: string): string {
	if (raw.startsWith('/') || raw.includes('\\')) {
		throw policy(`${where} ${raw} is an absolute path`, 'use a path relative to the make file');
	}
	const out = [...base];
	for (const part of raw.split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') {
			if (out.length === 0)
				throw policy(`${where} ${raw} leaves the project root`, 'stay under it');
			out.pop();
		} else out.push(part);
	}
	if (out.length === 0) throw policy(`${where} ${raw} names no file`, 'name a make file');
	return out.join('/');
}

/**
 * Checks a URL-valued field: an absolute http or https URL with no shell syntax. Includes must be
 * https. Downloads and patches may be http here; the https rule is enforced where they are fetched.
 */
function refuseUrl(url: string, where: string, httpsOnly: boolean): void {
	refuseShell(url, where);
	const https = url.startsWith('https://');
	if (https || (!httpsOnly && url.startsWith('http://'))) return;
	throw policy(
		`${where} ${url} is not an absolute ${httpsOnly ? 'https' : 'http or https'} URL`,
		'use an absolute URL'
	);
}

/** The path to read for one include, resolved from the directory of the file that names it. */
function includePath(
	raw: string,
	base: readonly string[] | null,
	allowRemote: (url: URL) => boolean
): string {
	if (SCHEME.test(raw)) {
		refuseUrl(raw, 'include', true);
		let url: URL;
		try {
			url = new URL(raw);
		} catch {
			throw policy(`include ${raw} is not a URL`, 'use an absolute https URL');
		}
		if (!allowRemote(url)) {
			throw policy(
				`include ${raw} is not on a public host`,
				'host the include on a public https server'
			);
		}
		return url.href;
	}
	refuseShell(raw, 'include');
	if (base === null) {
		throw policy(
			`include ${raw} is relative to a remote make file`,
			'name the include by https URL'
		);
	}
	return under(base, raw, 'include');
}

/** The directory a file's own relative includes resolve from. A remote file has none. */
function baseOf(path: string): string[] | null {
	if (SCHEME.test(path)) return null;
	return path.split('/').slice(0, -1);
}

/**
 * Whether make text is YAML, judged from its first line that is not blank or a comment: a `---`
 * marker, a `key: value` line, or a line that opens a list or a flow mapping.
 */
function isYaml(text: string): boolean {
	const first = text
		.replace(/^\uFEFF/, '')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line !== '' && !/^[;#]/.test(line));
	if (first === undefined) return false;
	return /^---(\s|$)/.test(first) || /^[A-Za-z_][\w-]*:(\s|$)/.test(first) || /^[-{]/.test(first);
}

function parseFile(path: string, text: string, options: ResolveOptions): MakeFile {
	// a `.make` file may hold YAML, as DKAN's does, so the content decides for every file
	if (!isYaml(text)) {
		return parseMakeIni(text, path);
	}
	const parse =
		options.parseYaml ?? ((source: string) => parseYamlText(source, { schema: 'failsafe' }));
	let value: unknown;
	try {
		value = parse(text);
	} catch (error) {
		throw new BuildsmithError('Unsatisfiable', `${path} is not valid YAML`, {
			stage: 'inspect',
			remedy: 'fix the YAML syntax',
			cause: error
		});
	}
	return parseMakeYaml(value, path);
}

/** Overlays a later definition of one entry on an earlier one. Later fields win; patches accumulate. */
function overlay(prior: MakeEntry | undefined, next: MakeEntry): MakeEntry {
	if (prior === undefined) return next;
	const merged: MakeEntry = { ...prior, ...definedOnly(next), file: next.file, name: next.name };
	if (next.download) merged.download = { ...prior.download, ...definedOnly(next.download) };
	const seen = new Set(prior.patches.map((patch) => patch.url));
	merged.patches = [...prior.patches, ...next.patches.filter((patch) => !seen.has(patch.url))];
	merged.unhandled = [...new Set([...prior.unhandled, ...next.unhandled])];
	return merged;
}

function definedOnly<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(
		Object.entries(value).filter(([, field]) => field !== undefined)
	) as Partial<T>;
}

/**
 * Resolves one patch path against the make file that names it. An absolute http or https URL is
 * kept. A relative path in a make file read from a URL resolves to a URL on the same host, and one in a
 * project file becomes `local:` plus its path under the project root. Other schemes are skipped.
 */
function rebasePatch(
	raw: string,
	path: string,
	base: readonly string[] | null
): { url: string } | { skip: string } {
	if (/^https?:\/\//.test(raw)) return { url: raw };
	refuseShell(raw, 'patch');
	if (SCHEME.test(raw)) return { skip: 'uses a scheme other than http or https' };
	if (base === null) {
		try {
			const url = new URL(raw, path).href;
			return url.startsWith('https://')
				? { url }
				: { skip: 'does not resolve to an https URL' };
		} catch {
			return { skip: 'cannot be resolved against its make file' };
		}
	}
	return { url: `local:${under(base, raw, 'patch')}` };
}

/** Rebases every patch of a file's entries, skipping those that cannot be placed, with a warning. */
function rebasePatches(file: MakeFile, path: string, base: readonly string[] | null): void {
	for (const entry of [...file.projects.values(), ...file.libraries.values()]) {
		if (entry === null) continue;
		entry.patches = entry.patches.flatMap((patch) => {
			const rebased = rebasePatch(patch.url, path, base);
			if ('url' in rebased) return [{ ...patch, url: rebased.url }];
			file.warnings.push({
				file: path,
				line: patch.line,
				text: patch.url,
				action: 'skipped',
				reason: `patch ${patch.url} of ${entry.name} ${rebased.skip}`
			});
			return [];
		});
	}
}

function mergeFile(state: State, file: MakeFile): void {
	if (file.api !== undefined) state.api = file.api;
	if (file.core !== undefined) state.core = file.core;
	Object.assign(state.defaults.projects, file.defaults.projects);
	Object.assign(state.defaults.libraries, file.defaults.libraries);
	state.warnings.push(...file.warnings);
	for (const [name, entry] of file.projects) {
		if (entry === null) state.projects.delete(name);
		else state.projects.set(name, overlay(state.projects.get(name), entry));
	}
	for (const [name, entry] of file.libraries) {
		if (entry === null) state.libraries.delete(name);
		else state.libraries.set(name, overlay(state.libraries.get(name), entry));
	}
}

async function visit(
	path: string,
	chain: readonly string[],
	state: State,
	options: ResolveOptions
): Promise<void> {
	const base = baseOf(path);
	if (chain.includes(path)) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`include cycle: ${[...chain, path].join(' -> ')}`,
			{
				stage: 'resolve',
				remedy: 'remove the include that closes the cycle'
			}
		);
	}
	if (chain.length > MAX_INCLUDE_DEPTH) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`include chain deeper than ${MAX_INCLUDE_DEPTH} at ${path}`,
			{ stage: 'resolve', remedy: 'flatten the includes' }
		);
	}
	const file = parseFile(path, await options.read(path), options);
	rebasePatches(file, path, base);
	const own = [...chain, path];
	for (const include of file.includes) {
		await visit(
			includePath(include, base, options.allowRemote ?? publicHttpsRemote),
			own,
			state,
			options
		);
	}
	mergeFile(state, file);
	state.files.push(path);
}

const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

function checkEntry(entry: MakeEntry): void {
	const where = `${entry.name} (${entry.file})`;
	if (!NAME.test(entry.name)) {
		throw policy(
			`${where} is not a project name`,
			'use letters, digits, underscore, dot or dash; a name is also a directory'
		);
	}
	for (const [field, value] of [
		['subdir', entry.subdir],
		['directory_name', entry.directoryName],
		['destination', entry.destination]
	] as const) {
		if (value !== undefined) refuseEscape(value, `${where} ${field}`);
	}
	const url = entry.download?.url;
	if (url !== undefined) refuseUrl(url, `${where} download`, false);
	for (const patch of entry.patches) {
		if (!patch.url.startsWith('local:')) refuseUrl(patch.url, `${where} patch`, false);
	}
}

/**
 * Reads a make file and every file it includes, then merges them. Includes are read first, so the
 * including file wins. Refuses cycles and a chain deeper than 8 with `Unsatisfiable`; absolute
 * paths, `..` escapes, `file://`, non-https includes and shell syntax with `PolicyDenied`.
 * `defaults[projects][subdir]` is applied to every project that names no subdir.
 */
export async function resolveMake(entry: string, options: ResolveOptions): Promise<ResolvedMake> {
	const root = under([], entry, 'entry');
	const state: State = {
		files: [],
		projects: new Map(),
		libraries: new Map(),
		defaults: { projects: {}, libraries: {} },
		warnings: []
	};
	await visit(root, [], state, options);
	for (const project of state.projects.values()) {
		project.subdir ??= state.defaults.projects['subdir'];
	}
	for (const library of state.libraries.values()) {
		library.subdir ??= state.defaults.libraries['subdir'];
	}
	for (const project of [...state.projects.values(), ...state.libraries.values()])
		checkEntry(project);
	return {
		files: state.files,
		api: state.api,
		core: state.core,
		projects: state.projects,
		libraries: state.libraries,
		warnings: state.warnings
	};
}
