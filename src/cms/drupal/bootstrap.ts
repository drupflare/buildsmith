import { BuildsmithError } from '../../core/errors';
import type { Host, TreeEntry } from '../../core/types';
import { readBytes } from '../../storage/cas';

/** A file the generated autoloader requires before every other file. */
export interface BootstrapFile {
	path: string;
	contents: string;
}

// solver rule ids that widen a core version gate
const CORE_GATE_RULES = new Set(['relax:core-gate', 'relax:core-conflict']);
const EXTENSION_INFO = /\.info\.yml$/;
// packages a site ships as they are; a converted extension is never under either
const SHIPPED = /(^|\/)(vendor|core)\//;
const CORE_REQUIREMENT = /^core_version_requirement\s*:/m;

/**
 * True when a project extension's `.info.yml` names no `core_version_requirement`. A legacy
 * conversion drops that key, and Drupal refuses the extension unless the core-requirement switch
 * is set before settings load.
 */
export async function hasLegacyInfo(
	entries: readonly TreeEntry[],
	host: Pick<Host, 'blobs'>
): Promise<boolean> {
	for (const entry of entries) {
		if (!EXTENSION_INFO.test(entry.path) || SHIPPED.test(entry.path)) continue;
		if (entry.mode !== '100644' && entry.mode !== '100755') continue;
		if (entry.digest === undefined) continue;
		const bytes = await readBytes(host.blobs, entry.digest);
		if (bytes === null) {
			throw new BuildsmithError('Unsatisfiable', `${entry.path} is not in the blob store`, {
				stage: 'fetch',
				remedy: 'put the bytes into the blob store before the plan runs'
			});
		}
		if (!CORE_REQUIREMENT.test(new TextDecoder().decode(bytes))) return true;
	}
	return false;
}

/**
 * The bootstrap file a project needs when the solver widened a core version gate, when its tree is
 * a legacy conversion (`legacyInfo`), or when a legacy rewrite moved a collision module under its
 * alias. It sets the legacy layer's switches before that layer loads, and the autoloader puts it
 * first in `autoload.files`. Each switch is set exactly when its condition holds. Returns null when
 * none applies.
 */
export function anachronBootstrap(
	relaxations: readonly { ruleId: string }[],
	options: { legacyInfo?: boolean } = {}
): BootstrapFile | null {
	const lines: string[] = [];
	if (
		options.legacyInfo ||
		relaxations.some((relaxation) => CORE_GATE_RULES.has(relaxation.ruleId))
	) {
		lines.push("$GLOBALS['conf']['anachron_ignore_core_requirement'] = true;");
	}
	if (relaxations.some((relaxation) => relaxation.ruleId === 'relax:core-collisions')) {
		lines.push("$GLOBALS['conf']['anachron_rename_core_collisions'] = true;");
	}
	if (lines.length === 0) return null;
	return { path: 'buildsmith-bootstrap.php', contents: `<?php\n\n${lines.join('\n')}\n` };
}
