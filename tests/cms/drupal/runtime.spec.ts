import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { packMember } from '../../../src/bake/pack';
import type { BakeInput, BakedFile } from '../../../src/bake/types';
import { bakeDrupalRuntime } from '../../../src/cms/drupal/runtime';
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
	const dir = await mkdtemp(join(tmpdir(), 'buildsmith-runtime-'));
	const path = join(dir, 'site.sqlite');
	const db = new DatabaseSync(path);
	db.exec('CREATE TABLE config (collection TEXT, name TEXT, data BLOB)');
	db.close();
	const bytes = new Uint8Array(await readFile(path));
	await rm(dir, { recursive: true });
	return bytes;
}

const TWIG = 'sites/default/files/php/twig/abc';

async function build(
	settings: string,
	anachron?: Record<string, string>,
	loaded: { anachronMount?: BakedFile[]; trace?: string[] } = {},
	extra: Record<string, string> = {}
): Promise<Map<string, Uint8Array>> {
	const tree = await inputOf({
		'core/lib/Drupal.php': '<?php class Drupal {}',
		'core/misc/drupal.js': 'var Drupal;',
		'core/tests/t.php': '<?php',
		'sites/default/settings.php': settings,
		...extra
	});
	const site: BakedFile[] = [
		{ path: 'site.sqlite', bytes: await siteDatabase() },
		{ path: TWIG, bytes: enc.encode('<?php // compiled') },
		{ path: 'twig-bake.json', bytes: enc.encode('{}') }
	];
	const files = await bakeDrupalRuntime({
		tree,
		driver: {
			drupflare: await inputOf({ 'drupflare.info.yml': 'name: x', 'js/a.js': 'a()' }),
			rom: await inputOf({ 'cfw_do_sqlite.info.yml': 'name: y' }),
			streamHttp: await inputOf({ 'src/Client.php': '<?php class Client {}' })
		},
		site,
		openDatabase: openSqliteReader,
		anachron: anachron ? await inputOf(anachron) : undefined,
		...loaded
	});
	return new Map(files.map((file) => [file.path, file.bytes] as const));
}

async function packed(files: Map<string, Uint8Array>, path: string): Promise<string | null> {
	const index = JSON.parse(dec.decode(files.get('assets/drupal-pf/core.pf.json')));
	const bytes = await packMember(index, files.get('assets/drupal-pf/core.pf.bin')!, path);
	return bytes ? dec.decode(bytes) : null;
}

describe('bakeDrupalRuntime', () => {
	it('writes each part where a release payload carries it', async () => {
		const files = await build('<?php');

		for (const path of [
			'assets/driver.json',
			'assets/drupal-pf/core.pf.bin',
			'assets/drupal-pf/core.pf.json',
			'assets/core/misc/drupal.js',
			'assets/modules/custom/drupflare/js/a.js',
			'assets/agg/manifest.json',
			'assets/drupal-sql/manifest.json',
			'assets/drupal/twig-bake.json'
		])
			expect([...files.keys()]).toContain(path);
	});

	it('packs the driver modules and the compiled twig with the tree, and no tests', async () => {
		const files = await build('<?php');

		expect(await packed(files, 'libraries/drupflare-stream-http/src/Client.php')).toBe(
			'<?php class Client {}'
		);
		expect(await packed(files, TWIG)).toBe('<?php // compiled');
		expect(await packed(files, 'core/tests/t.php')).toBeNull();
	});

	it('packs only the compiled Twig of this bake, not one an earlier bake left in the tree', async () => {
		const files = await build(
			'<?php',
			undefined,
			{},
			{
				'sites/default/files/php/twig/stale': '<?php // earlier bake'
			}
		);

		expect(await packed(files, 'sites/default/files/php/twig/stale')).toBeNull();
		expect(await packed(files, TWIG)).toBe('<?php // compiled');
	});

	it('packs the anachron mount a site loaded, even when a trace did not open it', async () => {
		// a trace keeps every vendor PHP file, but not a JSON file under the mount
		const mount = [
			{ path: 'vendor/drupflare/anachron/src/Data/map.json', bytes: enc.encode('{"a":1}') }
		];
		const files = await build('<?php', undefined, { anachronMount: mount, trace: [] });

		expect(await packed(files, 'vendor/drupflare/anachron/src/Data/map.json')).toBe('{"a":1}');
	});

	it('carries anachron for a site to fetch when the package is given', async () => {
		const files = await build('<?php', {
			'package.json': '{"version":"9.9.9"}',
			'composer.json': '{"autoload":{"files":["src/boot.php"]}}',
			'src/boot.php': '<?php',
			'ts/index.ts': 'not shipped'
		});

		const asset = JSON.parse(dec.decode(files.get('assets/anachron.json')));

		expect(asset.autoload.files).toContain('src/boot.php');
		expect(asset.files.map((f: { path: string }) => f.path)).not.toContain(
			'vendor/drupflare/anachron/ts/index.ts'
		);
	});

	it('refuses a settings file that holds a database password', async () => {
		for (const settings of [
			"<?php\n$databases['default']['default'] = ['password' => 'planted'];\n",
			"<?php\n$databases['default']['default']['password'] = 'planted';\n",
			"<?php\n$databases['d']['d']['password'] = getenv('DB') ?: 'planted';\n",
			"<?php\n$databases['d']['d']['password'] = $_ENV['DB'] ?? 'planted';\n",
			"<?php\n$secret = 'planted';\n$databases['d']['d']['password'] = $secret;\n",
			"<?php\n$databases['d']['d']['password'] = getenv('DB')\n\t?: 'planted';\n",
			"<?php\n$databases = ['password' => getenv('DB')\n\t?? 'planted'];\n",
			"<?php\n$databases['d']['d']['password'] .= 'planted';\n"
		])
			await expect(build(settings)).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('accepts an empty, environment or commented-out password', async () => {
		const settings = [
			'<?php',
			"/** 'password' => 'sqlpassword', */",
			"$databases['a']['a'] = ['password' => ''];",
			"$databases['b']['b']['password'] = getenv('DB');"
		].join('\n');

		await expect(build(settings)).resolves.toBeInstanceOf(Map);
	});

	it('blanks the hash salt before it reaches the pack', async () => {
		const files = await build("<?php\n$settings['hash_salt'] = 'planted-value';\n");

		const settings = await packed(files, 'sites/default/settings.php');

		expect(settings).not.toContain('planted-value');
		expect(settings).toContain("$settings['hash_salt'] = '';");
	});
});
