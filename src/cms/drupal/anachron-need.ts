import { tokenize } from '@drupflare/anachron';
import { entryBytes, isRegularFile } from '../../bake/assets';
import type { BakeInput } from '../../bake/types';
import { satisfies } from '../../composer/constraint';
import type { AnachronPackage } from './anachron-asset';

/** What the weak check found. `needed` is true when any reason is present. */
export interface AnachronNeed {
	needed: boolean;
	/** A Drupal 7 info file is in the tree, so the legacy field access switch applies. */
	legacyFields: boolean;
	reasons: string[];
}

const DECLARED = /^\s*function\s+([a-z_]\w*)\s*\(/gm;
const PHP_FILE = /\.(php|inc|module|install|theme|engine|profile)$/;
// test fixtures never run on a site, and the pack leaves them out
const NOT_EXTENSION = /(^|\/)(vendor|core|tests?)\//;
const CORE_VERSION = /\bVERSION\s*=\s*'([^']+)'/;
const CORE_REQUIREMENT = /^core_version_requirement\s*:\s*(.+?)\s*$/m;

const withoutComments = (source: string) =>
	tokenize(source)
		.filter((token) => token.t !== 'T_COMMENT' && token.t !== 'T_DOC_COMMENT')
		.map((token) => token.s)
		.join('');

/** The functions the PHP files under `core/` of a tree declare. */
export async function coreDeclaredIn(tree: BakeInput): Promise<Set<string>> {
	const decoder = new TextDecoder();
	const declared = new Set<string>();
	for (const entry of tree.tree.entries.filter(isRegularFile)) {
		if (!/(^|\/)core\//.test(entry.path) || !PHP_FILE.test(entry.path)) continue;
		if (entry.digest === undefined) continue;
		let source: string;
		try {
			source = decoder.decode(await entryBytes(tree, entry));
		} catch {
			continue;
		}
		for (const [, name] of source.matchAll(DECLARED)) declared.add(name!);
	}
	return declared;
}

/**
 * Overrides for {@link anachronNeed} when the caller has the core facts without a core tree: the
 * core version the site runs, and the functions core declares ({@link coreDeclaredIn}).
 */
export interface AnachronNeedOptions {
	coreVersion?: string;
	coreDeclared?: ReadonlySet<string>;
}

/**
 * Decides whether a Drupal tree needs anachron loaded: a cheap static read of the extensions
 * outside core and vendor. Needed when the tree has a Drupal 7 `.info` file, a `.info.yml` whose
 * `core_version_requirement` is missing or does not admit the tree's core, or a PHP file that calls
 * a function anachron defines and core does not. Anything it cannot read counts as needed, so a
 * wrong answer errs toward loading the package.
 */
export async function anachronNeed(
	tree: BakeInput,
	pkg: AnachronPackage,
	options: AnachronNeedOptions = {}
): Promise<AnachronNeed> {
	const reasons: string[] = [];
	const decoder = new TextDecoder();
	const entries = tree.tree.entries.filter(isRegularFile);
	const byPath = new Map(entries.map((entry) => [entry.path, entry] as const));
	const textOf = async (path: string) => {
		const entry = byPath.get(path);
		if (!entry || entry.digest === undefined) return null;
		try {
			return decoder.decode(await entryBytes(tree, entry));
		} catch {
			return null;
		}
	};

	const coreDeclared: ReadonlySet<string> = options.coreDeclared ?? (await coreDeclaredIn(tree));
	const polyfilled = new Set<string>();
	for (const { path, source } of pkg.sources) {
		if (!PHP_FILE.test(path)) continue;
		for (const [, name] of source.matchAll(DECLARED)) {
			if (!coreDeclared.has(name!)) polyfilled.add(name!);
		}
	}
	const calls =
		polyfilled.size > 0
			? new RegExp(`(?<![\\w$>:]|function\\s)(${[...polyfilled].join('|')})\\s*\\(`)
			: null;

	const core = await textOf('core/lib/Drupal.php');
	const coreVersion = options.coreVersion ?? core?.match(CORE_VERSION)?.[1] ?? null;
	let legacyFields = false;
	for (const entry of entries) {
		if (NOT_EXTENSION.test(entry.path)) continue;
		if (entry.path.endsWith('.info')) {
			legacyFields = true;
			reasons.push(`Drupal 7 info file ${entry.path}`);
			continue;
		}
		if (entry.path.endsWith('.info.yml')) {
			const yaml = await textOf(entry.path);
			if (yaml === null) {
				reasons.push(`${entry.path} cannot be read`);
				continue;
			}
			const requirement = yaml.match(CORE_REQUIREMENT)?.[1]?.replace(/['"]/g, '');
			if (requirement === undefined) {
				reasons.push(`${entry.path} names no core_version_requirement`);
			} else if (coreVersion === null) {
				reasons.push(
					`${entry.path} needs core ${requirement}; the core version is unknown`
				);
			} else if (satisfies(coreVersion, requirement) !== 'yes') {
				reasons.push(`${entry.path} needs core ${requirement}, not ${coreVersion}`);
			}
			continue;
		}
		// api.php documents hooks and never runs
		if (calls === null || !PHP_FILE.test(entry.path) || entry.path.endsWith('.api.php'))
			continue;
		const source = await textOf(entry.path);
		if (source === null) {
			reasons.push(`${entry.path} cannot be read`);
			continue;
		}
		const found = withoutComments(source).match(calls);
		if (found) reasons.push(`${entry.path} calls ${found[1]}()`);
	}
	return { needed: reasons.length > 0, legacyFields, reasons };
}
