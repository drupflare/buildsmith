import { untarStream } from '@drupflare/untarl';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { decodeBundle, MAX_BUNDLE_BYTES } from '../../../src/cms/drupal/bundle';
import {
	countRows,
	exportBundle,
	isRuntimeFile,
	scrubSiteRow,
	type ExportBundleOptions
} from '../../../src/cms/drupal/export';
import type { Digest } from '../../../src/core/hash';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes } from '../../../src/storage/cas';
import { openDbExporter, type DbExporter } from '../../../src/storage/sqlite-dump';
import { makeTree } from '../../utils/tree';

describe('scrubSiteRow', () => {
	const build = () => {
		const db = new DatabaseSync(':memory:');
		db.exec(`
			CREATE TABLE key_value (collection TEXT, name TEXT, value BLOB);
			CREATE TABLE sessions (sid TEXT);
			CREATE TABLE cache_bootstrap (cid TEXT, data BLOB);
		`);
		const put = db.prepare('INSERT INTO key_value VALUES (?, ?, ?)');
		put.run('state', 'system.cron_key', Buffer.from('s:3:"old";'));
		put.run('state', 'system.private_key', Buffer.from('s:3:"old";'));
		put.run('state', 'system.theme', Buffer.from('s:3:"old";'));
		db.exec("INSERT INTO sessions VALUES ('s1')");
		db.exec("INSERT INTO cache_bootstrap VALUES ('state', x'00'), ('module', x'00')");
		return db;
	};

	it('drops sessions and the private key and replaces the cron key', async () => {
		const source = build();
		const exporter = openDbExporter({
			exec: (query) => ({ toArray: () => source.prepare(query).all() })
		});
		const stream = (await exporter.dump(undefined, scrubSiteRow)) as ReadableStream<Uint8Array>;
		const restored = new DatabaseSync(':memory:');
		restored.exec(await new Response(stream).text());
		const rows = restored
			.prepare('SELECT name, CAST(value AS TEXT) AS v FROM key_value ORDER BY name')
			.all() as { name: string; v: string }[];
		expect(rows.map((r) => r.name)).toEqual(['system.cron_key', 'system.theme']);
		expect(rows[0]!.v).toMatch(/^s:74:"[A-Za-z0-9_-]{74}";$/);
		expect(rows[1]!.v).toBe('s:3:"old";');
		expect(restored.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
		expect(restored.prepare('SELECT cid FROM cache_bootstrap').all()).toEqual([
			{ cid: 'module' }
		]);
	});
});

const enc = new TextEncoder();
const dec = new TextDecoder();
const SQL = [
	'PRAGMA foreign_keys=OFF;',
	'BEGIN TRANSACTION;',
	'CREATE TABLE users (uid INTEGER);',
	'INSERT INTO users VALUES(1);',
	'INSERT INTO users VALUES(2);',
	'COMMIT;',
	''
].join('\n');
const LOCK = JSON.stringify({ packages: [{ name: 'a/b' }, { name: 'c/d' }, { name: 'e/f' }] });

const HEADER = {
	entryId: 'oracle-minimal',
	commit: 'a'.repeat(40),
	phpVersion: '8.5.7',
	buildSeconds: 12.5,
	advisories: null,
	patchesFailed: [{ package: 'x/y', patch: 'https://example.test/p.patch' }]
};

async function setup(
	over: { dump?: DbExporter['dump']; outputs?: Record<string, string | null> } = {}
) {
	const host = createMemoryHost();
	const { handle } = await makeTree(host, {
		'composer.json': '{"name":"x/y"}',
		'composer.lock': LOCK
	});
	const files: Record<string, string | null> = {
		'web/sites/default/files/.ht.sqlite': 'sqlite bytes',
		'web/sites/default/files/.ht.sqlite-wal': '',
		'web/sites/default/files/php/twig/x.php': 'cache',
		'web/sites/default/files/php/': null,
		'web/sites/default/files/css/a.css': 'body{}',
		'web/sites/default/files/css/': null,
		'web/sites/default/files/config/sync/': null,
		'web/sites/default/files/styles/b.dat': 'bee',
		...over.outputs
	};
	const outputs: Record<string, Digest> = {};
	for (const [path, content] of Object.entries(files)) {
		outputs[path] = await putBytes(host.blobs, enc.encode(content ?? ''));
	}
	const seen: string[] = [];
	const exporter: DbExporter = {
		dump:
			over.dump ??
			(async (db) => {
				seen.push(dec.decode(await db!.bytes()));
				return enc.encode(SQL);
			})
	};
	const options: ExportBundleOptions = {
		tree: handle,
		outputs,
		databasePath: 'web/sites/default/files/.ht.sqlite',
		filesRoot: 'web/sites/default/files',
		host,
		exporter,
		header: HEADER
	};
	return { options, seen };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('exportBundle', () => {
	it('refuses a database whose -wal file still holds changes', async () => {
		const { options } = await setup({
			outputs: { 'web/sites/default/files/.ht.sqlite-wal': 'frames' }
		});
		await expect(exportBundle(options)).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});

	it('writes a bundle the decoder reads, with measured rows and packages', async () => {
		const { options, seen } = await setup();
		const exported = await exportBundle(options);
		const bytes = await readAll(exported.stream());
		expect(bytes.byteLength).toBe(exported.bytes);
		const decoded = decodeBundle(bytes);
		expect(decoded.header).toEqual({ ...HEADER, version: 1, rows: 2, packages: 3 });
		expect(decoded.sections.map((s) => s.name)).toEqual([
			'database.sql',
			'composer.lock',
			'composer.json',
			'files.tar'
		]);
		const sections = Object.fromEntries(decoded.sections.map((s) => [s.name, s.bytes]));
		// durable object sqlite refuses a transaction written in SQL
		expect(dec.decode(sections['database.sql']!)).toBe(
			SQL.replace('PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n', '').replace(
				'COMMIT;\n',
				''
			)
		);
		expect(dec.decode(sections['composer.lock']!)).toBe(LOCK);
		expect(dec.decode(sections['composer.json']!)).toBe('{"name":"x/y"}');
		expect(seen).toEqual(['sqlite bytes']);
	});

	it('leaves the database and the php cache out of files.tar and keeps directories', async () => {
		const { options } = await setup();
		const decoded = decodeBundle(await readAll((await exportBundle(options)).stream()));
		const tar = decoded.sections.find((s) => s.name === 'files.tar')!.bytes;
		const names: Record<string, string> = {};
		const stream = new Response(tar).body!;
		for await (const entry of untarStream(stream)) {
			names[entry.path] =
				`${entry.type}:${dec.decode(new Uint8Array(await new Response(entry.body).arrayBuffer()))}`;
		}
		expect(names).toEqual({
			'config/sync': 'directory:',
			css: 'directory:',
			'css/a.css': 'file:body{}',
			'styles/b.dat': 'file:bee'
		});
	});

	it('reads the blobs again each time the stream is read', async () => {
		const { options } = await setup();
		const exported = await exportBundle(options);
		const one = await readAll(exported.stream());
		const two = await readAll(exported.stream());
		expect(two).toEqual(one);
	});

	it('refuses a dump with no rows, a missing database output and a tree without a lock', async () => {
		const empty = await setup({ dump: async () => enc.encode('CREATE TABLE t (a);\n') });
		await expect(exportBundle(empty.options)).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});

		const { options } = await setup();
		await expect(
			exportBundle({ ...options, databasePath: 'web/nope.sqlite' })
		).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
		const bare = createMemoryHost();
		const { handle } = await makeTree(bare, { 'composer.json': '{}' });
		await expect(exportBundle({ ...options, tree: handle, host: bare })).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});

	it('refuses a dump over the bundle cap while it reads it', async () => {
		const big = await setup({
			dump: async () =>
				new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.enqueue(new Uint8Array(8 * 1024 * 1024));
					}
				})
		});
		await expect(exportBundle(big.options)).rejects.toMatchObject({ code: 'BudgetExhausted' });
		expect(MAX_BUNDLE_BYTES).toBeGreaterThan(0);
	});
});

describe('helpers', () => {
	it('counts INSERT lines like the Dashboard does', () => {
		expect(countRows(enc.encode(SQL))).toBe(2);
		expect(countRows(enc.encode('-- INSERT INTO nothing\n'))).toBe(0);
	});

	it('names the runtime files the tar leaves out', () => {
		expect(['.ht.sqlite', '.ht.sqlite-wal', 'php', 'php/twig/a.php'].every(isRuntimeFile)).toBe(
			true
		);
		expect(['css/a.css', 'phpinfo.txt', 'styles/php'].some(isRuntimeFile)).toBe(false);
	});
});
