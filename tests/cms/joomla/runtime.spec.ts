import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { packMember } from '../../../src/bake/pack';
import type { BakeInput, BakedFile } from '../../../src/bake/types';
import { bakeJoomlaRuntime } from '../../../src/cms/joomla/runtime';
import type { TreeEntry } from '../../../src/core/types';
import { openSqliteReader } from '../../../src/hosts/node/sqlite-reader';
import { createMemoryBlobStore, putBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';

const enc = new TextEncoder();
const dec = new TextDecoder();

async function inputOf(files: Record<string, string>): Promise<BakeInput> {
	const blobs = createMemoryBlobStore();
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		const bytes = enc.encode(text);
		const digest = await putBytes(blobs, bytes);
		entries.push({ path, mode: '100644', size: bytes.byteLength, digest });
	}
	return { tree: await buildManifest(entries), blobs };
}

async function siteDatabase(): Promise<Uint8Array> {
	const dir = await mkdtemp(join(tmpdir(), 'buildsmith-joomla-runtime-'));
	const path = join(dir, 'site.sqlite');
	const db = new DatabaseSync(path);
	db.exec(`
		CREATE TABLE jos_users (id INTEGER PRIMARY KEY, username TEXT, password TEXT, activation TEXT);
		CREATE TABLE jos_session (session_id TEXT PRIMARY KEY, data TEXT);
		CREATE TABLE jos_extensions (
			extension_id INTEGER PRIMARY KEY, type TEXT, folder TEXT, element TEXT, enabled INTEGER
		);
		INSERT INTO jos_users VALUES (42, 'admin', 'planted-hash', 'planted-key');
		INSERT INTO jos_session VALUES ('planted-session', 'x');
		INSERT INTO jos_extensions VALUES (1, 'plugin', 'content', 'finder', 1);
	`);
	db.close();
	const bytes = new Uint8Array(await readFile(path));
	await rm(dir, { recursive: true });
	return bytes;
}

const TREE = {
	'libraries/src/Foo.php': '<?php class Foo {}',
	'installation/index.php': '<?php // installer',
	'tests/t.php': '<?php',
	'configuration.php': "<?php\nclass JConfig {\n\tpublic $secret = 'planted-secret';\n}\n",
	'README.txt': 'not packed'
};

async function build(tree: Record<string, string>): Promise<Map<string, Uint8Array>> {
	const files = await bakeJoomlaRuntime({
		tree: await inputOf(tree),
		driver: {
			drupflare: await inputOf({
				'src/Joomla/Driver.php': '<?php class Driver {}',
				'src/Joomla/admin/services/provider.php': '<?php return 1;',
				'js/owner-panel.js': '"use strict";',
				'src/Wp/Bridge.php': '<?php class Bridge {}',
				'src/Shim/CurlShim.php': '<?php class CurlShim {}'
			}),
			rom: await inputOf({ 'src/Rom.php': '<?php' }),
			streamHttp: await inputOf({ 'src/Client.php': '<?php class Client {}' })
		},
		database: await siteDatabase(),
		openDatabase: openSqliteReader
	});
	return new Map(files.map((file: BakedFile) => [file.path, file.bytes] as const));
}

async function packed(files: Map<string, Uint8Array>, path: string): Promise<string | null> {
	const index = JSON.parse(dec.decode(files.get('assets/joomla/pf/core.pf.json')));
	const bytes = await packMember(index, files.get('assets/joomla/pf/core.pf.bin')!, path);
	return bytes ? dec.decode(bytes) : null;
}

async function replayed(files: Map<string, Uint8Array>): Promise<DatabaseSync> {
	const out = new DatabaseSync(':memory:');
	const chunks = [...files.keys()]
		.filter((path) => /^assets\/joomla\/sql\/\d{4}\.json$/.test(path))
		.sort();
	for (const path of chunks) {
		const body = JSON.parse(dec.decode(files.get(path)!)) as {
			statements: { s: string; p: never[] }[];
		};
		for (const st of body.statements) out.prepare(st.s).run(...st.p);
	}
	return out;
}

describe('bakeJoomlaRuntime', () => {
	it('writes each part where a release payload carries it', async () => {
		const files = await build(TREE);

		for (const path of [
			'assets/joomla/driver.json',
			'assets/joomla/pf/core.pf.bin',
			'assets/joomla/pf/core.pf.json',
			'assets/joomla/sql/manifest.json',
			'assets/joomla/sql/0000.json'
		])
			expect([...files.keys()]).toContain(path);
	});

	it('packs the PHP of the tree and drops the installer and tests', async () => {
		const files = await build(TREE);

		expect(await packed(files, 'libraries/src/Foo.php')).toBe('<?php class Foo {}');
		expect(await packed(files, 'installation/index.php')).toBeNull();
		expect(await packed(files, 'tests/t.php')).toBeNull();
		expect(await packed(files, 'README.txt')).toBeNull();
	});

	it('serves media and template static files at their paths under the site directory', async () => {
		const files = await build({
			...TREE,
			'media/system/css/system.css': 'css',
			'templates/cassiopeia/images/logo.svg': 'svg',
			'administrator/templates/atum/css/template.css': 'atum',
			'images/sample.png': 'png'
		});

		expect(dec.decode(files.get('assets/joomla-site/media/system/css/system.css')!)).toBe(
			'css'
		);
		expect(files.has('assets/joomla-site/templates/cassiopeia/images/logo.svg')).toBe(true);
		expect(files.has('assets/joomla-site/administrator/templates/atum/css/template.css')).toBe(
			true
		);
		expect(files.has('assets/joomla-site/images/sample.png')).toBe(false);
		expect(files.has('assets/joomla-site/libraries/src/Foo.php')).toBe(false);
		expect(files.has('assets/media/system/css/system.css')).toBe(false);
	});

	it('writes a site _headers and a copy of the pack the site reads', async () => {
		const files = await build({ ...TREE, 'media/system/css/system.css': 'css' });

		expect(dec.decode(files.get('assets/joomla-site/_headers')!)).toContain(
			'/media/*.css\n  Cache-Control: public, max-age=31536000, immutable\n'
		);
		expect(files.has('assets/joomla-site/joomla/pf/core.pf.bin')).toBe(true);
	});

	it('refuses a copy of configuration.php under any name, and packs an empty one', async () => {
		const copy = "<?php\nclass JConfig {\n\tpublic $password = 'live';\n}\n";
		await expect(build({ ...TREE, 'libraries/old/backup.php': copy })).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		await expect(
			build({ ...TREE, 'libraries/old/blank.php': copy.replace("'live'", "''") })
		).resolves.toBeDefined();
	});

	it('leaves configuration.php and its credentials out of the pack', async () => {
		const files = await build(TREE);

		expect(await packed(files, 'configuration.php')).toBeNull();
		expect(await packed(files, 'libraries/src/Foo.php')).not.toBeNull();
	});

	it('mounts the driver map under cfw/ with the Joomla bridge and the shims', async () => {
		const files = await build(TREE);

		const driver = JSON.parse(dec.decode(files.get('assets/joomla/driver.json')!));

		expect(Object.keys(driver).sort()).toEqual([
			'administrator/components/com_drupflare/owner-panel.js',
			'administrator/components/com_drupflare/services/provider.php',
			'cfw/Joomla/Driver.php',
			'cfw/Wp/Bridge.php',
			'cfw/lib/Shim/CurlShim.php',
			'cfw/stream-http/Client.php'
		]);
	});

	it('replays the chunks into a database with no password hash or session row', async () => {
		const files = await build(TREE);

		const out = await replayed(files);

		expect(out.prepare('SELECT password FROM jos_users').get()).toEqual({ password: '!' });
		expect(out.prepare('SELECT COUNT(*) AS n FROM jos_session').get()).toEqual({ n: 0 });
		expect(out.prepare('SELECT enabled FROM jos_extensions').get()).toEqual({ enabled: 0 });
	});

	it('refuses a tree that still carries a hash salt', async () => {
		await expect(
			build({ ...TREE, 'libraries/src/Salt.php': "<?php $settings['hash_salt'] = 'x';" })
		).rejects.toThrow();
	});
});
