/** Extensions PHP never reads, so they stay out of the mount even under a named directory. */
const BROWSER_ONLY = /\.(js|map|png|jpe?g|gif|webp|avif|ico|bmp|svg|woff2?|ttf|otf|eot|md|txt)$/i;

/**
 * Whether the pack carries a WordPress file. The rule is a list, not a trace: every PHP file, plus
 * the non-PHP files WordPress opens from PHP. `rel` is tree-relative.
 */
export function isPackedFile(rel: string): boolean {
	if (rel.endsWith('.php')) return true;
	if (/^wp-includes\/js\/wp-emoji-loader(\.min)?\.js$/.test(rel)) return true;
	if (BROWSER_ONLY.test(rel)) return false;
	if (rel.endsWith('.json')) return !rel.startsWith('wp-includes/js/');
	if (rel.endsWith('.html')) return rel.startsWith('wp-content/themes/');
	if (rel.endsWith('.css')) {
		return (
			/^wp-content\/themes\/[^/]+\/style(\.min)?\.css$/.test(rel) ||
			rel.startsWith('wp-includes/blocks/') ||
			rel.startsWith('wp-includes/css/') ||
			/^wp-admin\/css\/view-transitions(\.min)?\.css$/.test(rel)
		);
	}
	return false;
}

/** The tree paths the WordPress pack carries, sorted. */
export function packedPaths(tree: readonly string[]): string[] {
	return tree.filter(isPackedFile).sort();
}
