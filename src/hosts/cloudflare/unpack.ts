import type { LanePool, TaskRegistry, TaskValue } from '@gmitch215/folio/workers';
import { inflateSync } from 'fflate';
import { readZipTree, type ArchiveLimits } from '../../archive';
import { guardedRequest } from '../../composer/http';
import { assertNoGitEntry } from '../../composer/install';
import { BudgetMeter } from '../../core/budget';
import { BuildsmithError, isBuildsmithError } from '../../core/errors';
import { digestOf, type Digest } from '../../core/hash';
import type {
	BlobStore,
	TreeEntry,
	UnpackedArchive,
	Unpacker,
	UnpackJob,
	UnpackUpdate
} from '../../core/types';
import { publicHttpsRemote } from '../../git/transport/http';
import { putBytes } from '../../storage/cas';
import { assertSafePath } from '../../storage/manifest';
import { workerBudget } from './budget';
import type { DoSqlStorage } from './do';
import { taskId } from './lanes';
import { gitRouteOf, unpackGitShard } from './unpack-git';

/** One unpack task's share of an archive, sent to the coordinator in one RPC. */
export interface UnpackBatch {
	scope: string;
	archive: string;
	/** `deflated` is the zip member as it is, sent instead of `bytes` when it is smaller. */
	files: { entry: TreeEntry; bytes?: Uint8Array; deflated?: Uint8Array }[];
}

/** What the coordinator reports for a batch: the milliseconds it spent storing it. */
export type UnpackSend = (batch: UnpackBatch) => Promise<number>;

/** Options for {@link unpackTasks}. */
export interface UnpackTaskOptions {
	send: UnpackSend;
	limits: ArchiveLimits;
	/** Downloads. Defaults to the global `fetch`. */
	fetch?: typeof fetch;
	/** The hosts a download and its redirects may reach. Defaults to public https hosts. */
	allowRemote?: (url: URL) => boolean;
	/** A download with no bytes for this long is aborted and tried again. Default 30 s. */
	stallMs?: number;
	/** Told the running byte count of a download, about every 256 KiB. */
	report?: (name: string, downloaded: number) => Promise<unknown>;
}

const DOWNLOAD_ATTEMPTS = 3;
const STALL_MS = 30_000;
const BATCH_BYTES = 2 * 1024 * 1024;
const REPORT_BYTES = 256 * 1024;
// 4 binds a row, so 25 rows stay under the 100 a query takes
const ENTRY_ROWS = 25;
const ARCHIVE_MAX_BYTES = 128 * 1024 * 1024;

const encoder = new TextEncoder();
const text = (value: TaskValue) =>
	typeof value === 'string' ? value : new TextDecoder().decode(value);

class Stalled extends Error {}

/** Races `work` against `ms`. On a stall it aborts the request and rejects with `Stalled`. */
async function within<T>(work: Promise<T>, controller: AbortController, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stall = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Stalled(`no bytes for ${ms} ms`));
		}, ms);
	});
	try {
		return await Promise.race([work, stall]);
	} finally {
		clearTimeout(timer);
	}
}

async function readStalled(
	body: ReadableStream<Uint8Array>,
	controller: AbortController,
	ms: number,
	report?: (downloaded: number) => unknown
): Promise<Uint8Array> {
	const reader = body.getReader();
	const parts: Uint8Array[] = [];
	let total = 0;
	let reported = 0;
	for (;;) {
		const next = await within(reader.read(), controller, ms);
		if (next.done) break;
		parts.push(next.value);
		total += next.value.byteLength;
		if (report && total - reported >= REPORT_BYTES) {
			reported = total;
			await report(total);
		}
		if (total > ARCHIVE_MAX_BYTES) {
			await reader.cancel();
			throw new BuildsmithError(
				'BudgetExhausted',
				'the archive is larger than a lane holds',
				{
					stage: 'fetch',
					remedy: `keep each dist under ${ARCHIVE_MAX_BYTES} bytes`
				}
			);
		}
	}
	if (report && total !== reported) await report(total);
	const out = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
}

/**
 * Downloads a URL whole, checking every redirect hop against `allowRemote`. A stall or a dropped
 * connection is tried again, up to three attempts.
 */
async function download(
	send: typeof fetch,
	url: string,
	ms: number,
	allowRemote: (url: URL) => boolean,
	report?: (downloaded: number) => unknown
): Promise<{ bytes: Uint8Array; attempts: number }> {
	for (let attempt = 1; ; attempt++) {
		const controller = new AbortController();
		try {
			const response = await within(
				guardedRequest({ fetch: send }, url, {
					allowRemote,
					meter: new BudgetMeter(workerBudget),
					maxBytes: ARCHIVE_MAX_BYTES,
					signal: controller.signal
				}),
				controller,
				ms
			);
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				throw new BuildsmithError('NetworkFailure', `HTTP ${response.status} for ${url}`, {
					stage: 'fetch',
					remedy: 'check that the URL still serves the file'
				});
			}
			return {
				bytes: await readStalled(response.body, controller, ms, report),
				attempts: attempt
			};
		} catch (error) {
			// a refused address or an oversized body is the same on every attempt
			const final = isBuildsmithError(error) && error.code !== 'NetworkFailure';
			if (attempt >= DOWNLOAD_ATTEMPTS || final) throw error;
		}
	}
}

/**
 * The `unpack` task a lane runs. It downloads one zip, checks it against the lock's sha1 when there
 * is one, reads it under the same limits and path rules as `installLock`, and sends its files to the
 * coordinator in batches of at most 2 MiB of content and entry metadata. The result is a small JSON
 * object of digests, counts and times. A replayed task rewrites the same content-addressed blobs and
 * the same entry rows, so a replay changes nothing.
 */
export function unpackTasks(options: UnpackTaskOptions): TaskRegistry {
	const { send, limits } = options;
	const stallMs = options.stallMs ?? STALL_MS;
	// workerd's fetch throws Illegal invocation when it is called as a method of another object
	const get: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));

	return {
		unpack: async (args) => {
			const job = JSON.parse(text(args)) as UnpackJob & {
				scope: string;
				shard?: number;
				shards?: number;
				route?: 'git' | 'zip';
			};
			const { shard = 0, shards = 1 } = job;
			if (job.route === 'git')
				return JSON.stringify(
					await unpackGitShard({
						job,
						shard,
						shards,
						send,
						fetch: get,
						allowRemote: options.allowRemote ?? publicHttpsRemote
					})
				);
			const started = Date.now();
			const { bytes: archive, attempts } = await download(
				get,
				job.url,
				stallMs,
				options.allowRemote ?? publicHttpsRemote,
				options.report && ((downloaded) => options.report!(job.name, downloaded))
			);
			const fetchMs = Date.now() - started;
			const digest: Digest = job.shasum
				? digestOf('sha1', archive)
				: digestOf('sha256', archive);
			if (job.shasum && digest !== `sha1:${job.shasum.toLowerCase()}`) {
				throw new BuildsmithError(
					'IntegrityMismatch',
					`expected sha1:${job.shasum} but ${job.url} hashes to ${digest}`,
					{ remedy: 'fetch the archive again or fix the lock', stage: 'fetch' }
				);
			}

			const unpackStarted = Date.now();
			let batch: UnpackBatch['files'] = [];
			let size = 0;
			let files = 0;
			let bytes = 0;
			let batches = 0;
			let sendMs = 0;
			let storeMs = 0;
			const flush = async () => {
				if (batch.length === 0) return;
				const sent = Date.now();
				storeMs += await send({ scope: job.scope, archive: job.name, files: batch });
				sendMs += Date.now() - sent;
				batches++;
				batch = [];
				size = 0;
			};
			const add = async (entry: TreeEntry, content?: Uint8Array, member?: Uint8Array) => {
				// send the raw member when it is smaller; the store inflates it
				const packed = (member?.byteLength ?? Infinity) < (content?.byteLength ?? 0);
				const sent = packed ? member : content;
				const cost = (sent?.byteLength ?? 0) + JSON.stringify(entry).length;
				if (size + cost > BATCH_BYTES) await flush();
				// rpc clones the whole buffer behind a view, which here can be the archive
				const owned =
					sent && sent.byteLength !== sent.buffer.byteLength ? sent.slice() : sent;
				if (owned === undefined) batch.push({ entry });
				else if (packed) batch.push({ entry, deflated: owned });
				else batch.push({ entry, bytes: owned });
				size += cost;
				files++;
			};

			for await (const file of readZipTree(archive, limits, {
				strip: 'auto',
				links: 'keep',
				// every shard holds the whole archive and inflates only its own files
				select: (index) => index % shards === shard,
				deflated: true
			})) {
				assertNoGitEntry(job.name, file.path);
				const path = `${job.dir}/${file.path}`;
				assertSafePath(path);
				if (file.target !== undefined) {
					if (file.target === '' || file.target.includes('\0')) {
						throw new BuildsmithError(
							'PolicyDenied',
							`invalid link target for ${path}`
						);
					}
					await add({
						path,
						mode: '120000',
						size: encoder.encode(file.target).byteLength,
						target: file.target
					});
					continue;
				}
				const entry: TreeEntry = {
					path,
					mode: (file.mode & 0o111) !== 0 ? '100755' : '100644',
					size: file.bytes.byteLength,
					digest: digestOf('sha256', file.bytes)
				};
				await add(entry, file.bytes, file.deflated);
				bytes += file.bytes.byteLength;
			}
			await flush();
			return JSON.stringify({
				name: job.name,
				digest,
				files,
				bytes,
				batches,
				attempts,
				fetchMs,
				unpackMs: Date.now() - unpackStarted,
				sendMs,
				storeMs
			});
		}
	};
}

/**
 * Stores a file the lane sent as its raw deflate member. A store that takes members stores it as
 * it is; any other store gets the expanded bytes, which the digest then checks.
 */
async function storeMember(blobs: BlobStore, entry: TreeEntry, member: Uint8Array): Promise<void> {
	if (entry.digest === undefined) {
		throw new BuildsmithError('IntegrityMismatch', `${entry.path} was sent with no digest`, {
			stage: 'extract'
		});
	}
	if (blobs.putDeflated) {
		await blobs.putDeflated(entry.digest, entry.size, member);
		return;
	}
	let bytes: Uint8Array;
	try {
		bytes = inflateSync(member, { out: new Uint8Array(entry.size + 1) });
	} catch {
		throw new BuildsmithError('IntegrityMismatch', `${entry.path} does not inflate`, {
			stage: 'extract'
		});
	}
	const digest = await putBytes(blobs, bytes);
	if (digest !== entry.digest) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`${entry.path} was sent as ${entry.digest} but stored as ${digest}`,
			{ stage: 'extract' }
		);
	}
}

/** The coordinator's side of unpacked archives: blobs in the store, entries in a SQL table. */
export interface UnpackStore {
	/** Writes one batch. Blobs go in first; the entry rows follow, and a replay rewrites them. */
	receive(batch: UnpackBatch): Promise<number>;
	/** The entries of one archive in path order. */
	entries(scope: string, archive: string): TreeEntry[];
}

/** An unpack store in Durable Object SQLite, over the same blob store the install reads. */
export function createUnpackStore(sql: DoSqlStorage, blobs: BlobStore): UnpackStore {
	sql.exec(
		'CREATE TABLE IF NOT EXISTS buildsmith_unpack (scope TEXT NOT NULL, archive TEXT NOT NULL, path TEXT NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (scope, archive, path))'
	);
	return {
		async receive(batch) {
			const started = Date.now();
			for (const { entry, bytes, deflated } of batch.files) {
				if (deflated !== undefined) {
					await storeMember(blobs, entry, deflated);
					continue;
				}
				if (bytes === undefined) continue;
				const digest = await putBytes(blobs, bytes);
				if (digest !== entry.digest) {
					throw new BuildsmithError(
						'IntegrityMismatch',
						`${entry.path} was sent as ${entry.digest} but stored as ${digest}`,
						{ stage: 'extract' }
					);
				}
			}
			for (let at = 0; at < batch.files.length; at += ENTRY_ROWS) {
				const rows = batch.files.slice(at, at + ENTRY_ROWS);
				const values = rows.map(() => '(?, ?, ?, ?)').join(', ');
				sql.exec(
					`INSERT OR REPLACE INTO buildsmith_unpack (scope, archive, path, entry) VALUES ${values}`,
					...rows.flatMap(({ entry }) => [
						batch.scope,
						batch.archive,
						entry.path,
						JSON.stringify(entry)
					])
				);
			}
			return Date.now() - started;
		},
		entries(scope, archive) {
			return sql
				.exec(
					'SELECT entry FROM buildsmith_unpack WHERE scope = ? AND archive = ? ORDER BY path',
					scope,
					archive
				)
				.toArray()
				.map((row) => JSON.parse(row.entry as string) as TreeEntry);
		}
	};
}

/**
 * An {@link Unpacker} that runs its jobs on a lane pool. Each call takes one `scope` of task ids,
 * so a build keeps its tasks apart from the next one on the same pool.
 */
/** A lane unpacker. The coordinator passes it what the lanes report between `unpack` calls. */
export interface LaneUnpacker extends Unpacker {
	/** Forwards one lane report to the `unpack` call that waits on it. A `done` counts one shard. */
	note(update: UnpackUpdate): void;
}

export function laneUnpacker(options: {
	pool: LanePool;
	store: UnpackStore;
	scope: string;
	/**
	 * How many lanes share one archive's files. Each downloads the archive, since the forges ignore
	 * byte ranges, and inflates its share. Default 8 for `drupal/core` and 1 for the rest.
	 */
	shards?: (job: UnpackJob) => number;
	/**
	 * Fetch a GitHub zipball over git, one share of the files per lane, and fall back to the zip if
	 * that fails. Default: on for an archive that is split.
	 */
	gitRoute?: boolean;
}): LaneUnpacker {
	const { pool, store, scope } = options;
	// ponytail: the size is unknown before the download, so only core is named as large
	const split = options.shards ?? ((job) => (job.name === 'drupal/core' ? 8 : 1));
	let listener: ((update: UnpackUpdate) => unknown) | undefined;
	const shardsLeft = new Map<string, number>();
	return {
		async unpack(jobs, onProgress) {
			const tasks = jobs.flatMap((job) => {
				const shards = Math.max(1, Math.floor(split(job)));
				shardsLeft.set(job.name, shards);
				return Array.from({ length: shards }, (_, shard) => ({ job, shard, shards }));
			});
			listener = onProgress;
			const route = (job: UnpackJob, shards: number) =>
				(options.gitRoute ?? shards > 1) && gitRouteOf(job.url) ? 'git' : 'zip';
			// packages with a failed git shard, fetched again as a zip
			const again = new Set<string>();
			try {
				await pool.submit(
					tasks.map(({ job, shard, shards }, i) => ({
						id: taskId(scope, 'u', i),
						name: 'unpack',
						argsJson: { ...job, scope, shard, shards, route: route(job, shards) }
					}))
				);
				await pool.run();
				for (const row of pool.results()) {
					if (row.state === 'done' || !row.id.startsWith(`${scope}u`)) continue;
					const { job, shards } = tasks[Number(row.id.slice(scope.length + 1))]!;
					if (route(job, shards) === 'git') again.add(job.name);
				}
				const rerun = tasks
					.map((task, i) => ({ ...task, i }))
					.filter(({ job }) => again.has(job.name));
				if (rerun.length > 0) {
					await pool.submit(
						rerun.map(({ job, shard, shards, i }) => ({
							id: taskId(scope, 'v', i),
							name: 'unpack',
							argsJson: { ...job, scope, shard, shards, route: 'zip' }
						}))
					);
					await pool.run();
				}
			} finally {
				listener = undefined;
			}
			const done = new Map(
				pool
					.results()
					.filter((row) => row.state === 'done')
					.map((row) => [row.id, row])
			);
			const out = new Map<string, UnpackedArchive>();
			tasks.forEach(({ job }, i) => {
				const id = taskId(scope, again.has(job.name) ? 'v' : 'u', i);
				const row = done.get(id);
				if (!row) {
					const failed = pool.results().find((r) => r.id === id);
					throw new BuildsmithError(
						'Unsatisfiable',
						`${id} is ${failed?.state ?? 'missing'}: ${failed?.error}`,
						{ stage: 'extract' }
					);
				}
				const { digest, bytes } = row.json<{ digest: Digest; bytes: number }>();
				const held = out.get(job.name);
				if (held) held.bytes += bytes;
				else out.set(job.name, { digest, bytes, entries: [] });
			});
			for (const [name, archive] of out) archive.entries = store.entries(scope, name);
			return out;
		},
		note(update) {
			if (update.done) {
				const left = (shardsLeft.get(update.name) ?? 1) - 1;
				shardsLeft.set(update.name, left);
				if (left > 0) return;
			}
			void listener?.(update);
		}
	};
}
