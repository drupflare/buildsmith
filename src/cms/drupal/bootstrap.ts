/** A file the generated autoloader requires before every other file. */
export interface BootstrapFile {
	path: string;
	contents: string;
}

// solver rule ids that widen a core version gate
const CORE_GATE_RULES = new Set(['relax:core-gate', 'relax:core-conflict']);

/**
 * The bootstrap file a project needs when the solver widened a core version gate, or when a legacy
 * rewrite moved a collision module under its alias. It sets the legacy layer's switches before that
 * layer loads, and the autoloader puts it first in `autoload.files`. Each switch is set exactly when
 * its rule is present. Returns null when neither applies.
 */
export function anachronBootstrap(
	relaxations: readonly { ruleId: string }[]
): BootstrapFile | null {
	const lines: string[] = [];
	if (relaxations.some((relaxation) => CORE_GATE_RULES.has(relaxation.ruleId))) {
		lines.push("$GLOBALS['conf']['anachron_ignore_core_requirement'] = true;");
	}
	if (relaxations.some((relaxation) => relaxation.ruleId === 'relax:core-collisions')) {
		lines.push("$GLOBALS['conf']['anachron_rename_core_collisions'] = true;");
	}
	if (lines.length === 0) return null;
	return { path: 'buildsmith-bootstrap.php', contents: `<?php\n\n${lines.join('\n')}\n` };
}
