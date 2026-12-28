import { tarStream, type TarWriteEntry } from '@drupflare/untarl';
import { BuildsmithError } from '../../core/errors';
import { createHasher, toHex, type Digest } from '../../core/hash';
import type { Host, TreeHandle } from '../../core/types';
import { readBytes } from '../../storage/cas';
import type { DatabaseFile, DbExporter, RowFilter } from '../../storage/sqlite-dump';
import {
	BUNDLE_VERSION,
	bundleStream,
	MAX_BUNDLE_BYTES,
	type BundleHeader,
	type StreamSection
} from './bundle';

/** 55 random bytes as base64url, the form Drupal writes a cron key in. */
function newCronKey(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(55));
	return btoa(String.fromCharCode(...bytes))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replace(/=+$/, '');
}

/**
 * Keeps what makes the build site itself out of a bundle. Sessions and the private key are dropped;
 * Drupal mints a new private key on first use. The cron key is replaced, since Drupal makes one only
 * at install. The cached copy of state goes too, or it would bring the old keys back.
 */
export const scrubSiteRow: RowFilter = (table, columns, values) => {
	const at = (name: string) => values[columns.indexOf(name)];
	if (table === 'sessions') return null;
	if (table === 'cache_bootstrap' && at('cid') === "'state'") return null;
	if (table !== 'key_value' || at('collection') !== "'state'") return values;
	if (at('name') === "'system.private_key'") return null;
	if (at('name') !== "'system.cron_key'") return values;
	const key = newCronKey();
	const serialized = `s:${key.length}:"${key}";`;
	const blob = `X'${Array.from(serialized, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}'`;
	return values.map((value, i) =>
		columns[i] !== 'value' ? value : value.startsWith("'") ? `'${serialized}'` : blob
	);
};

/** Paths under the files directory that never go into `files.tar`: the database and the PHP cache. */
export function isRuntimeFile(relative: string): boolean {
	const name = relative.split('/').pop() as string;
	return name.startsWith('.ht.sqlite') || relative === 'php' || relative.startsWith('php/');
}

/** Options for {@link exportBundle}. */
export interface ExportBundleOptions {
	/** The tree the site was installed into. Its root holds `composer.json` and `composer.lock`. */
	tree: TreeHandle;
	/** The `outputs` of the provisioning run. */
	outputs: Record<string, Digest>;
	/** Key in `outputs` of the sqlite database. Left out for an exporter that is `live`. */
	databasePath?: string;
	/** Key prefix in `outputs` of the site's files directory, without a trailing slash. */
	filesRoot: string;
	host: Pick<Host, 'blobs' | 'trees'>;
	exporter: DbExporter;
	/**
	 * The fields only the caller knows. `rows` and `packages` are counted from the dump and the
	 * lock. `advisories` is null when no audit was read, which readers treat as unknown.
	 */
	header: Omit<BundleHeader, 'version' | 'rows' | 'packages'>;
}

/** A bundle ready to write. `stream` can be called again and reads the blobs each time. */
export interface ExportedBundle {
	header: BundleHeader;
	/** Total bytes of the bundle. */
	bytes: number;
	sections: { name: string; bytes: number; sha256: string }[];
	stream(): ReadableStream<Uint8Array>;
}

async function collect(
	body: ReadableStream<Uint8Array> | Uint8Array,
	limit: number
): Promise<Uint8Array> {
	if (body instanceof Uint8Array) {
		if (body.byteLength > limit) throw tooLarge();
		return body;
	}
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limit) {
			await reader.cancel();
			throw tooLarge();
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

function tooLarge(): BuildsmithError {
	return new BuildsmithError(
		'BudgetExhausted',
		'the database dump is larger than a bundle holds',
		{
			stage: 'publish',
			remedy: `keep the bundle under ${MAX_BUNDLE_BYTES} bytes`
		}
	);
}

async function* chunksOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			yield value;
		}
	} finally {
		reader.releaseLock();
	}
}

async function* once(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
	yield bytes;
}

const DUMP_HEAD = new TextEncoder().encode('PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n');
const DUMP_TAIL = new TextEncoder().encode('COMMIT;\n');

/** A bundle's dump is replayed into Durable Object SQLite, which refuses a transaction in SQL. */
function withoutTransaction(sql: Uint8Array): Uint8Array {
	const at = (part: Uint8Array, from: number) =>
		from >= 0 && part.every((byte, i) => sql[from + i] === byte);
	const start = at(DUMP_HEAD, 0) ? DUMP_HEAD.byteLength : 0;
	const tail = sql.byteLength - DUMP_TAIL.byteLength;
	return sql.subarray(start, tail >= start && at(DUMP_TAIL, tail) ? tail : sql.byteLength);
}

/** The number of `INSERT INTO` lines, which is how the Dashboard counts rows. */
export function countRows(sql: Uint8Array): number {
	let rows = 0;
	const text = new TextDecoder().decode(sql);
	for (const line of text.split('\n')) if (line.startsWith('INSERT INTO ')) rows++;
	return rows;
}

/**
 * Builds a DFTB1 bundle from a provisioned site: `database.sql` from the injected exporter,
 * `composer.lock` and `composer.json` from the tree, and `files.tar` from the files directory
 * with the database and the PHP cache left out. `rows` counts the dump's `INSERT` lines and
 * `packages` counts the lock's packages. `files.tar` is read twice, once to learn its size and
 * digest for the header and once when the stream is read, and is never held whole.
 *
 * Throws `Unsatisfiable` when the tree lacks `composer.json` or `composer.lock`,
 * `IntegrityMismatch` when the database output is missing or the dump holds no rows, and
 * `BudgetExhausted` past the bundle size cap.
 */
export async function exportBundle(options: ExportBundleOptions): Promise<ExportedBundle> {
	const { host, outputs } = options;
	const manifest = await host.trees.get(options.tree.digest);
	if (manifest === null) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`the tree ${options.tree.digest} is not in the store`,
			{ stage: 'publish' }
		);
	}
	const fromTree = async (name: string) => {
		const entry = manifest.entries.find((e) => e.path === name);
		const bytes = entry?.digest ? await readBytes(host.blobs, entry.digest) : null;
		if (bytes === null) {
			throw new BuildsmithError('Unsatisfiable', `the tree has no ${name}`, {
				stage: 'publish',
				remedy: `write ${name} into the tree before exporting`
			});
		}
		return bytes;
	};
	const lock = await fromTree('composer.lock');
	const composerJson = await fromTree('composer.json');

	const databaseFile = async (path: string): Promise<DatabaseFile> => {
		const dbDigest = outputs[path];
		if (dbDigest === undefined) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				`the run did not output the database ${path}`,
				{ stage: 'publish' }
			);
		}
		// the exporter reads only the database file, so a -wal beside it must hold nothing
		const wal = outputs[`${path}-wal`];
		if (wal !== undefined && ((await readBytes(host.blobs, wal))?.byteLength ?? 0) > 0) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${path} has changes that are still in its -wal file`,
				{ stage: 'publish', remedy: 'run PRAGMA wal_checkpoint(TRUNCATE) before exporting' }
			);
		}
		return {
			path,
			digest: dbDigest,
			bytes: async () => {
				const bytes = await readBytes(host.blobs, dbDigest);
				if (bytes === null) {
					throw new BuildsmithError(
						'IntegrityMismatch',
						'the database blob is not in the store',
						{ stage: 'publish' }
					);
				}
				return bytes;
			}
		};
	};
	if (options.databasePath === undefined && !options.exporter.live) {
		throw new BuildsmithError('Unsatisfiable', 'the export names no database file', {
			stage: 'publish',
			remedy: 'set databasePath, or give an exporter that reads an open database'
		});
	}
	const source =
		options.databasePath === undefined ? undefined : await databaseFile(options.databasePath);
	const sql = withoutTransaction(
		await collect(await options.exporter.dump(source, scrubSiteRow), MAX_BUNDLE_BYTES)
	);
	const rows = countRows(sql);
	if (rows === 0) {
		throw new BuildsmithError('IntegrityMismatch', 'the database dump holds no rows', {
			stage: 'publish',
			remedy: 'check the install finished and the exporter read the right file'
		});
	}
	const parsed = JSON.parse(new TextDecoder().decode(lock)) as { packages?: unknown[] };
	const packages = Array.isArray(parsed.packages) ? parsed.packages.length : 0;

	const prefix = `${options.filesRoot}/`;
	const members = Object.keys(outputs)
		.filter((key) => key.startsWith(prefix) && key !== prefix)
		.map((key) => ({ key, relative: key.slice(prefix.length).replace(/\/$/, '') }))
		.filter(({ relative }) => relative !== '' && !isRuntimeFile(relative))
		.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
	async function* entries(): AsyncGenerator<TarWriteEntry> {
		for (const { key, relative } of members) {
			if (key.endsWith('/')) {
				yield { path: relative, type: 'dir', mode: 0o755 };
				continue;
			}
			const bytes = await readBytes(host.blobs, outputs[key] as Digest);
			if (bytes === null) {
				throw new BuildsmithError(
					'IntegrityMismatch',
					`the output ${key} is not in the store`,
					{
						stage: 'publish'
					}
				);
			}
			yield { path: relative, mode: 0o644, size: bytes.byteLength, body: bytes };
		}
	}
	const hasher = createHasher('sha256');
	let tarBytes = 0;
	for await (const chunk of chunksOf(tarStream(entries()))) {
		tarBytes += chunk.byteLength;
		if (tarBytes > MAX_BUNDLE_BYTES) throw tooLarge();
		hasher.update(chunk);
	}
	const tarSha = toHex(hasher.digest());

	const sha = (bytes: Uint8Array) => {
		const h = createHasher('sha256');
		h.update(bytes);
		return toHex(h.digest());
	};
	const header: BundleHeader = { ...options.header, version: BUNDLE_VERSION, rows, packages };
	const sections = [
		{ name: 'database.sql', bytes: sql.byteLength, sha256: sha(sql) },
		{ name: 'composer.lock', bytes: lock.byteLength, sha256: sha(lock) },
		{ name: 'composer.json', bytes: composerJson.byteLength, sha256: sha(composerJson) },
		{ name: 'files.tar', bytes: tarBytes, sha256: tarSha }
	];
	const build = (): StreamSection[] => [
		{ ...(sections[0] as (typeof sections)[0]), body: once(sql) },
		{ ...(sections[1] as (typeof sections)[0]), body: once(lock) },
		{ ...(sections[2] as (typeof sections)[0]), body: once(composerJson) },
		{ ...(sections[3] as (typeof sections)[0]), body: chunksOf(tarStream(entries())) }
	];
	// the first chunk is the prefix and manifest; building the stream also throws past the size cap
	const probe = bundleStream(header, build()).getReader();
	const first = await probe.read();
	await probe.cancel();
	const total = sections.reduce((sum, s) => sum + s.bytes, 0);
	return {
		header,
		bytes: total + (first.value?.byteLength ?? 0),
		sections,
		stream: () => bundleStream(header, build())
	};
}
