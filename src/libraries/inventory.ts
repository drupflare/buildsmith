import { BudgetMeter, defaultBudget } from '../core/budget';
import { isBuildsmithError } from '../core/errors';
import type { Budget, Host, TreeEntry } from '../core/types';
import { publicHttpsRemote } from '../git/transport/http';
import {
	assertLibraryName,
	type CdnFile,
	type LibraryBlock,
	type LibraryDeclaration,
	type LibraryMeta,
	type LibrarySource
} from './declare';
import { gatherEvidence, levelOf, wantsOf, type Evidence, type Want } from './evidence';
import {
	NPM_REGISTRY,
	npmVersion,
	refusalOf,
	type NpmVersion,
	type SourceContext
} from './sources';

export interface ListLibrariesOptions {
	/** Reaches the npm registry for versions, digests and metadata. Without it, nothing is fetched. */
	host?: Pick<Host, 'fetch' | 'blobs'>;
	entries: readonly TreeEntry[];
	read(path: string): Promise<Uint8Array>;
	/** Tree directory the libraries go in. Default `libraries`. */
	libraries?: string;
	/** Sources the caller supplies. Each overrides a composer declaration of the same name. */
	declared?: readonly LibraryDeclaration[];
	/** Makes no request, so a source's digest and metadata are not read. */
	offline?: boolean;
	budget?: Budget;
	allowRemote?: (url: URL) => boolean;
	signal?: AbortSignal;
}

/**
 * One library a tree wants or could want. `id` is the library's name, which holds across trees.
 * `status` is `present` when the tree holds every file it names, `missing` when a source can supply
 * it, and `unavailable` when none can; `reason` says why.
 */
export interface LibraryItem {
	id: string;
	name: string;
	displayName: string;
	description: string | null;
	version: string | null;
	license: string | null;
	homepage: string | null;
	/** Set for a whole-package source, from the registry. Null otherwise. */
	unpackedBytes: number | null;
	fileCount: number | null;
	/** Null until the library is installed, since it is read from the files. */
	largestFileBytes: number | null;
	wantedBy: Want[];
	level: 'required' | 'optional';
	/** Tree directory the library goes in. */
	where: string;
	/** Files the tree names, relative to `where`. */
	files: string[];
	source: LibrarySource | null;
	status: 'present' | 'missing' | 'unavailable';
	reason?: string;
}

export interface LibraryInventory {
	/** `known` when the tree shows which modules it enables; `unknown` when it shows none. */
	enabled: 'known' | 'unknown';
	items: LibraryItem[];
	/** Files that name a module-local `node_modules` or `vendor` directory. */
	localDirs: Evidence['localDirs'];
	/** Files that did not parse. */
	warnings: { library: string; reason: string }[];
}

interface Choice {
	source: LibrarySource;
	meta: LibraryMeta;
}

/**
 * Lists the frontend libraries a tree wants, with the level each one has, the source it can come
 * from and its status. Works on a partial tree: a tree with no enablement evidence reports every
 * wanting module's libraries as required. The result is plain JSON.
 */
export async function listLibraries(options: ListLibrariesOptions): Promise<LibraryInventory> {
	const root = options.libraries ?? 'libraries';
	const evidence = await gatherEvidence(options.entries, options.read);
	const declared = new Map<string, LibraryDeclaration>();
	for (const decl of [...evidence.discovery.declared, ...(options.declared ?? [])]) {
		declared.set(decl.name, decl);
	}
	const cdns = evidence.discovery.blocks.flatMap((block) =>
		block.cdn.map((cdn) => ({ block, cdn }))
	);
	const names = new Set([
		...evidence.discovery.needed.keys(),
		...declared.keys(),
		...evidence.phpRefs.map((ref) => ref.name),
		...cdns.map(({ cdn }) => packageName(cdn))
	]);
	const present = new Set(options.entries.map((entry) => entry.path));
	const ctx: SourceContext | undefined =
		options.host && !options.offline
			? {
					host: options.host,
					meter: new BudgetMeter(options.budget ?? defaultBudget('economy')),
					allowRemote: options.allowRemote ?? publicHttpsRemote,
					...(options.signal ? { signal: options.signal } : {})
				}
			: undefined;
	const items: LibraryItem[] = [];
	const warnings = [...evidence.discovery.warnings];
	for (const name of [...names].sort()) {
		try {
			assertLibraryName(name);
		} catch (error) {
			if (!isBuildsmithError(error)) throw error;
			warnings.push({ library: name, reason: error.message });
			continue;
		}
		const wanted = [
			...new Set([
				...(evidence.discovery.needed.get(name) ?? []),
				...cdns.filter(({ cdn }) => packageName(cdn) === name).map(({ cdn }) => cdn.file)
			])
		];
		const where = `${root}/${name}`;
		const have =
			wanted.length > 0
				? wanted.every((file) => present.has(`${where}/${file}`))
				: [...present].some((path) => path.startsWith(`${where}/`));
		items.push(
			await itemOf({
				name,
				where,
				wanted,
				have,
				wants: wantsOf(name, evidence),
				choice: choose(name, declared.get(name), cdns, evidence),
				ctx
			})
		);
	}
	return {
		enabled: evidence.enabled === undefined ? 'unknown' : 'known',
		items,
		localDirs: evidence.localDirs,
		warnings
	};
}

const packageName = (cdn: CdnFile) => cdn.package.split('/').pop()!;

/**
 * The source a library is taken from, in order: a declaration (the caller's, then a composer one),
 * a jsDelivr npm file the libraries file loads, a module's exact package.json version, and the
 * GitHub remote of a libraries file entry.
 */
function choose(
	name: string,
	declared: LibraryDeclaration | undefined,
	cdns: { block: LibraryBlock; cdn: CdnFile }[],
	evidence: Evidence
): Choice | undefined {
	if (declared) return { source: declared.source, meta: declared.meta ?? {} };
	const npm = cdns.filter(({ cdn }) => cdn.ecosystem === 'npm' && packageName(cdn) === name);
	const first = npm[0];
	if (first && /^\d+\.\d+\.\d+$/.test(first.cdn.version)) {
		const version = first.cdn.version;
		const files = npm
			.filter((entry) => entry.cdn.version === version)
			.map((entry) => entry.cdn.file);
		return {
			source: {
				kind: 'npm',
				package: first.cdn.package,
				version,
				files: [...new Set(files)]
			},
			meta: first.block.meta
		};
	}
	const pkg = evidence.packages.find((entry) => entry.name === name);
	if (pkg) return { source: { kind: 'npm', package: name, version: pkg.version }, meta: {} };
	for (const block of evidence.discovery.blocks) {
		const repo = block.remote ? githubRepo(block.remote) : undefined;
		if (repo && block.meta.version && block.refs.some(([lib]) => lib === name)) {
			return {
				source: { kind: 'github', repo, ref: block.meta.version },
				meta: { ...block.meta, homepage: block.remote! }
			};
		}
	}
	return undefined;
}

const githubRepo = (remote: string) =>
	/^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(remote)?.[1];

interface ItemInput {
	name: string;
	where: string;
	wanted: string[];
	have: boolean;
	wants: Want[];
	choice: Choice | undefined;
	ctx: SourceContext | undefined;
}

async function itemOf(input: ItemInput): Promise<LibraryItem> {
	const { name, where, wanted, have, wants, choice, ctx } = input;
	let source: LibrarySource | null = choice?.source ?? null;
	let reason: string | undefined =
		source === null
			? 'no source declares this library; supply an npm name@version or an upload'
			: undefined;
	let doc: NpmVersion | undefined;
	if (source !== null) {
		const checked = await checkSource(source, ctx);
		source = checked.source;
		reason = checked.reason;
		doc = checked.doc;
	}
	const meta = choice?.meta ?? {};
	const whole = source?.kind === 'npm' && source.files === undefined;
	const status = have
		? 'present'
		: source !== null && reason === undefined
			? 'missing'
			: 'unavailable';
	return {
		id: name,
		name,
		displayName: name,
		description: doc?.description ?? null,
		version: doc?.version ?? (source?.kind === 'npm' ? source.version : meta.version) ?? null,
		license: doc?.license ?? meta.license ?? null,
		homepage: doc?.homepage ?? meta.homepage ?? null,
		unpackedBytes: whole ? (doc?.dist?.unpackedSize ?? null) : null,
		fileCount: whole ? (doc?.dist?.fileCount ?? null) : null,
		largestFileBytes: null,
		wantedBy: wants,
		level: levelOf(wants),
		where,
		files: wanted,
		source,
		status,
		...(status === 'unavailable' ? { reason } : {})
	};
}

/** The source with its digest filled in from the registry, or the reason it cannot be installed. */
async function checkSource(
	source: LibrarySource,
	ctx: SourceContext | undefined
): Promise<{ source: LibrarySource; reason?: string; doc?: NpmVersion }> {
	const refused = refusalOf(source);
	if (refused !== undefined) return { source, reason: refused };
	if (source.kind !== 'npm' || ctx === undefined) return { source };
	try {
		const doc = await npmVersion(
			ctx,
			source.package,
			source.version,
			source.registry ?? NPM_REGISTRY
		);
		const integrity = source.integrity ?? doc.dist?.integrity;
		if (integrity === undefined) {
			return { source, reason: 'the registry publishes no digest for this version', doc };
		}
		return { source: { ...source, integrity }, doc };
	} catch (error) {
		if (!isBuildsmithError(error)) throw error;
		return { source, reason: error.message };
	}
}
