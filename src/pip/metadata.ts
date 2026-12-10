/**
 * Normalizes a Python distribution name for package index lookups.
 *
 * @param name - Distribution name.
 * @returns The normalized name.
 * @throws {TypeError} If the name is invalid.
 * @since 1.0.0
 */
export function normalizePythonName(name: string): string {
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(name))
		throw new TypeError('Invalid Python package name');
	return name.toLowerCase().replace(/[-_.]+/g, '-');
}
