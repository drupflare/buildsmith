import type { BudgetMeter } from '../core/budget';
import { BuildsmithError, isBuildsmithError } from '../core/errors';
import type { Digest } from '../core/hash';
import type { Host, TreeEntry, TreeManifest } from '../core/types';
import { putBytes, readBytes } from '../storage/cas';
import { buildManifest } from '../storage/manifest';
import { readPack, type PackObject } from './pack';
import {
	buildLsRefsRequest,
	parseCapabilityAdvertisement,
	parseLsRefs,
	parseRefAdvertisement,
	type RefListing
} from './refs';
import { buildUploadPackRequest } from './request';
import { demuxSideband } from './sideband';
import { createHttpGitTransport, publicHttpsRemote } from './transport/http';
import {
	linkEscapes,
	parseCommitObject,
	parseTreeObject,
	PathFilter,
	type RawTreeEntry
} from './trees';

/** Options for {@link fetchTree}. */
export interface FetchTreeOptions {
	remote: string;
	/** A branch, a tag, `HEAD`, a full commit ID, or a hex prefix of at least 4 digits. */
	ref: string;
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	/** Host policy for the remote. The default is `publicHttpsRemote`; a host that fetches for users should pass an explicit allow-list. */
	allowRemote?: (url: URL) => boolean;
	/**
	 * Keep only these files or directories. Omit it for the whole tree. With `paths`, a protocol v2
	 * server that advertises `filter` is asked for the commit and trees first, and then for only the
	 * blobs under `paths` by ID.
	 */
	paths?: readonly string[];
	/**
	 * Fetch one share of the blobs: those at a position `index` modulo `shards` in tree-walk order,
	 * plus every blob with a path `always` keeps. Needs a v2 server that advertises `filter`. Each
	 * share gets the whole tree, and its manifest holds only the entries whose blobs it fetched.
	 */
	blobShare?: { index: number; shards: number; always?: (path: string) => boolean };
	/** Commits to fetch. Default 1. */
	depth?: number;
	/** Protocol version. By default v2 is tried first and v0 is the fallback. */
	version?: 0 | 2;
	/** Bytes of delta bases kept in memory. Bases beyond this are spilled to the blob store. */
	baseCacheBytes?: number;
	/** Largest object the pack may declare. Default 64 MiB; see `readPack`. */
	maxObjectBytes?: number;
	signal?: AbortSignal;
}

/** What a fetch produced. */
export interface FetchedTree {
	/** The commit the ref resolved to. */
	commit: string;
	/** The commit's root tree. */
	tree: string;
	manifest: TreeManifest;
	/**
	 * Every tree object in the pack, keyed by object ID, as `parseTreeObject` returns it. The entries
	 * carry the git object IDs of files, links and submodules, which the manifest does not.
	 */
	trees: ReadonlyMap<string, readonly RawTreeEntry[]>;
	stats: {
		protocol: 0 | 2;
		objects: number;
		blobsStored: number;
		blobsSkipped: number;
		requests: number;
		/** True when the tree-first, filtered path produced the result. */
		filtered: boolean;
		/** Blobs requested by ID in the filtered path. */
		blobsRequested: number;
		/** 1 when a refused blob request fell back to the full fetch, else 0. */
		fallbacks: number;
		/** True when no ref named the commit, so it came from the history of the advertised tips. */
		history: boolean;
	};
}

const OID = /^[0-9a-f]{40}$/;
const PREFIX = /^[0-9a-f]{4,39}$/;
const BLOB_BATCH = 1000;
const decoder = new TextDecoder();

function gitMode(mode: string): TreeEntry['mode'] {
	if (mode === '100755') return '100755';
	if (mode === '120000') return '120000';
	if (mode === '160000') return '160000';
	return '100644';
}

function pickOid(listing: RefListing, ref: string): string | undefined {
	if (ref === 'HEAD') return listing.head?.oid ?? listing.refs.get('HEAD');
	for (const name of [ref, `refs/heads/${ref}`, `refs/tags/${ref}`]) {
		const oid = listing.refs.get(name);
		if (oid) return listing.peeled.get(name) ?? oid;
	}
	return undefined;
}

/** Whether a v2 capability advertisement lists `filter` under `fetch`. */
function advertisesFilter(capabilities: readonly string[]): boolean {
	return capabilities.some(
		(line) => line.startsWith('fetch') && line.split(/[ =]/).includes('filter')
	);
}

/** Whether a request failed because the server will not serve a want that is not a ref tip. */
function refusedById(error: unknown): boolean {
	return error instanceof Error && error.message.includes('not our ref');
}

/**
 * Fetches one commit over smart HTTP and returns its tree as a manifest whose file contents are
 * already in the host's blob store. The response is read as a stream: trees are kept, blobs go
 * straight into the store, and with `paths` only the blobs under those paths are stored. With
 * `paths` on a v2 server that advertises `filter`, the commit and trees come first, and the blobs
 * under `paths` are requested by ID. A server that refuses an ID request gets the full fetch
 * instead, and the stats count the fallback. A commit no ref names is found in the full history of
 * the advertised tips. Throws `Unsatisfiable` when no ref or commit matches,
 * `UnsupportedFeature` for a SHA-256 repository, `PolicyDenied` for a tree entry that could escape
 * the checkout, and the transport's `AuthRequired` and `NetworkFailure`.
 */
export async function fetchTree(options: FetchTreeOptions): Promise<FetchedTree> {
	const { remote, ref, host, meter, signal } = options;
	const filter = options.paths ? new PathFilter(options.paths) : undefined;
	const share = options.blobShare;
	const sharing = filter !== undefined || share !== undefined;
	const transport = createHttpGitTransport({
		fetch: host.fetch,
		credentials: host.credentials,
		allowRemote: options.allowRemote ?? publicHttpsRemote,
		maxBytes: Math.max(1, meter.budget.maxTransferBytes - meter.used.transfer),
		onBytes: (bytes) => meter.spend('transfer', bytes),
		signal
	});
	let requests = 0;
	const request = () => {
		meter.spend('requests');
		requests++;
	};

	// #region resolve the ref
	let protocol: 0 | 2 = options.version ?? 2;
	let commit: string | undefined = OID.test(ref) ? ref : undefined;
	let canFilter = false;
	if (protocol === 2) {
		try {
			request();
			const advertised = await parseCapabilityAdvertisement(
				await transport.discover(remote, { version: 2 })
			);
			canFilter = advertisesFilter(advertised.capabilities);
			if (!commit) {
				request();
				const prefixes =
					ref === 'HEAD' ? ['HEAD'] : [ref, `refs/heads/${ref}`, `refs/tags/${ref}`];
				const listing = await parseLsRefs(
					await transport.upload(
						remote,
						buildLsRefsRequest({ refPrefixes: prefixes, peel: true, symrefs: true }),
						{ version: 2 }
					)
				);
				commit = pickOid(listing, ref);
			}
		} catch (error) {
			if (options.version === 2 || !isBuildsmithError(error, 'UnsupportedFeature'))
				throw error;
			protocol = 0;
			canFilter = false;
		}
	}
	if (protocol === 0 && !commit) {
		request();
		commit = pickOid(
			await parseRefAdvertisement(await transport.discover(remote, { version: 0 })),
			ref
		);
	}
	if (!commit && !PREFIX.test(ref)) {
		throw new BuildsmithError('Unsatisfiable', `${remote} has no ref ${ref}`, {
			stage: 'fetch',
			remedy: 'check the branch, tag or commit name'
		});
	}
	// without a commit, `ref` is a hex prefix, resolved in the history of the advertised tips
	let tip: string | undefined = commit;
	// #endregion

	const depth = options.depth ?? 1;
	const trees = new Map<string, RawTreeEntry[]>();
	const commits = new Map<string, string>();
	const stored = new Map<string, { digest: Digest; size: number }>();
	let rootTree: string | undefined;
	let wanted: ReadonlyMap<string, boolean> | undefined;
	let treesAtLastWalk = -1;
	let objects = 0;
	let skipped = 0;
	let filtered = false;
	let blobsRequested = 0;
	let fallbacks = 0;
	let history = false;

	const keeps = (path: string) => !filter || filter.keeps(path);
	const reaches = (path: string) => !filter || filter.reaches(path);

	// the blobs to keep, or undefined while a tree on the way is still missing
	// blob ID to whether a path the share pins names it
	const reachable = (): Map<string, boolean> | undefined => {
		if (!rootTree) return undefined;
		const found = new Map<string, boolean>();
		const walk = (oid: string, dir: string): boolean => {
			const entries = trees.get(oid);
			if (!entries) return false;
			for (const entry of entries) {
				const path = dir ? `${dir}/${entry.name}` : entry.name;
				if (entry.mode === '40000') {
					if (reaches(path) && !walk(entry.oid, path)) return false;
				} else if (entry.mode !== '160000' && keeps(path)) {
					const pinned = share?.always?.(path) ?? false;
					found.set(entry.oid, (found.get(entry.oid) ?? false) || pinned);
				}
			}
			return true;
		};
		return walk(rootTree, '') ? found : undefined;
	};

	const want = (info: { type: string; oid: string }): boolean => {
		if (info.type !== 'blob') return true;
		if (!sharing) return true;
		if (!wanted && treesAtLastWalk !== trees.size) {
			treesAtLastWalk = trees.size;
			wanted = reachable();
		}
		// until the trees are known keep the blob, and drop the unneeded ones at the end
		return wanted ? wanted.has(info.oid) : true;
	};

	const readInto = async (body: ReadableStream<Uint8Array>): Promise<void> => {
		const pack = body.pipeThrough(demuxSideband());
		for await (const object of readPack(pack, {
			meter,
			want,
			spill: host.blobs,
			baseCacheBytes: options.baseCacheBytes,
			maxObjectBytes: options.maxObjectBytes,
			signal
		}) as AsyncIterable<PackObject>) {
			objects++;
			if (object.type === 'tree' && object.data) {
				trees.set(object.oid, parseTreeObject(object.data));
			} else if (object.type === 'commit' && object.data) {
				const root = parseCommitObject(object.data).tree;
				commits.set(object.oid, root);
				if (object.oid === tip) rootTree = root;
			} else if (object.type === 'blob') {
				if (!object.data) {
					skipped++;
					continue;
				}
				meter.reserve(object.data.byteLength);
				try {
					stored.set(object.oid, {
						digest: await putBytes(host.blobs, object.data),
						size: object.data.byteLength
					});
				} finally {
					meter.release(object.data.byteLength);
				}
			}
		}
	};

	const pull = async (
		wants: readonly string[],
		shape: { depth?: number; filter?: 'blob:none' }
	): Promise<void> => {
		request();
		const body = await transport.upload(
			remote,
			buildUploadPackRequest({ version: protocol, wants, ...shape }),
			{ version: protocol }
		);
		await readInto(body);
	};

	const reset = (): void => {
		trees.clear();
		commits.clear();
		stored.clear();
		rootTree = undefined;
		wanted = undefined;
		treesAtLastWalk = -1;
		objects = 0;
		skipped = 0;
	};

	// the blobs under the filter, requested by ID once the trees are in
	// this share's blobs, with the pinned ones in every share
	const shareOf = (all: ReadonlyMap<string, boolean>): ReadonlyMap<string, boolean> => {
		if (!share) return all;
		const out = new Map<string, boolean>();
		let at = 0;
		for (const [oid, pinned] of all) {
			if (pinned || at++ % share.shards === share.index) out.set(oid, pinned);
		}
		return out;
	};

	const pullBlobs = async (all: ReadonlyMap<string, boolean>): Promise<void> => {
		const found = shareOf(all);
		wanted = found;
		const ids = [...found.keys()];
		blobsRequested = ids.length;
		for (let i = 0; i < ids.length; i += BLOB_BATCH) {
			await pull(ids.slice(i, i + BLOB_BATCH), {});
		}
		filtered = true;
	};

	// the commit at `target`; with `treeFirst` its trees come first and the blobs follow by ID
	const fetchTip = async (target: string, treeFirst: boolean): Promise<void> => {
		if (!treeFirst) {
			await pull([target], { depth });
			return;
		}
		await pull([target], { depth, filter: 'blob:none' });
		const found = reachable();
		if (!found) {
			throw new BuildsmithError(
				'Unsatisfiable',
				`the pack from ${remote} did not hold every tree of commit ${target}`,
				{
					stage: 'fetch',
					remedy: 'the server may not allow fetching that object ID directly'
				}
			);
		}
		await pullBlobs(found);
	};

	const advertisedTips = async (): Promise<string[]> => {
		request();
		const listing =
			protocol === 2
				? await parseLsRefs(
						await transport.upload(
							remote,
							buildLsRefsRequest({
								refPrefixes: ['HEAD', 'refs/heads/', 'refs/tags/'],
								peel: true,
								symrefs: true
							}),
							{ version: 2 }
						)
					)
				: await parseRefAdvertisement(await transport.discover(remote, { version: 0 }));
		return [...new Set([...listing.refs.values(), ...listing.peeled.values()])];
	};

	// a commit no ref names is found in the full history of every tip
	const fetchHistory = async (): Promise<void> => {
		reset();
		history = true;
		const blobFilter = protocol === 2 && canFilter;
		const tips = await advertisedTips();
		if (tips.length === 0) {
			throw new BuildsmithError('Unsatisfiable', `${remote} advertises no refs`, {
				stage: 'fetch',
				remedy: 'check the remote holds the commit'
			});
		}
		await pull(tips, blobFilter ? { filter: 'blob:none' } : {});
		tip = resolveCommit(tip ?? ref);
		rootTree = commits.get(tip);
		if (blobFilter) {
			const found = reachable();
			if (!found) {
				throw new BuildsmithError(
					'Unsatisfiable',
					`the pack from ${remote} did not hold every tree of commit ${tip}`,
					{
						stage: 'fetch',
						remedy: 'the server may not allow fetching that object ID directly'
					}
				);
			}
			await pullBlobs(found);
		}
	};

	const resolveCommit = (id: string): string => {
		const hits = [...commits.keys()].filter((oid) => oid.startsWith(id));
		if (hits.length === 1) return hits[0]!;
		throw new BuildsmithError(
			'Unsatisfiable',
			hits.length === 0
				? `no commit in ${remote} starts with ${id}`
				: `${hits.length} commits in ${remote} start with ${id}`,
			{ stage: 'fetch', remedy: 'use a longer commit ID or a ref name' }
		);
	};

	const treeFirst = protocol === 2 && canFilter && sharing;
	if (share && !treeFirst) {
		throw new BuildsmithError('UnsupportedFeature', `${remote} does not filter blobs by ID`, {
			stage: 'fetch',
			remedy: 'fetch the whole package instead of one share'
		});
	}
	let fetched = false;
	if (tip) {
		try {
			await fetchTip(tip, treeFirst);
			fetched = true;
		} catch (error) {
			if (share || !refusedById(error)) throw error;
			reset();
			if (treeFirst) {
				// a refused blob ID: the full fetch of the tip is the next try
				fallbacks = 1;
				blobsRequested = 0;
				try {
					await fetchTip(tip, false);
					fetched = true;
				} catch (again) {
					if (!refusedById(again)) throw again;
					reset();
				}
			}
		}
	}
	if (!fetched) await fetchHistory();

	if (!rootTree) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`the pack from ${remote} did not hold commit ${tip}`,
			{
				stage: 'fetch',
				remedy: 'the server may not allow fetching that object ID directly'
			}
		);
	}

	// #region build the manifest
	const entries: TreeEntry[] = [];
	const missing = (oid: string) =>
		new BuildsmithError('Unsatisfiable', `the pack did not hold object ${oid}`, {
			stage: 'extract'
		});
	const walk = async (oid: string, dir: string): Promise<void> => {
		const listing = trees.get(oid);
		if (!listing) throw missing(oid);
		for (const entry of listing) {
			const path = dir ? `${dir}/${entry.name}` : entry.name;
			if (entry.mode === '40000') {
				if (!filter || filter.reaches(path)) await walk(entry.oid, path);
				continue;
			}
			if (filter && !filter.keeps(path)) continue;
			const mode = gitMode(entry.mode);
			if (mode === '160000') {
				entries.push({ path, mode, size: 0, commit: entry.oid });
				continue;
			}
			const blob = stored.get(entry.oid);
			// a share leaves out the blobs other shares fetch
			if (!blob && share) continue;
			if (!blob) throw missing(entry.oid);
			if (mode === '120000') {
				const bytes = await readBytes(host.blobs, blob.digest);
				const target = decoder.decode(bytes ?? new Uint8Array());
				if (linkEscapes(path, target)) {
					throw new BuildsmithError(
						'PolicyDenied',
						`symlink ${JSON.stringify(path)} points outside the checkout`,
						{
							stage: 'extract',
							remedy: 'remove the link or point it inside the repository'
						}
					);
				}
				entries.push({ path, mode, size: blob.size, digest: blob.digest, target });
			} else entries.push({ path, mode, size: blob.size, digest: blob.digest });
		}
	};
	await walk(rootTree, '');
	// #endregion

	return {
		commit: tip!,
		tree: rootTree,
		manifest: await buildManifest(entries),
		trees,
		stats: {
			protocol,
			objects,
			blobsStored: stored.size,
			blobsSkipped: skipped,
			requests,
			filtered,
			blobsRequested,
			fallbacks,
			history
		}
	};
}
