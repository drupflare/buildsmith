const PACKAGE = /^@wordpress\/([a-z0-9-]+)$/;

/** The global `wp` object's member for a `@wordpress/*` package: `@wordpress/dom-ready` is `wp.domReady`. */
export function wordpressGlobal(specifier: string): string | null {
	const match = PACKAGE.exec(specifier);
	if (!match) return null;
	const name = (match[1] as string).replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
	return `wp.${name}`;
}

/** The script handle WordPress registers for a `@wordpress/*` package: `wp-dom-ready`. */
export function wordpressHandle(specifier: string): string | null {
	const match = PACKAGE.exec(specifier);
	return match ? `wp-${match[1]}` : null;
}

/** The `@wordpress/*` specifiers an entry imports directly, from its source text. */
export function wordpressImports(source: string): string[] {
	const found = new Set<string>();
	for (const match of source.matchAll(/(?:from|import)\s*['"](@wordpress\/[^'"]+)['"]/g)) {
		found.add(match[1] as string);
	}
	return [...found].sort();
}

/**
 * Module code for a `@wordpress/*` import, read from the global `wp` object. Named imports are
 * listed in the importer's `import` statement, which the caller passes as `importer`.
 */
export function wordpressModule(specifier: string, importer: string): string {
	const global = wordpressGlobal(specifier) as string;
	const lines = [`const m = globalThis.${global};`, 'export default m;'];
	const named = new RegExp(
		`import\\s+[\\w$]*\\s*,?\\s*\\{([^}]*)\\}\\s*from\\s*['"]${specifier.replace(/[/-]/g, (c) => `\\${c}`)}['"]`,
		'g'
	);
	for (const match of importer.matchAll(named)) {
		for (const item of (match[1] as string).split(',')) {
			const [imported, local] = item.trim().split(/\s+as\s+/);
			if (!imported) continue;
			lines.push(`export const ${local ?? imported} = m.${imported};`);
		}
	}
	return lines.join('\n');
}
