/**
 * Returns the npm registry URL for a package, including scoped packages.
 *
 * @param name - npm package name.
 * @returns The npm registry metadata URL.
 * @throws {TypeError} If the name contains unsupported characters.
 * @since 1.0.0
 */
export function npmMetadataUrl(name: string): string {
	if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || name.length > 214)
		throw new TypeError('Invalid npm package name');
	return `https://registry.npmjs.org/${encodeURIComponent(name)}`;
}
