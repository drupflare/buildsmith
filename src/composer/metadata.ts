/**
 * Expands a Composer v2 minified package list. Each entry inherits the previous entry;
 * the string `__unset` removes an inherited field.
 *
 * @param entries - Minified package versions in registry order.
 * @returns Expanded version records.
 * @throws {TypeError} If an entry is not an object.
 * @since 1.0.0
 */
export function expandMinified(entries: readonly unknown[]): Record<string, unknown>[] {
	const result: Record<string, unknown>[] = [];
	let previous: Record<string, unknown> = {};
	for (const raw of entries) {
		if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
			throw new TypeError('Composer metadata entries must be objects');
		}
		const entry = { ...previous };
		for (const [key, value] of Object.entries(raw)) {
			if (value === '__unset') delete entry[key];
			else
				Object.defineProperty(entry, key, {
					value,
					enumerable: true,
					configurable: true,
					writable: true
				});
		}
		result.push(entry);
		previous = entry;
	}
	return result;
}

/**
 * Builds the public Composer v2 metadata URL for a validated package name.
 * Drupal packages use packages.drupal.org; other packages use Packagist.
 *
 * @param name - Composer vendor/package name.
 * @returns The metadata URL.
 * @throws {TypeError} If the package name is invalid.
 * @since 1.0.0
 */
export function metadataUrl(name: string): string {
	if (!/^[a-z0-9]([_.-]?[a-z0-9]+)*\/[a-z0-9](([_.]|-{1,2})?[a-z0-9]+)*$/.test(name)) {
		throw new TypeError('Invalid Composer package name');
	}
	return name.startsWith('drupal/')
		? `https://packages.drupal.org/files/packages/8/p2/${name}.json`
		: `https://repo.packagist.org/p2/${name}.json`;
}
