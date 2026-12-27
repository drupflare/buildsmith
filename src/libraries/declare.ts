import { parse as parseYaml } from 'yaml';
import { BuildsmithError } from '../core/errors';
import type { TreeEntry } from '../core/types';
import { assertSafePath } from '../storage/manifest';

/** Where a library comes from. Mutable versions and refs are pinned when the library is fetched. */
export type LibrarySource =
	| {
			kind: 'npm';
			package: string;
			version: string;
			registry?: string;
			/** SRI of the tarball. Checked on fetch, in addition to any digest the registry publishes. */
			integrity?: string;
			/** Paths inside the package to keep. Absent keeps every file. */
			files?: readonly string[];
	  }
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

/** Descriptive fields a declaration or a libraries file can carry. */
export interface LibraryMeta {
	version?: string;
	license?: string;
	homepage?: string;
	description?: string;
}

/** A library and the source it is fetched from. `name` is its directory under the libraries path. */
export interface LibraryDeclaration {
	name: string;
	source: LibrarySource;
	meta?: LibraryMeta;
}

/** A jsDelivr file a libraries file loads from the CDN instead of the libraries path. */
export interface CdnFile {
	ecosystem: 'npm' | 'gh';
	/** npm package name, or `owner/repo` for `gh`. */
	package: string;
	/** The version as written in the URL. Not checked to be exact here. */
	version: string;
	file: string;
}

/** One top-level entry of a libraries file: its references and what it declares. */
export interface LibraryBlock {
	/** Machine name of the module or theme, the base name of the libraries file. */
	module: string;
	file: string;
	/** `[name, file]` pairs for each `/libraries/<name>/<file>` reference in the entry. */
	refs: [string, string][];
	cdn: CdnFile[];
	/** The `remote` the entry declares, such as a GitHub repository URL. */
	remote?: string;
	meta: LibraryMeta;
}

/** The library references and declarations found in a tree. */
export interface Discovery {
	/** Files each library's `/libraries/` references name, relative to the library directory. */
	needed: Map<string, string[]>;
	/** Declarations read from `composer.libraries.json` files. */
	declared: LibraryDeclaration[];
	/** Every entry of every libraries file, in tree order. */
	blocks: LibraryBlock[];
	/** Files that did not parse. Drupal core ships one that is invalid on purpose. */
	warnings: { library: string; reason: string }[];
}

interface ComposerRepository {
	type?: string;
	package?: {
		name?: string;
		type?: string;
		version?: string;
		description?: string;
		license?: string | string[];
		extra?: { 'installer-name'?: string };
		dist?: { url?: string; shasum?: string };
	};
}

const NPM_TARBALL = /^https:\/\/registry\.npmjs\.org\/((?:@[^/]+%2[fF])?[^/]+)\/-\/[^/]+\.tgz$/;
const CDN =
	/^https:\/\/cdn\.jsdelivr\.net\/(npm|gh)\/((?:@[^/@]+\/)?[^/@]+(?:\/[^/@]+)?)@([^/]+)\/(.+)$/;

/** Reads every `*.libraries.yml` and `composer.libraries.json` in a tree. */
export async function discoverLibraries(
	entries: readonly Pick<TreeEntry, 'path'>[],
	read: (path: string) => Promise<Uint8Array>
): Promise<Discovery> {
	const needed = new Map<string, string[]>();
	const declared: LibraryDeclaration[] = [];
	const blocks: LibraryBlock[] = [];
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
			for (const block of blocksOf(text, path)) {
				blocks.push(block);
				for (const [name, file] of block.refs) {
					const files = needed.get(name) ?? [];
					if (!files.includes(file)) files.push(file);
					needed.set(name, files);
				}
			}
		} catch (error) {
			if (!(error instanceof BuildsmithError)) throw error;
			warnings.push({ library: path, reason: error.message });
		}
	}
	return { needed, declared, blocks, warnings };
}

/** The `/libraries/<name>/<file>` references in a libraries file, as `[name, file]` pairs. */
export function referencesOf(text: string, file: string): [string, string][] {
	return blocksOf(text, file).flatMap((block) => block.refs);
}

/** The entries of a libraries file, each with its references, CDN files and declared metadata. */
export function blocksOf(text: string, file: string): LibraryBlock[] {
	const doc = parseLibrariesYaml(text, file);
	const module = file.slice(file.lastIndexOf('/') + 1).replace(/\.libraries\.yml$/, '');
	const blocks: LibraryBlock[] = [];
	for (const library of Object.values(doc)) {
		if (library === null || typeof library !== 'object') continue;
		const { js, css, remote, version, license, homepage } = library as Record<string, unknown>;
		const block: LibraryBlock = { module, file, refs: [], cdn: [], meta: {} };
		const visit = (value: unknown) => {
			if (value === null || typeof value !== 'object') return;
			for (const [key, child] of Object.entries(value)) {
				if (key.startsWith('/libraries/')) {
					const [name, ...rest] = key.slice('/libraries/'.length).split('/');
					if (name !== undefined && rest.length > 0)
						block.refs.push([name, rest.join('/')]);
				} else if (key.startsWith('https://cdn.jsdelivr.net/')) {
					const cdn = CDN.exec(key);
					if (cdn) {
						block.cdn.push({
							ecosystem: cdn[1] as 'npm' | 'gh',
							package: cdn[2]!,
							version: cdn[3]!,
							file: cdn[4]!
						});
					}
				} else visit(child);
			}
		};
		visit(js);
		visit(css);
		if (typeof remote === 'string') block.remote = remote;
		if (version !== undefined) block.meta.version = String(version);
		const licenseName = (license as { name?: unknown } | undefined)?.name;
		if (typeof licenseName === 'string') block.meta.license = licenseName;
		if (typeof homepage === 'string') block.meta.homepage = homepage;
		blocks.push(block);
	}
	return blocks;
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
		const license = Array.isArray(pkg.license) ? pkg.license[0] : pkg.license;
		const meta: LibraryMeta = {
			...(pkg.version === undefined ? {} : { version: pkg.version }),
			...(license === undefined ? {} : { license }),
			...(pkg.description === undefined ? {} : { description: pkg.description })
		};
		const npm = NPM_TARBALL.exec(url);
		if (npm && pkg.version !== undefined) {
			const source: LibrarySource = {
				kind: 'npm',
				package: decodeURIComponent(npm[1]!),
				version: pkg.version
			};
			declared.push({ name, source, meta });
			continue;
		}
		const shasum = pkg.dist?.shasum;
		const integrity = shasum && /^[0-9a-f]{40}$/.test(shasum) ? sha1Sri(shasum) : undefined;
		declared.push({
			name,
			source: { kind: 'url', url, ...(integrity === undefined ? {} : { integrity }) },
			meta
		});
	}
	return declared;
}

function sha1Sri(hex: string): string {
	const bytes = Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
	return `sha1-${btoa(String.fromCharCode(...bytes))}`;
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
