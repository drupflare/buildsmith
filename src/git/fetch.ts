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
	/** A branch, a tag, `HEAD`, or a full 40-character commit ID. */
	ref: string;
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	/** Host policy for the remote. The default is `publicHttpsRemote`; a host that fetches for users should pass an explicit allow-list. */
	allowRemote?: (url: URL) => boolean;
	/** Keep only these files or directories. Omit it for the whole tree. */
	paths?: readonly string[];
	/** Commits to fetch. Default 1. */
	depth?: number;
	/** Protocol version. By default v2 is tried first and v0 is the fallback. */
	version?: 0 | 2;
	signal?: AbortSignal;
}

/** What a fetch produced. */
export interface FetchedTree {
	/** The commit the ref resolved to. */
	commit: string;
	/** The commit's root tree. */
	tree: string;
	manifest: TreeManifest;
	stats: {
		protocol: 0 | 2;
		objects: number;
		blobsStored: number;
		blobsSkipped: number;
		requests: number;
	};
}

const OID = /^[0-9a-f]{40}$/;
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

/**
 * Fetches one commit over smart HTTP and returns its tree as a manifest whose file contents are
 * already in the host's blob store. The response is read as a stream: trees are kept, blobs go
 * straight into the store, and with `paths` only the blobs under those paths are stored. Throws
 * `Unsatisfiable` when the ref does not exist, `UnsupportedFeature` for a SHA-256 repository,
 * `PolicyDenied` for a tree entry that could escape the checkout, and the transport's `AuthRequired`
 * and `NetworkFailure`.
 */
export async function fetchTree(options: FetchTreeOptions): Promise<FetchedTree> {
	const { remote, ref, host, meter, signal } = options;
	const filter = options.paths ? new PathFilter(options.paths) : undefined;
	const transport = createHttpGitTransport({
		fetch: host.fetch,
		credentials: host.credentials,
		allowRemote: options.allowRemote ?? publicHttpsRemote,
		maxBytes: Math.max(1, meter.budget.maxTransferBytes - meter.used.transfer),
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
	if (protocol === 2) {
		try {
			request();
			await parseCapabilityAdvertisement(await transport.discover(remote, { version: 2 }));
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
		}
	}
	if (protocol === 0 && !commit) {
		request();
		commit = pickOid(
			await parseRefAdvertisement(await transport.discover(remote, { version: 0 })),
			ref
		);
	}
	if (!commit) {
		throw new BuildsmithError('Unsatisfiable', `${remote} has no ref ${ref}`, {
			stage: 'fetch',
			remedy: 'check the branch, tag or commit name'
		});
	}
	// #endregion

	request();
	const body = await transport.upload(
		remote,
		buildUploadPackRequest({ version: protocol, wants: [commit], depth: options.depth ?? 1 }),
		{ version: protocol }
	);
	const trees = new Map<string, RawTreeEntry[]>();
	const stored = new Map<string, { digest: Digest; size: number }>();
	let rootTree: string | undefined;
	let wanted: Set<string> | undefined;
	let treesAtLastWalk = -1;
	let objects = 0;
	let skipped = 0;

	// the blobs under `paths`, or undefined while a tree on the way is still missing
	const reachable = (): Set<string> | undefined => {
		if (!filter || !rootTree) return undefined;
		const found = new Set<string>();
		const walk = (oid: string, dir: string): boolean => {
			const entries = trees.get(oid);
			if (!entries) return false;
			for (const entry of entries) {
				const path = dir ? `${dir}/${entry.name}` : entry.name;
				if (entry.mode === '40000') {
					if (filter.reaches(path) && !walk(entry.oid, path)) return false;
				} else if (entry.mode !== '160000' && filter.keeps(path)) found.add(entry.oid);
			}
			return true;
		};
		return walk(rootTree, '') ? found : undefined;
	};

	const want = (info: { type: string; oid: string }): boolean => {
		if (info.type !== 'blob') return true;
		if (!filter) return true;
		if (!wanted && treesAtLastWalk !== trees.size) {
			treesAtLastWalk = trees.size;
			wanted = reachable();
		}
		// until the trees are known keep the blob, and drop the unneeded ones at the end
		return wanted ? wanted.has(info.oid) : true;
	};

	const pack = body.pipeThrough(demuxSideband());
	for await (const object of readPack(pack, {
		meter,
		want,
		signal
	}) as AsyncIterable<PackObject>) {
		objects++;
		if (object.type === 'tree' && object.data) {
			trees.set(object.oid, parseTreeObject(object.data));
		} else if (object.type === 'commit' && object.oid === commit && object.data) {
			rootTree = parseCommitObject(object.data).tree;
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
	if (!rootTree) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`the pack from ${remote} did not hold commit ${commit}`,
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
		commit,
		tree: rootTree,
		manifest: await buildManifest(entries),
		stats: { protocol, objects, blobsStored: stored.size, blobsSkipped: skipped, requests }
	};
}
