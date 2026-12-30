import { describe, expect, it } from 'vitest';
import {
	bakeDriver,
	driverIdentity,
	driverPins,
	serialiseDriverDigest,
	type DriverSources
} from '../../src/bake/driver';
import type { BakeInput } from '../../src/bake/types';
import { BuildsmithError } from '../../src/core/errors';
import { sha256Hex } from '../../src/core/hash';
import type { TreeEntry } from '../../src/core/types';
import { createMemoryBlobStore, putBytes } from '../../src/storage/cas';
import { buildManifest } from '../../src/storage/manifest';

const enc = new TextEncoder();

type Content = string | Uint8Array;

async function sourceOf(files: Record<string, Content>): Promise<BakeInput> {
	const blobs = createMemoryBlobStore();
	const entries: TreeEntry[] = [];
	for (const [path, content] of Object.entries(files)) {
		const bytes = typeof content === 'string' ? enc.encode(content) : content;
		const digest = await putBytes(blobs, bytes);
		entries.push({ path, mode: '100644', size: bytes.length, digest });
	}
	return { tree: await buildManifest(entries), blobs };
}

const ROUTING = `drupflare.admin:
  path: '/admin/drupflare'
  requirements:
    _permission: 'administer drupflare'
drupflare.status:
  path: '/admin/drupflare/status'
  requirements:
    _permission: 'access drupflare status'
`;

function drupflareFiles(overrides: Record<string, Content> = {}): Record<string, Content> {
	return {
		'drupflare.info.yml': 'name: drupflare',
		'drupflare.module': '<?php',
		'drupflare.routing.yml': ROUTING,
		'drupflare.links.task.yml': 'tabs: true',
		'help_topics/a.html.twig': '---\ntitle: a\n---',
		'help_topics/readme.md': 'not packed',
		'src/Foo.php': '<?php class Foo {}',
		'src/notes.txt': 'not packed',
		'src/Wp/db.php': '<?php // wp drop-in',
		'src/Wp/Bridge.php': '<?php // bridge',
		'src/Wp/mu/plugin.php': '<?php // mu plugin',
		'src/Joomla/Driver.php': '<?php // joomla driver',
		'src/Joomla/admin/View.php': '<?php // joomla admin view',
		'js/owner-panel.js': 'owner panel',
		'src/Degradation.php': '<?php // shim',
		'src/Http/Park.php': '<?php // park',
		'tests/FooTest.php': '<?php // test',
		'stubs/ext.php': '<?php // stub',
		'node_modules/pkg/a.php': '<?php // vendored',
		...overrides
	};
}

async function fixtureSources(): Promise<DriverSources> {
	return {
		drupflare: await sourceOf(drupflareFiles()),
		rom: await sourceOf({
			'cfw_do_sqlite.info.yml': 'name: cfw_do_sqlite',
			'src/Driver/Conn.php': '<?php class Conn {}',
			'src/Sql/Shadow.php': '<?php // another cms loads this'
		}),
		streamHttp: await sourceOf({
			'src/Client.php': '<?php class Client {}',
			'README.md': 'outside src'
		})
	};
}

async function bakedMap(sources: DriverSources, cms?: 'wordpress' | 'joomla') {
	const [file] = await bakeDriver(sources, { cms: cms ?? 'drupal' });
	const map = JSON.parse(new TextDecoder().decode(file!.bytes)) as Record<string, string>;
	return { file: file!, map };
}

describe('bakeDriver', () => {
	it('packs the drupal module set under the mount paths the worker reads', async () => {
		const { file, map } = await bakedMap(await fixtureSources());
		expect(file.path).toBe('driver.json');
		expect(Object.keys(map).sort()).toEqual(
			[
				'libraries/drupflare-stream-http/src/Client.php',
				'modules/custom/cfw_do_sqlite/cfw_do_sqlite.info.yml',
				'modules/custom/cfw_do_sqlite/src/Driver/Conn.php',
				'modules/custom/drupflare/drupflare.info.yml',
				'modules/custom/drupflare/drupflare.links.task.yml',
				'modules/custom/drupflare/drupflare.module',
				'modules/custom/drupflare/drupflare.routing.yml',
				'modules/custom/drupflare/help_topics/a.html.twig',
				'modules/custom/drupflare/src/Degradation.php',
				'modules/custom/drupflare/src/Foo.php',
				'modules/custom/drupflare/src/Http/Park.php'
			].sort()
		);
		expect(map['modules/custom/drupflare/src/Foo.php']).toBe('<?php class Foo {}');
	});

	it('strips comments from the PHP files and keeps the rest as written', async () => {
		const sources = await fixtureSources();
		sources.drupflare = await sourceOf(
			drupflareFiles({
				'src/Foo.php': '<?php\n// gone\nclass Foo {}\n',
				'drupflare.module': '<?php\n# gone\n'
			})
		);
		const { map } = await bakedMap(sources);
		expect(map['modules/custom/drupflare/src/Foo.php']).toBe('<?php\n \nclass Foo {}\n');
		expect(map['modules/custom/drupflare/drupflare.module']).toBe('<?php\n \n');
		expect(map['modules/custom/drupflare/drupflare.routing.yml']).toBe(ROUTING);
		const [raw] = await bakeDriver(sources, { cms: 'drupal', stripComments: false });
		const rawMap = JSON.parse(new TextDecoder().decode(raw!.bytes)) as Record<string, string>;
		expect(rawMap['modules/custom/drupflare/src/Foo.php']).toBe(
			'<?php\n// gone\nclass Foo {}\n'
		);
	});

	it('round trips through a reader that mirrors the worker mount', async () => {
		const { map } = await bakedMap(await fixtureSources());
		const fs = new Map<string, string>();
		for (const [rel, source] of Object.entries(map)) fs.set(`/drupal/${rel}`, source);
		expect(fs.get('/drupal/libraries/drupflare-stream-http/src/Client.php')).toBe(
			'<?php class Client {}'
		);
		expect(fs.has('/drupal/modules/custom/drupflare/src/Wp/db.php')).toBe(false);
	});

	it('is byte-identical for the same input', async () => {
		const sources = await fixtureSources();
		const first = await bakeDriver(sources, { cms: 'drupal' });
		const second = await bakeDriver(sources, { cms: 'drupal' });
		expect(second[0]!.bytes).toEqual(first[0]!.bytes);
	});

	it('packs the wordpress drop-in, mu-plugin and shim mounts', async () => {
		const { file, map } = await bakedMap(await fixtureSources(), 'wordpress');
		expect(file.path).toBe('wordpress/driver.json');
		expect(Object.keys(map).sort()).toEqual([
			'wp-content/Bridge.php',
			'wp-content/db.php',
			'wp-content/mu-plugins/drupflare-host/lib/Degradation.php',
			'wp-content/mu-plugins/drupflare-host/lib/Http/Park.php',
			'wp-content/mu-plugins/drupflare-host/owner-panel.js',
			'wp-content/mu-plugins/plugin.php'
		]);
	});

	it('packs the joomla bridge, shim and stream-http mounts', async () => {
		const { file, map } = await bakedMap(await fixtureSources(), 'joomla');
		expect(file.path).toBe('joomla/driver.json');
		expect(Object.keys(map).sort()).toEqual([
			'administrator/components/com_drupflare/View.php',
			'administrator/components/com_drupflare/owner-panel.js',
			'cfw/Joomla/Driver.php',
			'cfw/Wp/Bridge.php',
			'cfw/lib/Degradation.php',
			'cfw/lib/Http/Park.php',
			'cfw/stream-http/Client.php'
		]);
	});

	it('refuses a source with no module files under a row', async () => {
		const sources = await fixtureSources();
		sources.rom = await sourceOf({ 'README.md': 'nothing packed here' });
		await expect(bakeDriver(sources, { cms: 'drupal' })).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});

	it('refuses a symlink where a module file should be', async () => {
		const sources = await fixtureSources();
		sources.drupflare = {
			tree: await buildManifest([
				{ path: 'src/Foo.php', mode: '120000', size: 0, target: 'Degradation.php' }
			]),
			blobs: createMemoryBlobStore()
		};
		const failure = await bakeDriver(sources, { cms: 'drupal' }).catch((e: unknown) => e);
		expect(failure).toBeInstanceOf(BuildsmithError);
		expect((failure as BuildsmithError).code).toBe('UnsupportedFeature');
	});

	it('refuses a module file that is not UTF-8', async () => {
		const sources = await fixtureSources();
		sources.drupflare = await sourceOf(
			drupflareFiles({ 'src/Foo.php': new Uint8Array([0xff, 0xfe, 0xfd]) })
		);
		await expect(bakeDriver(sources, { cms: 'drupal' })).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
	});
});

describe('driverIdentity', () => {
	it('digests the bytes and reads the declared routes and their permissions', async () => {
		const [file] = await bakeDriver(await fixtureSources(), { cms: 'drupal' });
		const identity = driverIdentity(file!.bytes);
		expect(identity.digest).toBe(sha256Hex(file!.bytes).slice(0, 16));
		expect(identity.routes).toEqual(['drupflare.admin', 'drupflare.status']);
		expect(identity.routePermissions).toEqual({
			'drupflare.admin': 'administer drupflare',
			'drupflare.status': 'access drupflare status'
		});
	});
});

describe('serialiseDriverDigest', () => {
	const identity = {
		digest: '990503da8a75b380',
		routes: ['drupflare.admin', 'drupflare.status'],
		routePermissions: { 'drupflare.admin': 'administer drupflare site' }
	};

	it('writes the digest, routes and permissions the drupal worker compiles in', () => {
		const source = serialiseDriverDigest(identity, 'drupal');
		expect(source).toContain("export const DRIVER_DIGEST = '990503da8a75b380';");
		expect(source).toContain("\t'drupflare.admin',\n\t'drupflare.status'\n];");
		expect(source).toContain("\t'drupflare.admin': 'administer drupflare site'\n};\n");
	});

	it('writes only the digest for another cms', () => {
		const source = serialiseDriverDigest(identity, 'wordpress');
		expect(source).toContain('DRIVER_DIGEST');
		expect(source).not.toContain('DRIVER_ROUTES');
	});
});

describe('driverPins', () => {
	const pkg = (name: string, version: string, reference: string) => ({
		name,
		version,
		type: 'drupal-module',
		dist: { type: 'zip', url: `https://example.invalid/${name}.zip`, reference },
		require: {},
		autoload: {}
	});

	it('reads the version and dist reference of each driver package', () => {
		const lock = {
			'content-hash': 'abc',
			packages: [
				pkg('drupflare/drupflare', '1.2.3', 'ref-a'),
				pkg('drupflare/rom', '0.4.0', 'ref-b'),
				pkg('drupflare/stream-http', '2.0.1', 'ref-c')
			]
		};
		const pins = driverPins(lock);
		expect(pins['drupflare/drupflare']).toMatchObject({
			version: '1.2.3',
			dist: { reference: 'ref-a' }
		});
		expect(pins['drupflare/rom']?.version).toBe('0.4.0');
		expect(pins['drupflare/stream-http']?.dist?.reference).toBe('ref-c');
	});

	it('refuses a lock that lacks one of the driver packages', () => {
		const lock = {
			'content-hash': 'abc',
			packages: [pkg('drupflare/drupflare', '1.2.3', 'ref-a')]
		};
		expect(() => driverPins(lock)).toThrow(BuildsmithError);
	});
});
