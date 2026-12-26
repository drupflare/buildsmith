import { parse as parseYaml } from 'yaml';
import { BuildsmithError } from '../core/errors';
import type { TreeEntry } from '../core/types';
import { assertSafePath } from '../storage/manifest';

/** Where a library comes from. Mutable versions and refs are pinned when the library is fetched. */
export type LibrarySource =
	| { kind: 'npm'; package: string; version: string; registry?: string }
	| {
			kind: 'jsdelivr';
			ecosystem: 'npm' | 'gh';
			/** npm package name, or `owner/repo` for `gh`. */
			package: string;
			version: string;
			/** Paths inside the library, relative to its directory. */
			files: readonly string[];
			/** SRI value per file. A file without one is trust-on-first-use. */
			integrity?: Readonly<Record<string, string>>;
	  }
	| { kind: 'github'; repo: string; ref: string; format?: 'tar.gz' | 'zip' }
	| { kind: 'gist'; id: string; revision?: string }
	| {
			kind: 'url';
			url: string;
			/** Names the file when the URL serves one plain file rather than an archive. */
			path?: string;
			integrity?: string;
	  };

/** A library and the source it is fetched from. `name` is its directory under the libraries path. */
export interface LibraryDeclaration {
	name: string;
	source: LibrarySource;
}

/** The library references and declarations found in a tree. */
export interface Discovery {
	/** Files each library's `/libraries/` references name, relative to the library directory. */
	needed: Map<string, string[]>;
	/** Declarations read from `composer.libraries.json` files. */
	declared: LibraryDeclaration[];
	/** Files that did not parse. Drupal core ships one that is invalid on purpose. */
	warnings: { library: string; reason: string }[];
}

interface ComposerRepository {
	type?: string;
	package?: {
		name?: string;
		type?: string;
		extra?: { 'installer-name'?: string };
		dist?: { url?: string };
	};
}

/** Reads every `*.libraries.yml` and `composer.libraries.json` in a tree. */
export async function discoverLibraries(
	entries: readonly Pick<TreeEntry, 'path'>[],
	read: (path: string) => Promise<Uint8Array>
): Promise<Discovery> {
	const needed = new Map<string, string[]>();
	const declared: LibraryDeclaration[] = [];
	const warnings: Discovery['warnings'] = [];
	const decoder = new TextDecoder();
	for (const { path } of entries) {
		const base = path.slice(path.lastIndexOf('/') + 1);
		const yaml = base.endsWith('.libraries.yml');
		if (!yaml && base !== 'composer.libraries.json') continue;
		const text = decoder.decode(await read(path));
		try {
			if (!yaml) {
				declared.push(...parseComposerLibraries(text, path));
				continue;
			}
			for (const [name, file] of referencesOf(text, path)) {
				const files = needed.get(name) ?? [];
				if (!files.includes(file)) files.push(file);
				needed.set(name, files);
			}
		} catch (error) {
			if (!(error instanceof BuildsmithError)) throw error;
			warnings.push({ library: path, reason: error.message });
		}
	}
	return { needed, declared, warnings };
}

/** The `/libraries/<name>/<file>` references in a libraries file, as `[name, file]` pairs. */
export function referencesOf(text: string, file: string): [string, string][] {
	const found: [string, string][] = [];
	const visit = (value: unknown) => {
		if (value === null || typeof value !== 'object') return;
		for (const [key, child] of Object.entries(value)) {
			if (key.startsWith('/libraries/')) {
				const [name, ...rest] = key.slice('/libraries/'.length).split('/');
				if (name !== undefined && rest.length > 0) found.push([name, rest.join('/')]);
			} else visit(child);
		}
	};
	const doc = parseLibrariesYaml(text, file);
	for (const library of Object.values(doc)) {
		if (library === null || typeof library !== 'object') continue;
		const { js, css } = library as { js?: unknown; css?: unknown };
		visit(js);
		visit(css);
	}
	return found;
}

function parseLibrariesYaml(text: string, file: string): Record<string, unknown> {
	try {
		const doc: unknown = parseYaml(text);
		return doc !== null && typeof doc === 'object' ? (doc as Record<string, unknown>) : {};
	} catch (error) {
		throw new BuildsmithError('Unsatisfiable', `${file} is not valid YAML`, {
			stage: 'inspect',
			remedy: 'fix the YAML in the libraries file',
			cause: error
		});
	}
}

/**
 * The `drupal-library` packages of a `composer.libraries.json`, each named by its
 * `installer-name` and sourced from its `dist.url`.
 */
export function parseComposerLibraries(
	text: string,
	file = 'composer.libraries.json'
): LibraryDeclaration[] {
	let json: { repositories?: Record<string, ComposerRepository> };
	try {
		json = JSON.parse(text);
	} catch (error) {
		throw new BuildsmithError('Unsatisfiable', `${file} is not valid JSON`, {
			stage: 'inspect',
			remedy: 'fix the JSON in the composer file',
			cause: error
		});
	}
	const declared: LibraryDeclaration[] = [];
	for (const repository of Object.values(json.repositories ?? {})) {
		const pkg = repository.package;
		if (repository.type !== 'package' || pkg?.type !== 'drupal-library') continue;
		const url = pkg.dist?.url;
		if (url === undefined) continue;
		const name = pkg.extra?.['installer-name'] ?? pkg.name?.split('/').pop() ?? '';
		declared.push({ name, source: { kind: 'url', url } });
	}
	return declared;
}

/** Library directory names: one plain path segment. */
export function assertLibraryName(name: string): void {
	if (name === '' || name.includes('/')) {
		throw new BuildsmithError(
			'PolicyDenied',
			`library name ${JSON.stringify(name)} is not one path segment`,
			{
				stage: 'resolve',
				remedy: 'name the library with a single directory name'
			}
		);
	}
	assertSafePath(name);
}
