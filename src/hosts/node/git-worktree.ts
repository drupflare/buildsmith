import { unzlibSync, zlibSync } from 'fflate';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { BudgetMeter, defaultBudget } from '../../core/budget';
import { BuildsmithError, isBuildsmithError } from '../../core/errors';
import { createHasher, fromHex, gitObjectId, toHex } from '../../core/hash';
import type { Budget, CredentialProvider } from '../../core/types';
import { readPack, type PackObject, type PackObjectType } from '../../git/pack';
import {
	buildLsRefsRequest,
	parseCapabilityAdvertisement,
	parseLsRefs,
	parseRefAdvertisement,
	type RefListing
} from '../../git/refs';
import { buildUploadPackRequest } from '../../git/request';
import { demuxSideband } from '../../git/sideband';
import { createHttpGitTransport, publicHttpsRemote } from '../../git/transport/http';
import { parseCommitObject, parseTreeObject } from '../../git/trees';
import { createMemoryBlobStore } from '../../storage/cas';
import { createIgnore, type IgnoreSource } from './git-ignore';
import { assertSafeName, type FileMode, type WorktreeFiles } from './worktree-files';
import { openPacks, type PackReader } from './worktree-packs';

/** Options for calls that reach a remote. */
export interface RemoteOptions {
	/** The fetch for https remotes. Defaults to the global fetch. */
	fetch?: typeof fetch;
	/** Millisecond clock for the budget. Defaults to Date.now. */
	clock?: () => number;
	/** Host policy for https remotes. Defaults to `publicHttpsRemote`. */
	allowRemote?: (url: URL) => boolean;
	/** Credentials for https remotes. Defaults to none. */
	credentials?: CredentialProvider;
	/** Limits for the call. Defaults to the latency budget. */
	budget?: Budget;
}

/** Options for calls that act on a working copy. */
export interface WorktreeOptions extends RemoteOptions {
	files: WorktreeFiles;
}

/** Options for {@link cloneWorktree}. */
export interface CloneOptions extends WorktreeOptions {
	/** An https URL, or an absolute path to a repository on this machine. */
	remote: string;
	/** The branch to check out. Defaults to the branch the remote's HEAD names. */
	branch?: string;
}

export interface CloneResult {
	branch: string;
	commit: string;
}

export interface FetchResult {
	/** The commit the remote's branch points at. */
	commit: string;
	/** Tag names without the `refs/tags/` prefix. */
	tags: string[];
}

export interface UpdateResult {
	from: string;
	to: string;
}

/**
 * One line of porcelain status. `x` is the index column and `y` the worktree column, as git
 * prints them: a space for none, `M`, `A`, `D`, and `?` for an untracked file.
 */
export interface StatusEntry {
	x: string;
	y: string;
	path: string;
}

export interface HeadState {
	branch: string;
	commit: string;
}

export interface RemoteTag {
	/** Tag name without the `refs/tags/` prefix. */
	name: string;
	/** The object the tag ref holds: the tag object for an annotated tag, else the commit. */
	object: string;
}

type Mode = FileMode | '160000';
interface Entry {
	mode: Mode;
	oid: string;
}

interface Source {
	refs(): Promise<RefListing>;
	/** Objects reachable from `wants` and not from `haves`. A local source yields every object. */
	objects(wants: readonly string[], haves: readonly string[]): AsyncIterable<PackObject>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const OID = /^[0-9a-f]{40}$/;
const OBJECT_TYPES: readonly string[] = ['commit', 'tree', 'blob', 'tag'];

/**
 * Clones a remote into an empty directory without native git. The working copy holds every object
 * of the history as a loose object, so native git reads it, and `.git/index` matches the checkout.
 */
export async function cloneWorktree(options: CloneOptions): Promise<CloneResult> {
	const { files, remote } = options;
	if ((await files.list()).length > 0)
		throw new BuildsmithError('Conflict', 'the directory is not empty', {
			stage: 'fetch',
			remedy: 'clone into an empty directory'
		});

	const source = openSource(remote, options, meterFor(options));
	const listing = await source.refs();
	const branch = options.branch ?? defaultBranch(listing, remote);
	if (!safeRef(`refs/heads/${branch}`)) throw unsafeName(branch);
	const tip = listing.refs.get(`refs/heads/${branch}`);
	if (!tip)
		throw new BuildsmithError('Unsatisfiable', `${remote} has no branch ${branch}`, {
			stage: 'fetch',
			remedy: 'check the branch name'
		});
	const tags = tagsOf(listing);

	await receive(files, source, unique([tip, ...tags.map(([, oid]) => oid)]), []);
	// the whole tree is checked here, before any ref or checkout file is written
	const packs = openPacks(files);
	const tree = await flatten(files, packs, tip);
	await writeRef(files, `refs/heads/${branch}`, tip);
	await writeRef(files, `refs/remotes/origin/${branch}`, tip);
	for (const [name, oid] of tags) await writeRef(files, name, oid);
	await files.write('.git/HEAD', encoder.encode(`ref: refs/heads/${branch}\n`), '100644');
	await files.write('.git/config', encoder.encode(configText(remote, branch)), '100644');
	await applyTree(files, packs, new Map(), tree);
	return { branch, commit: tip };
}

/**
 * Fetches the remote's branch and tags into the working copy's objects and remote-tracking refs.
 * The checkout is not touched, so a dirty tree does not block a fetch.
 */
export async function fetchWorktree(options: WorktreeOptions): Promise<FetchResult> {
	const { files } = options;
	const branch = await headBranch(files);
	const remote = await remoteUrl(files);
	const source = openSource(remote, options, meterFor(options));
	const listing = await source.refs();
	const tip = listing.refs.get(`refs/heads/${branch}`);
	if (!tip)
		throw new BuildsmithError('Unsatisfiable', `${remote} has no branch ${branch}`, {
			stage: 'fetch',
			remedy: 'check the branch name'
		});
	const tags = tagsOf(listing);
	const haves = [
		await readRef(files, `refs/heads/${branch}`),
		await readRef(files, `refs/remotes/origin/${branch}`)
	].filter((oid): oid is string => oid !== null);

	await receive(files, source, unique([tip, ...tags.map(([, oid]) => oid)]), unique(haves));
	await writeRef(files, `refs/remotes/origin/${branch}`, tip);
	for (const [name, oid] of tags) await writeRef(files, name, oid);
	return { commit: tip, tags: tags.map(([name]) => name.slice('refs/tags/'.length)) };
}

/**
 * Fetches, then moves the checked-out branch forward when the remote's branch descends from it.
 * Refuses a dirty tree before fetching, and refuses anything that is not a fast-forward.
 */
export async function updateWorktree(options: WorktreeOptions): Promise<UpdateResult> {
	const { files } = options;
	const packs = openPacks(files);
	const scan = await scanWorktree(files, packs);
	if (statusOf(scan).some((entry) => entry.x !== '?'))
		throw new BuildsmithError('Conflict', 'the working tree has changes', {
			stage: 'extract',
			remedy: 'commit, stash or remove the changes before updating'
		});
	const { branch, commit: from } = await worktreeHead(files);
	const { commit: to } = await fetchWorktree(options);
	if (to === from) return { from, to };
	if (!(await reaches(files, packs, to, from)))
		throw new BuildsmithError('Conflict', `${to} does not descend from ${from}`, {
			stage: 'extract',
			remedy: 'only fast-forward updates are applied; merge or rebase outside buildsmith'
		});

	// both trees are checked before the checkout changes
	const before = await flatten(files, packs, from);
	const after = await flatten(files, packs, to);
	refuseUntrackedInTheWay(scan, before, after);
	await applyTree(files, packs, before, after);
	await writeRef(files, `refs/heads/${branch}`, to);
	return { from, to };
}

/** The porcelain v1 status of a working copy, in path order. Empty when the tree is clean. */
export async function worktreeStatus(files: WorktreeFiles): Promise<StatusEntry[]> {
	return statusOf(await scanWorktree(files, openPacks(files)));
}

interface Scan {
	head: Map<string, Entry>;
	index: Map<string, Entry>;
	/** Every file on disk. Only the files the index names carry an object ID. */
	work: Map<string, Entry>;
	ignored: (path: string, isDir: boolean) => boolean;
}

async function scanWorktree(files: WorktreeFiles, packs: PackReader): Promise<Scan> {
	const head = await committedTree(files, packs);
	const index = await readIndex(files);
	const listing = (await files.list()).filter(
		({ path }) => path !== '.git' && !path.startsWith('.git/')
	);
	const work = new Map<string, Entry>();
	for (const { path, mode } of listing) {
		const oid = index.has(path)
			? gitObjectId('blob', (await files.read(path)) ?? new Uint8Array())
			: '';
		work.set(path, { mode, oid });
	}
	return {
		head,
		index,
		work,
		ignored: await ignoreRules(
			files,
			listing.map((e) => e.path)
		)
	};
}

function statusOf({ head, index, work, ignored }: Scan): StatusEntry[] {
	const paths = sortPaths(new Set([...head.keys(), ...index.keys(), ...work.keys()]));
	const out: StatusEntry[] = [];
	const untracked: string[] = [];
	for (const path of paths) {
		const h = head.get(path);
		const i = index.get(path);
		const w = work.get(path);
		if (!i && w) {
			if (!ignored(path, false)) untracked.push(path);
			continue;
		}
		let x = ' ';
		let y = ' ';
		if (h && !i) x = 'D';
		else if (!h && i) x = 'A';
		else if (h && i && !same(h, i)) x = 'M';
		if (i && i.mode !== '160000') {
			if (!w) y = 'D';
			else if (!same(w, i)) y = 'M';
		}
		if (x !== ' ' || y !== ' ') out.push({ x, y, path });
	}
	return [...out, ...collapseUntracked(untracked, index)];
}

/**
 * Untracked paths as `git status` lists them: the highest directory with no tracked file under it
 * is one `dir/` entry, and any other untracked file is listed alone.
 */
function collapseUntracked(paths: string[], index: Map<string, Entry>): StatusEntry[] {
	const tracked = new Set<string>();
	for (const path of index.keys()) for (const dir of ancestorsOf(path)) tracked.add(dir);
	const shown = new Set<string>();
	for (const path of paths) {
		const top = ancestorsOf(path).find((dir) => !tracked.has(dir));
		shown.add(top === undefined ? path : `${top}/`);
	}
	return sortPaths(shown).map((path) => ({ x: '?', y: '?', path }));
}

/** The directories above a path, highest first. */
function ancestorsOf(path: string): string[] {
	const parts = path.split('/');
	const out: string[] = [];
	for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
	return out;
}

/** The ignore rules a working copy's files declare: each `.gitignore`, then `.git/info/exclude`. */
async function ignoreRules(
	files: WorktreeFiles,
	paths: string[]
): Promise<(path: string, isDir: boolean) => boolean> {
	const sources: IgnoreSource[] = [];
	const found = paths
		.filter((path) => path === '.gitignore' || path.endsWith('/.gitignore'))
		.sort((a, b) => b.split('/').length - a.split('/').length);
	for (const path of found) {
		const base = path === '.gitignore' ? '' : path.slice(0, -'/.gitignore'.length);
		sources.push({ base, text: decoder.decode((await files.read(path)) ?? new Uint8Array()) });
	}
	const exclude = await files.read('.git/info/exclude');
	sources.push({ base: '', text: exclude ? decoder.decode(exclude) : '' });
	return createIgnore(sources);
}

/** Prints status entries the way `git status --porcelain` does. */
export function formatPorcelain(entries: readonly StatusEntry[]): string {
	return entries.map((entry) => `${entry.x}${entry.y} ${entry.path}\n`).join('');
}

/** The branch a working copy has checked out and the commit it points at. */
export async function worktreeHead(files: WorktreeFiles): Promise<HeadState> {
	const branch = await headBranch(files);
	const commit = await readRef(files, `refs/heads/${branch}`);
	if (!commit)
		throw new BuildsmithError('Unsatisfiable', `branch ${branch} has no commit`, {
			stage: 'extract',
			remedy: 'fetch or clone the branch first'
		});
	return { branch, commit };
}

/** The subject of the checked-out commit: its first paragraph with line breaks folded to spaces. */
export async function lastCommitSubject(files: WorktreeFiles): Promise<string> {
	const { commit } = await worktreeHead(files);
	const { data } = await readObject(files, openPacks(files), commit, 'commit');
	const message = decoder.decode(data);
	const body = message.slice(message.indexOf('\n\n') + 2);
	return (body.split('\n\n', 1)[0] ?? '').replace(/\n/g, ' ').trim();
}

/** The tags a remote lists, in name order. Asks the remote only for refs; no objects move. */
export async function remoteTags(
	remote: string,
	options: RemoteOptions = {}
): Promise<RemoteTag[]> {
	const listing = await openSource(remote, options, meterFor(options)).refs();
	return tagsOf(listing).map(([name, object]) => ({
		name: name.slice('refs/tags/'.length),
		object
	}));
}

// #region remote sources

function meterFor(options: RemoteOptions): BudgetMeter {
	return new BudgetMeter(options.budget ?? defaultBudget(), options.clock ?? Date.now);
}

function openSource(remote: string, options: RemoteOptions, meter: BudgetMeter): Source {
	if (/[\x00-\x20\x7f]/.test(remote))
		throw new TypeError('A remote may not hold control characters or spaces');
	if (isAbsolute(remote)) return localSource(remote, meter);
	if (remote.startsWith('https://')) return httpsSource(remote, options, meter);
	throw new TypeError('A remote is an https URL or an absolute path');
}

function httpsSource(remote: string, options: RemoteOptions, meter: BudgetMeter): Source {
	const nodeFetch = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> =>
		globalThis.fetch(input, init);
	const transport = createHttpGitTransport({
		fetch: options.fetch ?? (nodeFetch as typeof fetch),
		credentials: options.credentials ?? { lease: async () => null },
		allowRemote: options.allowRemote ?? publicHttpsRemote,
		maxBytes: Math.max(1, meter.budget.maxTransferBytes - meter.used.transfer),
		onBytes: (bytes) => meter.spend('transfer', bytes)
	});
	let version: 0 | 2 = 2;
	return {
		async refs() {
			meter.spend('requests');
			try {
				await parseCapabilityAdvertisement(
					await transport.discover(remote, { version: 2 })
				);
				meter.spend('requests');
				return await parseLsRefs(
					await transport.upload(
						remote,
						buildLsRefsRequest({
							refPrefixes: ['HEAD', 'refs/heads/', 'refs/tags/'],
							peel: true,
							symrefs: true
						}),
						{ version: 2 }
					)
				);
			} catch (error) {
				if (!isBuildsmithError(error, 'UnsupportedFeature')) throw error;
			}
			version = 0;
			meter.spend('requests');
			return parseRefAdvertisement(await transport.discover(remote, { version: 0 }));
		},
		async *objects(wants, haves) {
			meter.spend('requests');
			const body = await transport.upload(
				remote,
				buildUploadPackRequest({ version, wants: [...wants], haves: [...haves] }),
				{ version }
			);
			yield* readPack(body.pipeThrough(demuxSideband()), {
				meter,
				spill: createMemoryBlobStore()
			});
		}
	};
}

function localSource(path: string, meter: BudgetMeter): Source {
	return {
		async refs() {
			const gitDir = await gitDirOf(path);
			const refs = new Map<string, string>();
			const packed = await readFile(join(gitDir, 'packed-refs'), 'utf8').catch(() => '');
			for (const line of packed.split('\n')) {
				const match = /^([0-9a-f]{40}) (\S+)$/.exec(line);
				if (match) refs.set(match[2]!, match[1]!);
			}
			for (const [name, oid] of await looseRefs(gitDir, 'refs')) refs.set(name, oid);
			const head = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
			const target = /^ref: (\S+)$/.exec(head)?.[1];
			const oid = target ? refs.get(target) : undefined;
			const listing: RefListing = { refs, peeled: new Map() };
			if (target && oid) listing.head = { target, oid };
			return listing;
		},
		async *objects() {
			const objects = join(await gitDirOf(path), 'objects');
			for (const fan of await namesIn(objects)) {
				if (!/^[0-9a-f]{2}$/.test(fan)) continue;
				for (const rest of await namesIn(join(objects, fan))) {
					const oid = `${fan}${rest}`;
					const bytes = new Uint8Array(await readFile(join(objects, fan, rest)));
					const { type, data, size } = decodeLoose(bytes, oid);
					yield { oid, type, size, offset: 0, data };
				}
			}
			for (const file of await namesIn(join(objects, 'pack'))) {
				if (!file.endsWith('.pack')) continue;
				const stream = Readable.toWeb(
					createReadStream(join(objects, 'pack', file))
				) as unknown as ReadableStream<Uint8Array>;
				yield* readPack(stream, { meter, spill: createMemoryBlobStore() });
			}
		}
	};
}

// #endregion

// #region objects and refs

/** Fetches objects the working copy lacks and writes each as a loose object. */
async function receive(
	files: WorktreeFiles,
	source: Source,
	wants: readonly string[],
	haves: readonly string[]
): Promise<void> {
	for await (const object of source.objects(wants, haves)) {
		if (!object.data) continue;
		const path = objectPath(object.oid);
		if ((await files.read(path)) !== null) continue;
		await files.write(path, looseBytes(object.type, object.data), '100644');
	}
}

function objectPath(oid: string): string {
	return `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
}

function looseBytes(type: PackObjectType, data: Uint8Array): Uint8Array {
	const header = encoder.encode(`${type} ${data.byteLength}\0`);
	const raw = new Uint8Array(header.byteLength + data.byteLength);
	raw.set(header);
	raw.set(data, header.byteLength);
	return zlibSync(raw);
}

/** Decodes a loose object and checks it hashes to the ID it is stored under. */
function decodeLoose(
	bytes: Uint8Array,
	oid: string
): { type: PackObjectType; data: Uint8Array; size: number } {
	const raw = unzlibSync(bytes);
	const nul = raw.indexOf(0);
	if (nul < 0)
		throw new BuildsmithError('IntegrityMismatch', `object ${oid} has no header`, {
			stage: 'extract'
		});
	const [type, size] = decoder.decode(raw.subarray(0, nul)).split(' ');
	const data = raw.subarray(nul + 1);
	if (!OBJECT_TYPES.includes(type!) || Number(size) !== data.byteLength)
		throw new BuildsmithError('IntegrityMismatch', `object ${oid} has a bad header`, {
			stage: 'extract'
		});
	const kind = type as PackObjectType;
	if (gitObjectId(kind, data) !== oid)
		throw new BuildsmithError('IntegrityMismatch', `object ${oid} does not match its content`, {
			stage: 'extract'
		});
	return { type: kind, data, size: data.byteLength };
}

async function readObject(
	files: WorktreeFiles,
	packs: PackReader,
	oid: string,
	type: PackObjectType
): Promise<{ type: PackObjectType; data: Uint8Array }> {
	const bytes = await files.read(objectPath(oid));
	if (bytes === null) {
		const packed = await packs.read(oid);
		if (packed === null)
			throw new BuildsmithError('Unsatisfiable', `object ${oid} is not in the working copy`, {
				stage: 'extract',
				remedy: 'fetch the working copy again'
			});
		if (packed.type !== type)
			throw new BuildsmithError('IntegrityMismatch', `object ${oid} is not a ${type}`, {
				stage: 'extract'
			});
		return packed;
	}
	const decoded = decodeLoose(bytes, oid);
	if (decoded.type !== type)
		throw new BuildsmithError('IntegrityMismatch', `object ${oid} is not a ${type}`, {
			stage: 'extract'
		});
	return decoded;
}

/** Walks commits back from `from`, looking for `goal`. Full history is present, so this is exact. */
async function reaches(
	files: WorktreeFiles,
	packs: PackReader,
	from: string,
	goal: string
): Promise<boolean> {
	const seen = new Set([from]);
	const pending = [from];
	while (pending.length > 0) {
		const oid = pending.pop()!;
		if (oid === goal) return true;
		const { data } = await readObject(files, packs, oid, 'commit');
		for (const parent of parseCommitObject(data).parents) {
			if (seen.has(parent)) continue;
			seen.add(parent);
			pending.push(parent);
		}
	}
	return false;
}

/** The files of a commit's tree, by path. Gitlinks are kept as entries with their commit IDs. */
async function flatten(
	files: WorktreeFiles,
	packs: PackReader,
	commit: string
): Promise<Map<string, Entry>> {
	const { data } = await readObject(files, packs, commit, 'commit');
	const out = new Map<string, Entry>();
	const visit = async (tree: string, prefix: string): Promise<void> => {
		const { data: body } = await readObject(files, packs, tree, 'tree');
		for (const entry of parseTreeObject(body)) {
			assertSafeName(entry.name);
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.mode === '40000') await visit(entry.oid, path);
			else out.set(path, { mode: modeOf(entry.mode), oid: entry.oid });
		}
	};
	await visit(parseCommitObject(data).tree, '');
	return out;
}

async function committedTree(files: WorktreeFiles, packs: PackReader): Promise<Map<string, Entry>> {
	const branch = await headBranch(files);
	const commit = await readRef(files, `refs/heads/${branch}`);
	return commit ? flatten(files, packs, commit) : new Map();
}

// #endregion

// #region checkout and index

/**
 * Refuses an update when an untracked file is where the incoming tree writes a path, or where it
 * writes a directory. An ignored file at a path the tree writes is overwritten, as native git does.
 */
function refuseUntrackedInTheWay(
	scan: Scan,
	before: Map<string, Entry>,
	after: Map<string, Entry>
): void {
	const onDisk = new Set([...scan.work.keys()].filter((path) => !scan.index.has(path)));
	const dirsWithFiles = new Set([...onDisk].flatMap((path) => ancestorsOf(path)));
	for (const [path, entry] of after) {
		const prior = before.get(path);
		if (prior && same(prior, entry)) continue;
		const blocked =
			dirsWithFiles.has(path) ||
			ancestorsOf(path).some((dir) => onDisk.has(dir)) ||
			(onDisk.has(path) && !scan.ignored(path, false));
		if (blocked)
			throw new BuildsmithError('Conflict', `an untracked file is in the way of ${path}`, {
				stage: 'extract',
				remedy: 'move or remove the untracked file; ignored files are overwritten'
			});
	}
}

/** Moves the checkout from one tree to another and rewrites the index. The caller checked it is clean. */
async function applyTree(
	files: WorktreeFiles,
	packs: PackReader,
	from: Map<string, Entry>,
	to: Map<string, Entry>
): Promise<void> {
	for (const path of from.keys()) if (!to.has(path)) await files.remove(path);
	for (const [path, entry] of to) {
		const before = from.get(path);
		if (before && same(before, entry)) continue;
		if (before) await files.remove(path);
		if (entry.mode === '160000') await files.mkdir(path);
		else
			await files.write(
				path,
				(await readObject(files, packs, entry.oid, 'blob')).data,
				entry.mode
			);
	}
	await writeIndex(files, to);
}

/**
 * Writes a version 2 index. Stat fields are zero, so native git and this module both compare
 * content on every status instead of trusting a stat cache.
 */
async function writeIndex(files: WorktreeFiles, entries: Map<string, Entry>): Promise<void> {
	const names = sortPaths(new Set(entries.keys()));
	const header = new Uint8Array(12);
	const headerView = new DataView(header.buffer);
	header.set(encoder.encode('DIRC'));
	headerView.setUint32(4, 2);
	headerView.setUint32(8, names.length);

	const parts: Uint8Array[] = [header];
	for (const name of names) {
		const entry = entries.get(name)!;
		const bytes = encoder.encode(name);
		const part = new Uint8Array((62 + bytes.byteLength + 8) & ~7);
		const view = new DataView(part.buffer);
		view.setUint32(24, parseInt(entry.mode, 8));
		part.set(fromHex(entry.oid), 40);
		view.setUint16(60, Math.min(bytes.byteLength, 0xfff));
		part.set(bytes, 62);
		parts.push(part);
	}
	const body = concat(parts);
	const hasher = createHasher('sha1');
	hasher.update(body);
	await files.write('.git/index', concat([body, hasher.digest()]), '100644');
}

/** The index as entries by path. A missing index is an empty one. */
async function readIndex(files: WorktreeFiles): Promise<Map<string, Entry>> {
	const out = new Map<string, Entry>();
	const bytes = await files.read('.git/index');
	if (bytes === null) return out;
	if (decoder.decode(bytes.subarray(0, 4)) !== 'DIRC')
		throw new BuildsmithError('IntegrityMismatch', 'the index is not a git index', {
			stage: 'inspect'
		});
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const version = view.getUint32(4);
	if (version !== 2)
		throw new BuildsmithError('UnsupportedFeature', `index version ${version} is not read`, {
			stage: 'inspect',
			remedy: 'write the index with version 2, as this module does'
		});

	let at = 12;
	for (let i = 0; i < view.getUint32(8); i++) {
		const nameStart = at + 62;
		const nameEnd = bytes.indexOf(0, nameStart);
		out.set(decoder.decode(bytes.subarray(nameStart, nameEnd)), {
			mode: modeOfIndex(view.getUint32(at + 24)),
			oid: toHex(bytes.subarray(at + 40, at + 60))
		});
		at += (62 + (nameEnd - nameStart) + 8) & ~7;
	}
	return out;
}

// #endregion

// #region config, refs and names

async function headBranch(files: WorktreeFiles): Promise<string> {
	const bytes = await files.read('.git/HEAD');
	const match = /^ref: refs\/heads\/(.+)\n?$/.exec(bytes ? decoder.decode(bytes) : '');
	if (!match)
		throw new BuildsmithError(
			'UnsupportedFeature',
			'the working copy has no branch checked out',
			{
				stage: 'fetch',
				remedy: 'check out a branch; a detached head is not updated'
			}
		);
	const branch = match[1]!;
	if (!safeRef(`refs/heads/${branch}`)) throw unsafeName(branch);
	return branch;
}

async function remoteUrl(files: WorktreeFiles): Promise<string> {
	const bytes = await files.read('.git/config');
	const url = bytes
		? /\[remote "origin"\]\n\turl = (.+)\n/.exec(decoder.decode(bytes))?.[1]
		: undefined;
	if (!url)
		throw new BuildsmithError('Unsatisfiable', 'the working copy has no origin remote', {
			stage: 'fetch',
			remedy: 'clone the working copy again'
		});
	return url;
}

async function readRef(files: WorktreeFiles, name: string): Promise<string | null> {
	const bytes = await files.read(`.git/${name}`);
	if (bytes === null) return readPackedRef(files, name);
	const oid = decoder.decode(bytes).trim();
	if (!OID.test(oid))
		throw new BuildsmithError('IntegrityMismatch', `ref ${name} does not hold an object ID`, {
			stage: 'inspect'
		});
	return oid;
}

/** A ref that `git pack-refs` moved out of loose files. */
async function readPackedRef(files: WorktreeFiles, name: string): Promise<string | null> {
	const bytes = await files.read('.git/packed-refs');
	if (bytes === null) return null;
	for (const line of decoder.decode(bytes).split('\n')) {
		const match = /^([0-9a-f]{40}) (\S+)$/.exec(line);
		if (match?.[2] === name) return match[1]!;
	}
	return null;
}

async function writeRef(files: WorktreeFiles, name: string, oid: string): Promise<void> {
	await files.write(`.git/${name}`, encoder.encode(`${oid}\n`), '100644');
}

function configText(remote: string, branch: string): string {
	return [
		'[core]',
		'\trepositoryformatversion = 0',
		'\tfilemode = true',
		'\tbare = false',
		'[remote "origin"]',
		`\turl = ${remote}`,
		'\tfetch = +refs/heads/*:refs/remotes/origin/*',
		`[branch "${branch}"]`,
		'\tremote = origin',
		`\tmerge = refs/heads/${branch}`,
		''
	].join('\n');
}

function defaultBranch(listing: RefListing, remote: string): string {
	const target = listing.head?.target;
	if (!target?.startsWith('refs/heads/'))
		throw new BuildsmithError('Unsatisfiable', `${remote} does not name a default branch`, {
			stage: 'fetch',
			remedy: 'pass the branch to clone'
		});
	return target.slice('refs/heads/'.length);
}

/** The tag refs a listing holds, sorted by name. */
function tagsOf(listing: RefListing): [string, string][] {
	const tags: [string, string][] = [];
	for (const [name, oid] of listing.refs) {
		if (!name.startsWith('refs/tags/')) continue;
		if (!safeRef(name)) throw unsafeName(name);
		tags.push([name, oid]);
	}
	return tags.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** A ref name that cannot climb out of `.git` or break a file name. */
function safeRef(name: string): boolean {
	return (
		/^refs\//.test(name) &&
		!/[\x00-\x20\x7f~^:?*[\\]/.test(name) &&
		!name.includes('..') &&
		!name.includes('//') &&
		!name.endsWith('/') &&
		name.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'))
	);
}

function unsafeName(name: string): BuildsmithError {
	return new BuildsmithError('PolicyDenied', `ref name ${JSON.stringify(name)} is not safe`, {
		stage: 'fetch',
		remedy: 'use a branch or tag name git accepts'
	});
}

async function looseRefs(gitDir: string, dir: string): Promise<[string, string][]> {
	const out: [string, string][] = [];
	for (const entry of await readdir(join(gitDir, dir), { withFileTypes: true }).catch(() => [])) {
		const name = `${dir}/${entry.name}`;
		if (entry.isDirectory()) out.push(...(await looseRefs(gitDir, name)));
		else if (entry.isFile()) {
			const oid = (await readFile(join(gitDir, name), 'utf8')).trim();
			if (OID.test(oid)) out.push([name, oid]);
		}
	}
	return out;
}

async function gitDirOf(path: string): Promise<string> {
	const nested = join(path, '.git');
	const isDir = await stat(nested).then(
		(info) => info.isDirectory(),
		() => false
	);
	return isDir ? nested : path;
}

async function namesIn(dir: string): Promise<string[]> {
	return readdir(dir).catch(() => []);
}

// #endregion

// #region helpers

function modeOf(raw: string): Mode {
	if (raw === '100755' || raw === '120000' || raw === '160000') return raw;
	return '100644';
}

function modeOfIndex(mode: number): Mode {
	if ((mode & 0o170000) === 0o120000) return '120000';
	if ((mode & 0o170000) === 0o160000) return '160000';
	return mode & 0o111 ? '100755' : '100644';
}

function same(a: Entry, b: Entry): boolean {
	return a.mode === b.mode && a.oid === b.oid;
}

function unique<T>(values: readonly T[]): T[] {
	return [...new Set(values)];
}

/** Sorts paths by their UTF-8 bytes, the order git keeps in an index and prints in status. */
function sortPaths(paths: Set<string>): string[] {
	return [...paths].sort((a, b) => compareBytes(encoder.encode(a), encoder.encode(b)));
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return a.length - b.length;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
}

// #endregion
