import type { PatchSet } from '../composer/patches';
import { BuildsmithError } from '../core/errors';
import { drushMakePatchSet } from '../patches/drush-make';
import { assertSafePath } from '../storage/manifest';
import type { MakeEntry, MakeWarning } from './parse';
import type { ResolvedMake } from './resolve';

export type PlanKind = 'core' | 'module' | 'theme' | 'profile' | 'theme_engine' | 'library';

/** How the entry is pinned. `none` means nothing pins it; the plan keeps it with a warning. */
export interface PlanPin {
	kind: 'revision' | 'tag' | 'branch' | 'release' | 'archive' | 'none';
	value?: string;
}

/** One project or library, ready to fetch and place. */
export interface PlanEntry {
	name: string;
	kind: PlanKind;
	/** The drupal.org release name, such as `views-7.x-3.0` or `drupal-7.82`. */
	release?: string;
	version?: string;
	/** `drupal-org` takes the release from update data; `git` and `file` take a URL. */
	download: 'drupal-org' | 'git' | 'file';
	pin: PlanPin;
	url?: string;
	subdir?: string;
	directoryName: string;
	/** Path inside the materialized tree, relative to its root. */
	destination: string;
	overwrite?: string;
	/** The make file that last set this entry. */
	file: string;
	/** Option names kept by the reader but not acted on. */
	unhandled: string[];
}

export interface PlanOptions {
	/**
	 * Maps a drupal.org release to its tarball URL. Defaults to
	 * `https://ftp.drupal.org/files/projects/<release>.tar.gz`. An override that returns nothing
	 * lists the entry in `unresolved`.
	 */
	tarballUrl?(ref: { name: string; release: string; version: string }): string | undefined;
}

/** The explicit graph and materialization plan for a resolved make. */
export interface MakePlan {
	core?: PlanEntry;
	/** The core branch the make names, such as `7.x`; drupal.org release data is read per branch. */
	branch: string;
	projects: PlanEntry[];
	libraries: PlanEntry[];
	/** Patches per entry, keyed by `patchKeyOf`: project name, core included. */
	patches: PatchSet;
	/** Entries with no pin. Each is kept, with a `kept` warning. */
	unpinned: string[];
	/** Entries with no URL the caller's `tarballUrl` could supply. */
	unresolved: string[];
	/** Resolve warnings, the entries left out as `skipped`, and a `kept` warning per unpinned entry. */
	warnings: MakeWarning[];
}

/** drupal.org's file host; contrib and core tarballs share this layout (checked by HEAD requests). */
export function defaultTarballUrl({ release }: { release: string }): string {
	return `https://ftp.drupal.org/files/projects/${release}.tar.gz`;
}

/** The key a patch set uses for an entry; libraries sit apart from projects of the same name. */
export function patchKeyOf(entry: Pick<PlanEntry, 'name' | 'kind'>): string {
	return entry.kind === 'library' ? `library:${entry.name}` : entry.name;
}

/** git.drupal.org answers each project path with a redirect here, and the transport refuses redirects. */
function gitRemote(url: string): string {
	return url.replace(
		/^https:\/\/git\.drupal\.org\/project\//,
		'https://git.drupalcode.org/project/'
	);
}

const TYPE_DIR: Record<string, string> = {
	module: 'modules',
	theme: 'themes',
	profile: 'profiles',
	theme_engine: 'themes/engines'
};
const VERSION = /^(\d+\.x|\d+(\.\d+)*([-.][A-Za-z0-9.-]+)?)$/;

/** The release name for a version, or undefined when the version is not a release. Throws with no core. */
function releaseOf(name: string, version: string, core: string): string | undefined {
	if (core === '') {
		throw new BuildsmithError(
			'Unsatisfiable',
			`${name} needs a core branch to name its release`,
			{
				stage: 'plan',
				remedy: 'set core = 7.x (or the matching branch) in the make file'
			}
		);
	}
	const stripped = version.startsWith(`${core}-`) ? version.slice(core.length + 1) : version;
	if (!VERSION.test(stripped)) return undefined;
	const dev = /^\d+\.x$/.test(stripped) ? `${stripped}-dev` : stripped;
	return `${name}-${core}-${dev}`;
}

function pinOf(entry: MakeEntry, download: PlanEntry['download']): PlanPin {
	const block = entry.download;
	if (download === 'git') {
		if (block?.revision) return { kind: 'revision', value: block.revision };
		if (block?.tag) return { kind: 'tag', value: block.tag };
		if (block?.branch) return { kind: 'branch', value: block.branch };
		return { kind: 'none' };
	}
	if (download === 'file' && block?.url !== undefined)
		return { kind: 'archive', value: block.url };
	return { kind: 'none' };
}

function kindOf(entry: MakeEntry, isLibrary: boolean): PlanKind | undefined {
	if (isLibrary) return 'library';
	const type = entry.type ?? 'module';
	if (type in TYPE_DIR || type === 'core') return type as PlanKind;
	return undefined;
}

function downloadOf(entry: MakeEntry): PlanEntry['download'] | undefined {
	const type = entry.download?.type;
	if (entry.download === undefined) return 'drupal-org';
	if (type === undefined) return entry.download.url === undefined ? 'drupal-org' : 'git';
	if (type === 'git') return 'git';
	if (type === 'file' || type === 'get') return 'file';
	return undefined;
}

/** A plan-level warning for one entry. Its text is the entry name. */
function warningOf(entry: MakeEntry, action: MakeWarning['action'], reason: string): MakeWarning {
	return { file: entry.file, line: entry.line, text: entry.name, action, reason };
}

/** Why the plan cannot place an entry, or undefined when it can. */
function unreadable(entry: MakeEntry, isLibrary: boolean, core: string): string | undefined {
	const kind = kindOf(entry, isLibrary);
	if (kind === undefined) {
		return `type ${entry.type} is not read; use module, theme, profile, theme_engine or core`;
	}
	const download = downloadOf(entry);
	if (download === undefined) {
		return `download type ${entry.download?.type} is not read; use git, file or get`;
	}
	const version = entry.version;
	if (
		download === 'drupal-org' &&
		kind !== 'core' &&
		version !== undefined &&
		core !== '' &&
		releaseOf(entry.name, version, core) === undefined
	) {
		return `version ${version} is not a release`;
	}
	return undefined;
}

/**
 * Builds the plan for a resolved make: core, projects, libraries, their pins, destinations,
 * release names and patches. An entry the plan cannot place (an unknown type, a download type other
 * than git, file or get, or a version that is not a release) is left out and listed in `warnings`
 * with action `skipped`. Branch-only git entries are kept, listed in `unpinned`, and each gets a
 * `kept` warning. Throws `Unsatisfiable` for a drupal.org release with no core branch, and
 * `PolicyDenied` for a destination that leaves the tree.
 */
export function makePlan(resolved: ResolvedMake, options: PlanOptions = {}): MakePlan {
	const core = resolved.core ?? '';
	const unresolved: string[] = [];
	const unpinned: string[] = [];
	const skipped: MakeWarning[] = [];
	const kept: MakeWarning[] = [];

	const readable = (entries: Map<string, MakeEntry>, isLibrary: boolean): MakeEntry[] => {
		const out: MakeEntry[] = [];
		for (const raw of entries.values()) {
			const entry =
				raw.version === undefined && raw.download?.full_version !== undefined
					? { ...raw, version: raw.download.full_version }
					: raw;
			const why = unreadable(entry, isLibrary, core);
			if (why === undefined) out.push(entry);
			else skipped.push(warningOf(entry, 'skipped', why));
		}
		return out;
	};
	const projectEntries = readable(resolved.projects, false);
	const libraryEntries = readable(resolved.libraries, true);

	const build = (entry: MakeEntry, isLibrary: boolean): PlanEntry => {
		const kind = kindOf(entry, isLibrary) as PlanKind;
		const download = downloadOf(entry) as PlanEntry['download'];
		const directoryName = entry.directoryName ?? entry.name;
		const release =
			download === 'drupal-org' && entry.version !== undefined
				? kind === 'core'
					? `drupal-${entry.version}`
					: releaseOf(entry.name, entry.version, core)
				: undefined;
		const pin: PlanPin =
			download === 'drupal-org'
				? { kind: 'release', value: entry.version }
				: pinOf(entry, download);
		if (download === 'git' && pin.kind !== 'revision' && pin.kind !== 'tag') {
			unpinned.push(entry.name);
			kept.push(
				warningOf(entry, 'kept', `${entry.name} is a git download with no revision or tag`)
			);
		}
		let url = entry.download?.url;
		if (download === 'git' && url === undefined && !isLibrary) {
			url = `https://git.drupalcode.org/project/${entry.name}.git`;
		}
		if (download === 'git' && url !== undefined) url = gitRemote(url);
		if (download === 'drupal-org') {
			url =
				release !== undefined && entry.version !== undefined
					? (options.tarballUrl ?? defaultTarballUrl)({
							name: entry.name,
							release,
							version: entry.version
						})
					: undefined;
			if (url === undefined) unresolved.push(entry.name);
		}
		const destination = isLibrary
			? `${entry.destination ?? 'libraries'}/${directoryName}`
			: [kind === 'core' ? '' : TYPE_DIR[kind], entry.subdir, directoryName]
					.filter((part) => part !== undefined && part !== '')
					.join('/');
		return {
			name: entry.name,
			kind,
			release,
			version: entry.version,
			download,
			pin,
			url,
			subdir: entry.subdir,
			directoryName,
			destination: kind === 'core' ? '.' : destination,
			overwrite: entry.overwrite,
			file: entry.file,
			unhandled: entry.unhandled
		};
	};

	const coreEntry = projectEntries.find((entry) => entry.name === 'drupal');
	const corePlan = coreEntry?.type === 'core' ? build(coreEntry, false) : undefined;
	const projects = projectEntries
		.filter((entry) => entry !== coreEntry || corePlan === undefined)
		.map((entry) => build(entry, false));
	const libraries = libraryEntries.map((entry) => build(entry, true));

	for (const entry of [corePlan, ...projects, ...libraries]) {
		if (entry !== undefined && entry.kind !== 'core') assertSafePath(entry.destination);
	}

	const patches: PatchSet = new Map([
		...drushMakePatchSet(projectEntries),
		...drushMakePatchSet(
			libraryEntries.map((entry) => ({ ...entry, name: `library:${entry.name}` }))
		)
	]);
	const rank = (file: string) => {
		const index = resolved.files.indexOf(file);
		return index < 0 ? resolved.files.length : index;
	};
	const warnings = [...resolved.warnings, ...skipped, ...kept].sort(
		(a, b) => rank(a.file) - rank(b.file) || (a.line ?? 0) - (b.line ?? 0)
	);
	return {
		core: corePlan,
		branch: core,
		projects,
		libraries,
		patches,
		unpinned,
		unresolved,
		warnings
	};
}
