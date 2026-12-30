import { tarStream, type TarWriteEntry } from '@drupflare/untarl';
import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { unrecognizedOf } from '../../src/project/detect';
import { importArchive, type ImportState } from '../../src/project/import';
import {
	inspectArchive,
	type ArchiveReport,
	type ArchiveSource,
	type InspectState
} from '../../src/project/inspect';
import { createTreeOverBlobs } from '../../src/storage/blob-helpers';
import { createMemoryBlobStore } from '../../src/storage/cas';

const enc = (text: string) => new TextEncoder().encode(text);

function sourceOf(bytes: Uint8Array): ArchiveSource & { reads: [number, number][] } {
	const reads: [number, number][] = [];
	return {
		reads,
		size: bytes.byteLength,
		async read(offset, length) {
			const part = bytes.slice(offset, length === undefined ? undefined : offset + length);
			reads.push([offset, part.byteLength]);
			return new Blob([part]).stream();
		}
	};
}

// noise does not compress, so a gzipped tar of it has several deflate blocks to resume at
function noise(bytes: number, seed: number): Uint8Array {
	const out = new Uint8Array(bytes);
	let state = seed;
	for (let i = 0; i < bytes; i++) {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		out[i] = state >>> 24;
	}
	return out;
}

const SITE: Record<string, Uint8Array> = {
	'site/composer.json': enc('{"require":{"drupal/core":"^11"}}'),
	'site/composer.lock': enc(
		'{"packages":[{"name":"drupal/core","version":"11.4.11"},{"name":"a/b","version":"1.0.0"}]}'
	),
	'site/vendor/autoload.php': enc('<?php'),
	'site/web/core/lib/Drupal.php': enc("<?php class Drupal { const VERSION = '11.4.11'; }"),
	'site/web/sites/default/files/a.bin': noise(150_000, 1),
	'site/web/sites/default/files/b.bin': noise(150_000, 2),
	'site/dump.sql': enc('-- dump\nCREATE TABLE users (uid int);\n'),
	'site/files.tar.gz': enc('not opened')
};

async function tarOf(files: Record<string, Uint8Array>, gzip: boolean): Promise<Uint8Array> {
	async function* entries(): AsyncGenerator<TarWriteEntry> {
		for (const [path, body] of Object.entries(files)) {
			yield { path, mode: 0o644, size: body.byteLength, body };
		}
	}
	const plain = tarStream(entries()) as ReadableStream<Uint8Array<ArrayBuffer>>;
	const out = gzip ? plain.pipeThrough(new CompressionStream('gzip')) : plain;
	return new Uint8Array(await new Response(out).arrayBuffer());
}

async function inspectAll(bytes: Uint8Array, stepBytes?: number) {
	const host = { blobs: createMemoryBlobStore() };
	const source = sourceOf(bytes);
	let state: InspectState | undefined;
	for (let steps = 1; steps < 100; steps++) {
		const result = await inspectArchive(source, host, {
			...(state ? { from: state } : {}),
			...(stepBytes ? { stepBytes } : {})
		});
		if (result.done) return { report: result.report, steps, source };
		// what a caller would do with the state: keep it somewhere and bring it back
		state = structuredClone(result.state);
		expect(result.total).toBe(bytes.byteLength);
	}
	throw new Error('the inspection never finished');
}

function expectSite(report: ArchiveReport) {
	expect(report).toMatchObject({
		cms: 'drupal',
		version: '11.4.11',
		kind: 'site',
		root: 'site',
		webroot: 'web',
		entries: 8,
		composer: { json: true, lock: true, vendor: true, packages: 2 },
		uploads: { entries: 2, bytes: 300_000 },
		dumps: [{ path: 'site/dump.sql' }],
		database: { path: 'site/dump.sql', bytes: SITE['site/dump.sql']!.byteLength },
		nested: [{ path: 'site/files.tar.gz' }],
		largestBytes: 150_000,
		problems: []
	});
	expect(report.code.entries).toBe(5);
}

async function importAll(bytes: Uint8Array, stepBytes?: number, retry = false) {
	const host = { blobs: createMemoryBlobStore() };
	const trees = createTreeOverBlobs(host.blobs);
	const sunk = new Map<string, number>();
	const source = sourceOf(bytes);
	let state: ImportState | undefined;
	for (let steps = 1; steps < 100; steps++) {
		const call = () =>
			importArchive(
				source,
				{ ...host, trees },
				{
					...(state ? { from: structuredClone(state) } : {}),
					...(stepBytes ? { stepBytes } : {}),
					divert: ({ path }) =>
						/\/files\/|\.sql$/.test(path) || path === 'database.sql'
							? async (body) => {
									sunk.set(
										path,
										(await new Response(body).arrayBuffer()).byteLength
									);
								}
							: undefined
				}
			);
		// a step run twice, as after a crash, must end where running it once does
		if (retry) await call();
		const result = await call();
		if (result.done) {
			const tree = await trees.get(result.tree);
			return { result, steps, sunk, paths: tree!.entries.map((e) => e.path).sort() };
		}
		state = result.state;
	}
	throw new Error('the import never finished');
}

describe('importArchive', () => {
	const kept = Object.keys(SITE)
		.filter((path) => !/\/files\/|\.sql$/.test(path))
		.sort();

	it.each([
		['zip', async () => zipSync(SITE, { level: 0 })],
		['tar', () => tarOf(SITE, false)],
		['tar.gz', () => tarOf(SITE, true)]
	] as const)('takes a %s in steps, retried, into a tree and the sinks', async (_f, make) => {
		const bytes = await make();
		const whole = await importAll(bytes);
		const stepped = await importAll(bytes, 64 * 1024, true);
		expect(stepped.steps).toBeGreaterThan(1);
		expect(stepped.result).toEqual(whole.result);
		expect(stepped.paths).toEqual(kept);
		expect(stepped.paths).toEqual(whole.paths);
		expect(stepped.result).toMatchObject({
			files: kept.length,
			diverted: { entries: 3, bytes: 300_000 + SITE['site/dump.sql']!.byteLength }
		});
		expect(stepped.sunk.get('site/web/sites/default/files/a.bin')).toBe(150_000);
	});

	it.each([
		['zip', async () => zipSync(SITE, { level: 0 })],
		['tar', () => tarOf(SITE, false)]
	] as const)('ends a step of a %s at its file count', async (_format, make) => {
		const host = { blobs: createMemoryBlobStore() };
		const trees = createTreeOverBlobs(host.blobs);
		const source = sourceOf(await make());
		let state: ImportState | undefined;
		let steps = 0;
		for (;;) {
			const result = await importArchive(
				source,
				{ ...host, trees },
				{ stepFiles: 3, ...(state ? { from: state } : {}) }
			);
			steps++;
			if (result.done) {
				expect(result.files).toBe(Object.keys(SITE).length);
				break;
			}
			state = result.state;
		}
		expect(steps).toBe(3);
	});

	it('gives a divert the site folder of a file under sites/<dir>/, but not sites/all', async () => {
		const seen: Record<string, string | undefined> = {};
		const host = { blobs: createMemoryBlobStore() };
		await importArchive(
			sourceOf(
				zipSync(
					{
						'site/web/sites/default/files/a.bin': enc('a'),
						'site/web/sites/all/modules/x/x.info.yml': enc('name: x'),
						'site/web/sites/sites.php': enc('<?php'),
						'site/web/core/lib/Drupal.php': enc('<?php')
					},
					{ level: 0 }
				)
			),
			{ ...host, trees: createTreeOverBlobs(host.blobs) },
			{
				divert: ({ path, siteDir }) => {
					seen[path] = siteDir;
					return async (body) => {
						await new Response(body).arrayBuffer();
					};
				}
			}
		);
		expect(seen['site/web/sites/default/files/a.bin']).toBe('default');
		expect(Object.keys(seen)).toHaveLength(4);
		expect(seen['site/web/sites/all/modules/x/x.info.yml']).toBeUndefined();
		expect(seen['site/web/sites/sites.php']).toBeUndefined();
	});

	it('hands a bare dump to its sink and leaves the tree empty', async () => {
		const sql = enc('CREATE TABLE users (uid int);\n');
		const { result, sunk, paths } = await importAll(sql);
		expect(paths).toEqual([]);
		expect(sunk.get('database.sql')).toBe(sql.byteLength);
		expect(result).toMatchObject({ files: 0, diverted: { entries: 1, bytes: sql.byteLength } });
	});

	it('writes small files four at a time and fails the call when a write fails', async () => {
		const names = Array.from({ length: 20 }, (_, i) => `site/files/f${i}`);
		const bytes = await tarOf(Object.fromEntries(names.map((n) => [n, enc(n)])), false);
		let live = 0;
		let peak = 0;
		const sunk: string[] = [];
		const run = (bad?: string) => {
			const host = { blobs: createMemoryBlobStore() };
			return importArchive(
				sourceOf(bytes),
				{ ...host, trees: createTreeOverBlobs(host.blobs) },
				{
					divert:
						({ path }) =>
						async (body) => {
							peak = Math.max(peak, ++live);
							sunk.push(await new Response(body).text());
							await new Promise((resolve) => setTimeout(resolve, 1));
							live--;
							if (path === bad) throw new Error('disk full');
						}
				}
			);
		};
		await expect(run()).resolves.toMatchObject({ done: true, diverted: { entries: 20 } });
		expect([...sunk].sort()).toEqual([...names].sort());
		expect([peak, live]).toEqual([4, 0]);
		await expect(run(names[9])).rejects.toThrow('disk full');
	});

	it('refuses a path that appears twice', async () => {
		async function* twice(): AsyncGenerator<TarWriteEntry> {
			for (let i = 0; i < 2; i++)
				yield { path: 'a.txt', mode: 0o644, size: 1, body: enc('a') };
		}
		const bytes = new Uint8Array(await new Response(tarStream(twice())).arrayBuffer());
		await expect(importAll(bytes)).rejects.toMatchObject({ code: 'PolicyDenied' });
	});
});

describe('inspectArchive', () => {
	it('answers a zip in one call, from its directory and the files it needs', async () => {
		const zip = zipSync(SITE, { level: 0 });
		const { report, steps, source } = await inspectAll(zip);
		expect(steps).toBe(1);
		expect(report.format).toBe('zip');
		expectSite(report);
		// the sniff, then windows, not one request for each header and file
		expect(source.reads.length).toBeLessThanOrEqual(4);
	});

	it('reports the sites of a multisite zip and the dump each one uses', async () => {
		const { report } = await inspectAll(
			zipSync(
				{
					'site/web/core/lib/Drupal.php': enc(
						"<?php class Drupal { const VERSION = '11.4.11'; }"
					),
					'site/web/sites/sites.php': enc("<?php\n$sites['shop.example.com'] = 'shop';"),
					'site/web/sites/shop/settings.php': enc(
						"<?php\n$databases['default']['default'] = array('database' => 'shop_db', 'username' => 'u', 'password' => 'SECRET', 'host' => 'h');"
					),
					'site/web/sites/shop/files/a.bin': enc('a'),
					'site/shop.sql': enc('USE shop_db;\nCREATE TABLE users (uid int);\n')
				},
				{ level: 0 }
			)
		);
		expect(report.sites).toEqual([
			{
				siteDir: 'shop',
				hosts: ['shop.example.com'],
				aliases: [],
				filesPath: 'site/web/sites/shop/files',
				databaseName: 'shop_db',
				database: { path: 'site/shop.sql', bytes: expect.any(Number) }
			}
		]);
		expect(JSON.stringify(report)).not.toContain('SECRET');
	});

	it.each([
		['tar', false],
		['tar.gz', true]
	] as const)('takes a %s in steps and reports what one pass does', async (format, gzip) => {
		const bytes = await tarOf(SITE, gzip);
		const whole = await inspectAll(bytes);
		const stepped = await inspectAll(bytes, 64 * 1024);
		expect(whole.steps).toBe(1);
		expect(stepped.steps).toBeGreaterThan(1);
		expect(stepped.report).toEqual(whole.report);
		expect(whole.report.format).toBe(format);
		expectSite(whole.report);
	});

	it('reports a bare dump, plain or gzipped, as one dump', async () => {
		const sql = enc('-- MySQL dump\nCREATE TABLE users (uid int);\n');
		const plain = await inspectAll(sql).catch((e: unknown) => e);
		const report = unrecognizedOf(plain)?.report;
		expect(report).toMatchObject({
			format: 'sql',
			dumps: [{ path: 'database.sql', bytes: sql.byteLength }],
			code: { entries: 0, bytes: 0 }
		});
		expect(report).not.toHaveProperty('cms');
		const packed = new Uint8Array(
			await new Response(
				new Blob([sql]).stream().pipeThrough(new CompressionStream('gzip'))
			).arrayBuffer()
		);
		const gzipped = await inspectAll(packed).catch((e: unknown) => e);
		expect(unrecognizedOf(gzipped)?.report).toMatchObject({
			format: 'sql.gz',
			dumps: [{ path: 'database.sql.gz', bytes: packed.byteLength }]
		});
	});

	it('counts a files-only archive without inventing a site', async () => {
		const error = await inspectAll(
			zipSync({ 'a.jpg': noise(10, 3), 'styles/b.jpg': noise(10, 4) })
		).catch((e: unknown) => e);
		expect(error).toMatchObject({ code: 'UnsupportedFeature' });
		const report = unrecognizedOf(error)?.report;
		expect(report).toMatchObject({
			root: '',
			composer: { json: false, lock: false, vendor: false, packages: null },
			code: { entries: 2, bytes: 20 }
		});
		expect(report).not.toHaveProperty('cms');
		expect(report?.problems.map((p) => p.code)).toContain('no-cms');
		expect(report?.version).toBeUndefined();
		expect(report?.database).toBeUndefined();
	});

	it('refuses an upload that is none of the formats', async () => {
		await expect(inspectAll(enc('just some text'))).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
	});
});
