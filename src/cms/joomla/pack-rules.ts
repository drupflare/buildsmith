/** Directories no request reads, wherever they sit. */
const SKIPPED_DIR = /(^|\/)(installation|tests?|Tests?|docs?|examples?|\.git|node_modules)(\/|$)/;

/**
 * Whether the pack carries a Joomla file. The rule is a list, not a trace: every PHP file, the
 * language, manifest and form XML, and the JSON Joomla parses. `rel` is tree-relative.
 */
export function isPackedFile(rel: string): boolean {
	// configuration.php and its copies hold database credentials; the runtime writes its own at boot
	if (SKIPPED_DIR.test(rel) || /^configuration[^/]*\.php$/i.test(rel)) return false;
	if (rel.endsWith('.php')) return true;
	if (/\.(ini|xml)$/.test(rel)) return true;
	if (rel.endsWith('.json')) {
		return (
			rel.endsWith('joomla.asset.json') ||
			rel === 'libraries/vendor/composer/installed.json' ||
			rel === 'composer.json'
		);
	}
	return false;
}

/** The tree paths the Joomla pack carries, sorted. */
export function packedPaths(tree: readonly string[]): string[] {
	return tree.filter(isPackedFile).sort();
}
