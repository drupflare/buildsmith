/** A file the generated autoloader requires before every other file. */
export interface BootstrapFile {
	path: string;
	contents: string;
}

// solver rule ids that widen a core version gate
const CORE_GATE_RULES = new Set(['relax:core-gate', 'relax:core-conflict']);

/**
 * The bootstrap file a project needs when the solver widened a core version gate, so old Drupal
 * code installs on the current core. It sets the legacy layer's switch before that layer loads,
 * and the autoloader puts it first in `autoload.files`. Returns null when no core gate was
 * widened.
 */
export function anachronBootstrap(
	relaxations: readonly { ruleId: string }[]
): BootstrapFile | null {
	if (!relaxations.some((relaxation) => CORE_GATE_RULES.has(relaxation.ruleId))) return null;
	return {
		path: 'buildsmith-bootstrap.php',
		contents: "<?php\n\n$GLOBALS['conf']['anachron_ignore_core_requirement'] = true;\n"
	};
}
