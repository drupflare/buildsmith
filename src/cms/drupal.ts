/** A Drupal extension found in a repository. */
export interface DrupalExtension {
	name: string;
	root: string;
	type: 'module' | 'theme' | 'profile';
}

/**
 * Finds Drupal extension roots by their `.info.yml` filenames. Nested extensions stay in their
 * parent tree. When metadata is supplied, its top-level `type` selects a theme or profile.
 *
 * @param paths - Repository-relative paths.
 * @param sources - Optional mapping of info paths to their text.
 * @returns Extension roots ordered by path depth.
 * @since 1.0.0
 */
export function drupalExtensions(
	paths: readonly string[],
	sources?: ReadonlyMap<string, string>
): DrupalExtension[] {
	const candidates: DrupalExtension[] = [];
	for (const path of paths) {
		if (
			path.startsWith('/') ||
			path.includes('\\') ||
			path.split('/').some((p) => p === '..' || p === '.')
		)
			continue;
		const match = /(?:^|\/)([a-z0-9_]+)\.info\.yml$/.exec(path);
		if (!match) continue;
		const name = match[1]!;
		const root = path.slice(0, Math.max(0, path.length - name.length - '.info.yml'.length - 1));
		const type = /^type:\s*(\w+)/m.exec(sources?.get(path) ?? '')?.[1];
		candidates.push({
			name,
			root,
			type: type === 'theme' ? 'theme' : type === 'profile' ? 'profile' : 'module'
		});
	}
	candidates.sort((a, b) => a.root.length - b.root.length || a.name.localeCompare(b.name));
	const result: DrupalExtension[] = [];
	for (const candidate of candidates) {
		if (
			!result.some(
				(parent) =>
					parent.root === '' ||
					candidate.root === parent.root ||
					candidate.root.startsWith(`${parent.root}/`)
			)
		)
			result.push(candidate);
	}
	return result;
}
