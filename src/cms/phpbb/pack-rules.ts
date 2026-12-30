/**
 * Root directories no request reads, and the root configuration file the installer writes with the
 * database password in it. The worker writes its own config.php at boot from its bindings.
 */
const SKIPPED_ROOT = /^(install|cache|store|files|images\/avatars\/upload)\//;
const SKIPPED_ANYWHERE = /(^|\/)(tests?|Tests?|docs?|examples?|\.git|node_modules)\//;

/**
 * Whether the pack carries a phpBB file: PHP, the templates, and the JSON the vendor autoloader
 * reads. `rel` is tree-relative. Only the root config.php is skipped; phpbb/config/ holds classes.
 */
export function isPackedFile(rel: string): boolean {
	if (rel === 'config.php' || SKIPPED_ROOT.test(rel) || SKIPPED_ANYWHERE.test(rel)) return false;
	if (rel.endsWith('.php') || rel.endsWith('.html')) return true;
	return rel === 'composer.json' || rel === 'vendor/composer/installed.json';
}

/** The tree paths the phpBB pack carries, sorted. */
export function packedPaths(tree: readonly string[]): string[] {
	return tree.filter(isPackedFile).sort();
}
