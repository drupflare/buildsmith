import type { TaskRegistry, TaskValue } from '@gmitch215/folio/workers';
import { readZipTree, type ArchiveLimits } from '../../archive';
import { guardedFetch } from '../../composer/http';
import { BudgetMeter, defaultBudget } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import { digestOf, type Digest } from '../../core/hash';
import type { BlobStore, TreeEntry } from '../../core/types';
import { publicHttpsRemote } from '../../git/transport/http';
import { putBytes, readBytes } from '../../storage/cas';
import type { LazyPackEntry } from '../../storage/lazy-pack';
import { buildManifest } from '../../storage/manifest';

/** Options for {@link bakeTasks}. */
export interface BakeTaskOptions {
	/** The store every task reads and writes. Large bytes stay here; results carry digests. */
	blobs: BlobStore;
	/** Caps for each archive an `extract` task reads. */
	limits: ArchiveLimits;
	/** Downloads for `fetch`. Defaults to the global `fetch`. */
	fetch?: typeof fetch;
}

/** What an `extract` task leaves in the store: a bundle of deflated members and an index of it. */
export interface BundleIndex {
	entries: readonly TreeEntry[];
	pack: LazyPackEntry[];
}

const FETCH_MAX_BYTES = 256 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const text = (value: TaskValue) => (typeof value === 'string' ? value : decoder.decode(value));
const json = (value: unknown) => JSON.stringify(value);

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Response(bytes as Uint8Array<ArrayBuffer>).body!.pipeThrough(
		new CompressionStream('deflate-raw')
	);
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * The tasks a lane runs, by name. `fetch` downloads a URL into the store and returns its digest.
 * `extract` reads one zip archive and stores all of its regular files as one bundle, each file
 * deflated the way `lazyPack` does, plus an index of the bundle; it returns both digests. Every
 * result is a small JSON object that names digests, so no archive crosses the RPC boundary.
 */
export function bakeTasks(options: BakeTaskOptions): TaskRegistry {
	const { blobs, limits } = options;
	// workerd's fetch throws Illegal invocation when it is called as a method of another object
	const send: typeof fetch = options.fetch ?? fetch;
	const download: typeof fetch = (input, init) => send(input, init);

	return {
		fetch: async (args) => {
			const { url } = JSON.parse(text(args)) as { url: string };
			const started = Date.now();
			const document = await guardedFetch({ fetch: download, blobs }, url, {
				meter: new BudgetMeter(defaultBudget('latency')),
				allowRemote: publicHttpsRemote,
				maxBytes: FETCH_MAX_BYTES
			});
			if (!document) {
				throw new BuildsmithError('NetworkFailure', `${url} is not served`, {
					stage: 'fetch'
				});
			}
			const digest = await putBytes(blobs, document.bytes);
			return json({ digest, bytes: document.bytes.byteLength, ms: Date.now() - started });
		},

		extract: async (args) => {
			const { digest, dir } = JSON.parse(text(args)) as { digest: Digest; dir: string };
			const started = Date.now();
			const archive = await readBytes(blobs, digest);
			if (!archive) {
				throw new BuildsmithError('Unsatisfiable', `${digest} is missing from the store`, {
					stage: 'extract'
				});
			}
			const entries: TreeEntry[] = [];
			const members = new Map<
				string,
				{ member: Uint8Array; length: number; stored: boolean }
			>();
			for await (const file of readZipTree(archive, limits, {
				strip: 'auto',
				links: 'keep'
			})) {
				if (file.path.split('/').some((segment) => segment.toLowerCase() === '.git')) {
					throw new BuildsmithError('PolicyDenied', `${dir} holds a .git entry`, {
						stage: 'extract',
						remedy: 'remove the .git directory from the archive'
					});
				}
				const path = `${dir}/${file.path}`;
				if (file.target !== undefined) {
					if (file.target === '' || file.target.includes('\0')) {
						throw new BuildsmithError(
							'PolicyDenied',
							`invalid link target for ${path}`
						);
					}
					entries.push({
						path,
						mode: '120000',
						size: encoder.encode(file.target).byteLength,
						target: file.target
					});
					continue;
				}
				const bytes = file.bytes;
				entries.push({
					path,
					mode: (file.mode & 0o111) !== 0 ? '100755' : '100644',
					size: bytes.byteLength,
					digest: digestOf('sha256', bytes)
				});
				const deflated = await deflateRaw(bytes);
				const stored = deflated.byteLength >= bytes.byteLength;
				members.set(path, {
					member: stored ? bytes : deflated,
					length: bytes.byteLength,
					stored
				});
			}
			const manifest = await buildManifest(entries);
			const pack: LazyPackEntry[] = [];
			const parts: Uint8Array[] = [];
			let offset = 0;
			for (const entry of manifest.entries) {
				const found = members.get(entry.path);
				if (!found) continue;
				pack.push({
					p: entry.path,
					o: offset,
					c: found.member.byteLength,
					l: found.length,
					m: 0,
					...(found.stored ? { s: 1 as const } : {})
				});
				parts.push(found.member);
				offset += found.member.byteLength;
			}
			const bundle = new Uint8Array(offset);
			let at = 0;
			for (const part of parts) {
				bundle.set(part, at);
				at += part.byteLength;
			}
			const index = encoder.encode(
				json({ entries: manifest.entries, pack } satisfies BundleIndex)
			);
			return json({
				bundle: await putBytes(blobs, bundle),
				index: await putBytes(blobs, index),
				files: manifest.entries.length,
				archiveBytes: archive.byteLength,
				ms: Date.now() - started
			});
		}
	};
}
