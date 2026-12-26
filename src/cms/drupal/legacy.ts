import {
	addReturnTypes,
	coreCollisions,
	emptyReport,
	rewriteTree,
	type Collision,
	type TreeReport
} from '@drupflare/anachron';
import { parse as parseYaml } from 'yaml';
import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Host, TreeEntry, TreeHandle } from '../../core/types';
import { storedTree } from '../../php/job';
import { putBytes, readBytes } from '../../storage/cas';

const PHP_SOURCE = /\.(php|module|inc|install|profile|theme|engine|test)$/;

// core modules drupal 11 dropped that have a contrib release under the same name
const REMOVED_CORE: Record<string, string> = {
	aggregator: '2.2.6',
	forum: '1.0.6',
	rdf: '4.0.1',
	statistics: '1.0.2',
	tracker: '1.1.0'
};

/** The rule ids a legacy rewrite records. Each one says what the rewrite changed. */
export type LegacyRuleId =
	'relax:legacy-syntax' | 'relax:legacy-info' | 'relax:core-collisions' | 'relax:return-types';

/** One change the rewrite made to the tree, with a plain count. */
export interface LegacyRelaxation {
	ruleId: LegacyRuleId;
	detail: string;
}

/** Options for {@link applyLegacyRewrites}. */
export interface LegacyRewriteOptions {
	/** The legacy tree. It stays in the store unchanged. */
	tree: TreeHandle;
	host: Pick<Host, 'blobs' | 'trees'>;
	meter: BudgetMeter;
}

/** What {@link applyLegacyRewrites} produced. */
export interface LegacyRewriteOutcome {
	/** The rewritten tree, or the input tree when nothing needed rewriting. */
	tree: TreeHandle;
	/** False when the tree had no Drupal 7 extension files. */
	applied: boolean;
	relaxations: LegacyRelaxation[];
	/** Refusals and skips anachron reported, one line each. */
	notes: string[];
	/**
	 * True when a collision module was moved under its alias. Set `anachron_rename_core_collisions`
	 * exactly then; `anachronBootstrap` reads the matching relaxation.
	 */
	renameCoreCollisions: boolean;
	/**
	 * Composer packages for dependencies Drupal 11 core no longer ships, by name and version. The
	 * tree does not hold them; add them to the project before it is installed.
	 */
	requires: Record<string, string>;
	report?: TreeReport;
}

/** True when a `.info` file has no `.info.yml` beside it, which is how Drupal 7 extensions look. */
export function isLegacyTree(paths: readonly string[]): boolean {
	const set = new Set(paths);
	return paths.some((path) => path.endsWith('.info') && !set.has(`${path}.yml`));
}

/**
 * Applies anachron's rewrites to a legacy tree in process, and returns the rewritten tree as a new
 * handle. A tree without Drupal 7 `.info` files is returned as it is. The whole tree is held in
 * memory, so the call throws `BudgetExhausted` when it does not fit the meter's memory budget.
 */
export async function applyLegacyRewrites(
	options: LegacyRewriteOptions
): Promise<LegacyRewriteOutcome> {
	const { tree, host, meter } = options;
	const manifest = await storedTree(host, tree);
	if (!isLegacyTree(manifest.entries.map((entry) => entry.path))) {
		return {
			tree,
			applied: false,
			relaxations: [],
			notes: [],
			renameCoreCollisions: false,
			requires: {}
		};
	}

	const held = manifest.entries.reduce((sum, entry) => sum + entry.size, 0);
	// the input text, the rewritten text and the encoded output are all held at once
	meter.reserve(held * 3);
	try {
		const files = new Map<string, string>();
		for (const entry of manifest.entries) {
			if (entry.digest === undefined) continue;
			const bytes = await readBytes(host.blobs, entry.digest);
			if (bytes === null) {
				throw new BuildsmithError(
					'IntegrityMismatch',
					`the file ${entry.path} is not in the store`,
					{ stage: 'execute' }
				);
			}
			files.set(entry.path, byteString(bytes));
		}

		const { files: rewritten, report } = rewriteTree(files, {
			renameCoreCollisions: collisionRows(files)
		});
		const typed = returnTypes(rewritten);

		const links = manifest.entries.filter((entry) => entry.target !== undefined);
		meter.spend('files', rewritten.size + links.length);
		const original = new Map(manifest.entries.map((entry) => [entry.path, entry]));
		const derived: TreeEntry[] = [];
		for (const [path, text] of rewritten) {
			const bytes = Uint8Array.from(text, (char) => char.charCodeAt(0));
			const mode = original.get(path)?.mode === '100755' ? '100755' : '100644';
			derived.push({
				path,
				mode,
				size: bytes.byteLength,
				digest: await putBytes(host.blobs, bytes)
			});
		}
		derived.push(...links);
		const out = await host.trees.put(derived);

		const relaxations: LegacyRelaxation[] = [];
		const notes: string[] = [];
		const { syntax, info } = report;
		if (syntax.changed.length > 0) {
			relaxations.push({
				ruleId: 'relax:legacy-syntax',
				detail: `${syntax.changed.length} files rewritten`
			});
		}
		if (info.converted.length > 0) {
			relaxations.push({
				ruleId: 'relax:legacy-info',
				detail: `${info.converted.length} .info files given a .info.yml`
			});
		}
		const moved = info.coreCollisions;
		if (moved.length > 0) {
			relaxations.push({
				ruleId: 'relax:core-collisions',
				detail: `${moved.map((entry) => entry.from).join(', ')} moved under anachron_ aliases`
			});
		}
		if (typed.methods > 0) {
			relaxations.push({
				ruleId: 'relax:return-types',
				detail: `${typed.methods} return types added in ${typed.files} files`
			});
		}
		for (const { path, method } of typed.refused) {
			notes.push(`return type not added to ${method} in ${path}`);
		}
		for (const { file } of syntax.refused) notes.push(`syntax refused in ${file}`);
		if (info.coreCollisionSkipped.length > 0) {
			notes.push(`${info.coreCollisionSkipped.length} collision modules were not moved`);
		}
		if (info.coreCollisionCallers.refused.length > 0) {
			notes.push(
				`${info.coreCollisionCallers.refused.length} collision callers were refused`
			);
		}

		return {
			tree: { digest: out.digest },
			applied: true,
			relaxations,
			notes,
			renameCoreCollisions: moved.length > 0,
			requires: removedCore(rewritten),
			report
		};
	} finally {
		meter.release(held * 3);
	}
}

/** The contrib releases that stand in for the dropped core modules the tree depends on. */
function removedCore(files: ReadonlyMap<string, string>): Record<string, string> {
	const present = new Set<string>();
	const wanted = new Set<string>();
	for (const [path, text] of files) {
		const own = /([a-z0-9_]+)\.info\.yml$/.exec(path)?.[1];
		if (own === undefined) continue;
		present.add(own);
		const info = parseYaml(text) as { dependencies?: unknown } | null;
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

/**
 * The core collision rows of every Drupal 7 module, keyed the way rewriteTree looks them up: the
 * module a directory is named after, else its first module. rewriteTree moves only the modules its
 * alias table names, so rows for the others are never read.
 */
function collisionRows(files: ReadonlyMap<string, string>): Map<string, Collision[]> {
	const dirs = new Map<string, string[]>();
	for (const path of files.keys()) {
		const at = path.lastIndexOf('/');
		if (at < 0 || !path.endsWith('.info')) continue;
		const dir = path.slice(0, at);
		dirs.set(dir, [...(dirs.get(dir) ?? []), path.slice(at + 1, -'.info'.length)]);
	}
	const rows = new Map<string, Collision[]>();
	for (const [dir, modules] of dirs) {
		const under = new Map<string, string>();
		for (const [path, text] of files) {
			if (path.startsWith(`${dir}/`)) under.set(path, text);
		}
		const own = dir.slice(dir.lastIndexOf('/') + 1);
		rows.set(modules.includes(own) ? own : modules[0]!, coreCollisions(under));
	}
	return rows;
}

/** Adds the return types Drupal 11 core declares to the methods that override them, in place. */
function returnTypes(files: Map<string, string>) {
	const sources = [...files]
		.filter(([path]) => PHP_SOURCE.test(path))
		.map(([path, source]) => ({ path, source }));
	const report = emptyReport();
	for (const { path, source } of addReturnTypes(sources, report)) files.set(path, source);
	return report;
}

/** One character per byte, which is what anachron's rewriters read; a utf-8 decode is not exact. */
function byteString(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return out;
}
