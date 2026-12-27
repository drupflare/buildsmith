import {
	addReturnTypes,
	buildContext,
	coreCollisions,
	emptyReport,
	LOAD_VERSION,
	rewriteTree,
	type Collision,
	type TreeConverted,
	type TreeInfo,
	type TreeReport
} from '@drupflare/anachron';
import { parse as parseYaml } from 'yaml';
import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Host, TreeEntry, TreeHandle } from '../../core/types';
import { storedTree } from '../../php/job';
import { putBytes, readBytes } from '../../storage/cas';

// the files anachron's loader rewrites; mirrors REWRITABLE in anachron's ts/load.ts
const REWRITABLE = /\.(php|inc|module|install|theme|engine|profile|yml|yaml|info)$/;
const PHP_SOURCE = /\.(php|module|inc|install|profile|theme|engine|test)$/;
// names the rewritten code calls or declares in the anachron runtime; a match is taken as a need
const RUNTIME_NAME = /anachron_|Drupflare\\Anachron/;
// core modules Drupal 11 dropped that have a contrib release under the same name
const REMOVED_CORE: Record<string, string> = {
	aggregator: '2.2.6',
	forum: '1.0.6',
	rdf: '4.0.1',
	statistics: '1.0.2',
	tracker: '1.1.0'
};

type Generation = 'legacy' | 'current';

interface Group {
	/** every path in the group; a file anachron does not rewrite holds the empty string */
	text: Map<string, string>;
	/** the original bytes of the files that hold the empty string */
	bytes: Map<string, Uint8Array>;
}

/** One refusal, with the file it is in and why anachron left it as written. */
export interface CoalesceRefusal {
	file: string;
	reason: string;
}

/** What coalescing a tree did. */
export interface CoalesceReport {
	/** anachron's rewrite version; a cache of a coalesced tree keys on it. */
	loadVersion: string;
	/** True when the tree holds a Drupal 7 extension or rewritten code calls the anachron runtime. */
	needsRuntime: boolean;
	/** Files in the Drupal 7 extensions the legacy rewrite took. */
	legacyFiles: number;
	/** `.info` files that were given a `.info.yml`. */
	converted: TreeConverted[];
	/** Paths of the output whose bytes differ from the input at that path, or that are new. */
	changed: string[];
	/** Module directories anachron moved. */
	moved: TreeInfo['movedModules'];
	/** True when a module moved under an alias; set `anachron_rename_core_collisions` then. */
	renameCoreCollisions: boolean;
	/** Return types added to methods that override a core method. */
	returnTypes: { files: number; methods: number };
	/** Uses and methods anachron left as written. The run does not fail on them. */
	refused: CoalesceRefusal[];
	/**
	 * Composer packages for dependencies Drupal 11 core no longer ships, by name and version. The
	 * tree does not hold them; add them to the project before it is installed.
	 */
	requires: Record<string, string>;
}

/** The result of {@link coalesceExtensions}: the rewritten files and the report. */
export interface CoalesceResult {
	files: Map<string, Uint8Array>;
	report: CoalesceReport;
}

/**
 * Rewrites the extensions of a tree with anachron. Drupal 7 extensions and current ones go through
 * separate anachron calls, because anachron reads every file as Drupal 7 once a tree holds any
 * `.info` file. Files anachron does not rewrite keep their bytes, and so does a tree with nothing
 * to rewrite.
 */
export function coalesceExtensions(input: ReadonlyMap<string, Uint8Array>): CoalesceResult {
	const paths = [...input.keys()].sort();
	const owners = extensionOwners(paths, input);
	const groups: Record<Generation, Group> = {
		legacy: { text: new Map(), bytes: new Map() },
		current: { text: new Map(), bytes: new Map() }
	};
	const files = new Map<string, Uint8Array>();
	for (const path of paths) {
		const data = input.get(path)!;
		// a .info beside its .info.yml is not a Drupal 7 file, so it stays out of the legacy rewrite
		if (path.endsWith('.info') && input.has(`${path}.yml`)) {
			files.set(path, data);
			continue;
		}
		const group = groups[generationOf(path, owners)];
		if (REWRITABLE.test(path)) {
			group.text.set(path, byteString(data));
		} else {
			group.text.set(path, '');
			group.bytes.set(path, data);
		}
	}

	const report: CoalesceReport = {
		loadVersion: LOAD_VERSION,
		needsRuntime: false,
		legacyFiles: groups.legacy.text.size,
		converted: [],
		changed: [],
		moved: [],
		renameCoreCollisions: false,
		returnTypes: { files: 0, methods: 0 },
		refused: [],
		requires: {}
	};
	for (const generation of ['legacy', 'current'] as const) {
		const group = groups[generation];
		if (group.text.size === 0) continue;
		for (const [path, data] of rewriteGroup(group, generation, report)) {
			if (files.has(path)) {
				throw new BuildsmithError('Conflict', `${path} is written by two rewrites`, {
					stage: 'transform'
				});
			}
			files.set(path, data);
		}
	}

	for (const [path, data] of files) {
		const before = input.get(path);
		if (before === undefined || !same(before, data)) report.changed.push(path);
	}
	report.needsRuntime =
		report.legacyFiles > 0 ||
		report.changed.some((path) => RUNTIME_NAME.test(byteString(files.get(path)!)));
	report.requires = removedCore(files);
	return { files, report };
}

/** The contrib releases that stand in for the dropped core modules the tree depends on. */
function removedCore(files: ReadonlyMap<string, Uint8Array>): Record<string, string> {
	const present = new Set<string>();
	const wanted = new Set<string>();
	for (const [path, bytes] of files) {
		const own = /([a-z0-9_]+)\.info\.yml$/.exec(path)?.[1];
		if (own === undefined) continue;
		present.add(own);
		const info = parseYaml(new TextDecoder().decode(bytes)) as {
			dependencies?: unknown;
		} | null;
		if (!Array.isArray(info?.dependencies)) continue;
		for (const entry of info.dependencies) {
			// 'rdf', 'drupal:rdf' or 'rdf (>=7.x)'
			wanted.add(String(entry).split(':').pop()!.split(' ')[0]!);
		}
	}
	return Object.fromEntries(
		[...wanted]
			.filter((name) => Object.hasOwn(REMOVED_CORE, name) && !present.has(name))
			.sort()
			.map((name) => [`drupal/${name}`, REMOVED_CORE[name]!])
	);
}

/** Runs one group through anachron's return type pass, then its tree rewrite, and records both. */
function rewriteGroup(
	group: Group,
	generation: Generation,
	report: CoalesceReport
): Map<string, Uint8Array> {
	const sources = [...group.text]
		.filter(([path]) => REWRITABLE.test(path) && PHP_SOURCE.test(path))
		.map(([path, source]) => ({ path, source }));
	const returns = emptyReport();
	const text = new Map(group.text);
	for (const { path, source } of addReturnTypes(sources, returns)) text.set(path, source);
	report.returnTypes.files += returns.files;
	report.returnTypes.methods += returns.methods;
	for (const refusal of returns.refused) {
		report.refused.push({
			file: refusal.path,
			reason: `${refusal.class}::${refusal.method} line ${refusal.line}: ${refusal.reason}`
		});
	}

	const options = generation === 'legacy' ? { renameCoreCollisions: collisionRows(text) } : {};
	const context = buildContext(text, options);
	const { files, report: tree } = rewriteTree(text, options);
	const out = new Map<string, Uint8Array>();
	for (const [path, body] of files)
		out.set(
			path,
			Uint8Array.from(body, (c) => c.charCodeAt(0))
		);
	for (const [path, data] of group.bytes) out.set(context.files[path]!.target, data);

	recordTree(tree, generation, report);
	return out;
}

/** Adds what one anachron tree report says to the coalesce report. */
function recordTree(tree: TreeReport, generation: Generation, report: CoalesceReport): void {
	const { info, syntax } = tree;
	if (generation === 'legacy') {
		report.converted.push(...info.converted);
	}
	report.moved.push(...info.movedModules);
	if (info.coreCollisions.length > 0) report.renameCoreCollisions = true;
	for (const { file, line, reason } of syntax.refused) {
		report.refused.push({ file, reason: `line ${line}: ${reason}` });
	}
	for (const skipped of info.coreCollisionSkipped) {
		report.refused.push({ file: skipped.path, reason: skipped.reason });
	}
	for (const { file, line, reason } of info.coreCollisionCallers.refused) {
		report.refused.push({ file, reason: `line ${line}: ${reason}` });
	}
}

/** The generation of each directory that holds a `.info` or `.info.yml`. */
function extensionOwners(
	paths: readonly string[],
	input: ReadonlyMap<string, Uint8Array>
): Map<string, Generation> {
	const owners = new Map<string, Generation>();
	for (const path of paths) {
		if (path.endsWith('.info.yml')) owners.set(dirOf(path), 'current');
	}
	for (const path of paths) {
		if (path.endsWith('.info') && !input.has(`${path}.yml`)) owners.set(dirOf(path), 'legacy');
	}
	return owners;
}

/** The generation of the nearest directory at or above a file that holds an extension. */
function generationOf(path: string, owners: ReadonlyMap<string, Generation>): Generation {
	let dir = dirOf(path);
	for (;;) {
		const owner = owners.get(dir);
		if (owner !== undefined) return owner;
		if (dir === '') return 'current';
		dir = dirOf(dir);
	}
}

/**
 * The core collision rows of each Drupal 7 module, keyed by module name, over the PHP files under
 * its directory. anachron moves only the modules its alias table names.
 */
function collisionRows(files: ReadonlyMap<string, string>): Map<string, Collision[]> {
	const rows = new Map<string, Collision[]>();
	for (const path of files.keys()) {
		if (!path.endsWith('.info')) continue;
		const prefix = dirOf(path) === '' ? '' : `${dirOf(path)}/`;
		const name = path.slice(path.lastIndexOf('/') + 1, -'.info'.length);
		const under = new Map<string, string>();
		for (const [file, text] of files) {
			if (PHP_SOURCE.test(file) && file.startsWith(prefix)) under.set(file, text);
		}
		rows.set(name, coreCollisions(under));
	}
	return rows;
}

/**
 * Coalesces the tree stored under `tree` and stores the result as a new tree. The input tree stays
 * as it was. A tree that comes back unchanged is returned as the same handle. The result is for
 * running, such as a test fixture or a load-time copy; never put it where a customer sees their
 * uploaded files, which stay as they were uploaded.
 */
export async function coalesceTree(options: {
	tree: TreeHandle;
	host: Pick<Host, 'blobs' | 'trees'>;
	meter: BudgetMeter;
}): Promise<{ tree: TreeHandle; report: CoalesceReport }> {
	const { tree, host, meter } = options;
	const manifest = await storedTree(host, tree);
	const held = manifest.entries.reduce((sum, entry) => sum + entry.size, 0);
	// the input bytes, the rewritten bytes and the encoded output are all held at once
	meter.reserve(held * 3);
	try {
		const input = new Map<string, Uint8Array>();
		const modes = new Map<string, TreeEntry['mode']>();
		const passthrough: TreeEntry[] = [];
		for (const entry of manifest.entries) {
			if (entry.mode === '120000' || entry.mode === '160000' || entry.digest === undefined) {
				passthrough.push(entry);
				continue;
			}
			const bytes = await readBytes(host.blobs, entry.digest);
			if (bytes === null) {
				throw new BuildsmithError(
					'IntegrityMismatch',
					`the file ${entry.path} is not in the store`,
					{ stage: 'transform' }
				);
			}
			input.set(entry.path, bytes);
			modes.set(entry.path, entry.mode);
		}

		const { files, report } = coalesceExtensions(input);
		if (report.changed.length === 0 && files.size === input.size) {
			return { tree, report };
		}
		meter.spend('files', files.size + passthrough.length);
		const entries: TreeEntry[] = [];
		for (const [path, bytes] of files) {
			entries.push({
				path,
				mode: modes.get(path) === '100755' ? '100755' : '100644',
				size: bytes.byteLength,
				digest: await putBytes(host.blobs, bytes)
			});
		}
		entries.push(...passthrough);
		const out = await host.trees.put(entries);
		return { tree: { digest: out.digest }, report };
	} finally {
		meter.release(held * 3);
	}
}

function dirOf(path: string): string {
	const at = path.lastIndexOf('/');
	return at < 0 ? '' : path.slice(0, at);
}

function same(a: Uint8Array, b: Uint8Array): boolean {
	return a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);
}

/** One character per byte, which is what anachron's rewriters read; a utf-8 decode is not exact. */
function byteString(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return out;
}
