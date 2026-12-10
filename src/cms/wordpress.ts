/** A WordPress.org extension type. */
export type WordPressKind = 'plugin' | 'theme';

/**
 * Returns the WordPress.org ZIP URL for a specific plugin or theme version.
 *
 * @param kind - Extension type.
 * @param slug - WordPress.org extension slug.
 * @param version - Published version.
 * @returns The ZIP URL.
 * @throws {TypeError} If an input cannot be used as a path component.
 * @since 1.0.0
 */
export function wordpressArchiveUrl(kind: WordPressKind, slug: string, version: string): string {
	if (
		(kind !== 'plugin' && kind !== 'theme') ||
		!/^[a-z0-9][a-z0-9-]*$/.test(slug) ||
		!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version) ||
		version.includes('..')
	)
		throw new TypeError('Invalid WordPress package');
	return `https://downloads.wordpress.org/${kind}/${slug}.${version}.zip`;
}
