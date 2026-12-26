import { describe, expect, it } from 'vitest';
import {
	deliveryPackages,
	eachDeliveryPackage,
	preparedFromTree
} from '../../../src/cms/drupal/delivery';
import { parseLock } from '../../../src/composer/lock';
import { hashBytes, toHex } from '../../../src/core/hash';
import type { TreeEntry } from '../../../src/core/types';
import { createTreeOverBlobs } from '../../../src/storage/blob-helpers';
import { createMemoryBlobStore, putBytes } from '../../../src/storage/cas';
import { buildManifest } from '../../../src/storage/manifest';

const enc = (text: string) => new TextEncoder().encode(text);

async function prepared() {
	const blobs = createMemoryBlobStore();
	const files: [string, Uint8Array][] = [
		['web/core/lib/Drupal.php', enc('<?php')],
		['web/modules/contrib/token/token.module', enc('<?php')],
		['web/modules/contrib/token/icon.png', new Uint8Array([137, 80, 0, 1])],
		['web/modules/custom/mine/mine.info.yml', enc('name: Mine')],
		['web/libraries/popper/popper.js', enc('x')],
		['vendor/acme/lib/src/A.php', enc('<?php')]
	];
	const entries: TreeEntry[] = [];
	for (const [path, bytes] of files)
		entries.push({
			path,
			mode: '100644',
			size: bytes.byteLength,
			digest: await putBytes(blobs, bytes)
		});
	const lock = parseLock({
		'content-hash': 'x',
		packages: [
			{ name: 'drupal/core', version: '11.4.1', type: 'drupal-core' },
			{ name: 'drupal/token', version: '1.15.0', type: 'drupal-module' },
			{
				name: 'acme/lib',
				version: '2.0.0',
				type: 'library',
				autoload: { 'psr-4': { 'Acme\\': 'src/' }, 'exclude-from-classmap': ['/tests/'] }
			}
		],
		'packages-dev': []
	});
	const selected = [
		['drupal/core', '11.4.1', 'web/core'],
		['drupal/token', '1.15.0', 'web/modules/contrib/token'],
		['acme/lib', '2.0.0', 'vendor/acme/lib']
	].map(([name, version, installPath]) => ({
		name: name as string,
		version: version as string,
		installPath: installPath as string,
		provenance: 'lock-digest' as const,
		plugin: false
	}));
	return { blobs, project: { manifest: await buildManifest(entries), selected, lock } };
}

async function store(files: Record<string, string>) {
	const blobs = createMemoryBlobStore();
	const trees = createTreeOverBlobs(blobs);
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		entries.push({
			path,
			mode: '100644',
			size: enc(text).byteLength,
			digest: await putBytes(blobs, enc(text))
		});
	}
	return { blobs, trees, tree: (await trees.put(entries)).digest };
}

describe('delivery packages', () => {
	it('reads the same shape back from a stored tree', async () => {
		const blobs = createMemoryBlobStore();
		const trees = createTreeOverBlobs(blobs);
		const file = async (path: string, text: string): Promise<TreeEntry> => ({
			path,
			mode: '100644',
			size: enc(text).byteLength,
			digest: await putBytes(blobs, enc(text))
		});
		const tree = await trees.put([
			await file(
				'composer.lock',
				JSON.stringify({
					'content-hash': 'x',
					packages: [{ name: 'drupal/token', version: '1.15.0', type: 'drupal-module' }],
					'packages-dev': []
				})
			),
			await file(
				'vendor/composer/installed.json',
				JSON.stringify({
					packages: [
						{
							name: 'drupal/token',
							version: '1.15.0',
							'install-path': '../../web/modules/contrib/token'
						},
						{ name: 'acme/meta', version: '1.0.0', 'install-path': null }
					]
				})
			),
			await file('web/modules/contrib/token/token.module', '<?php')
		]);
		const project = await preparedFromTree(tree.digest, { blobs, trees });
		const delivery = await deliveryPackages(project, blobs);
		expect(delivery.packages).toMatchObject([
			{
				name: 'drupal/token',
				version: '1.15.0',
				mount: 'modules/contrib/token',
				files: [{ path: 'modules/contrib/token/token.module', text: true }]
			}
		]);
	});

	it('splits the tree into packages a site can take, without core', async () => {
		const { blobs, project } = await prepared();
		const delivery = await deliveryPackages(project, blobs);
		expect(delivery.core).toBe('11.4.1');
		expect(delivery.packages.map((p) => [p.name, p.mount, p.outsideWebroot])).toEqual([
			['acme/lib', 'vendor/acme/lib', true],
			['drupal/token', 'modules/contrib/token', false],
			['libraries/popper', 'libraries/popper', false],
			['mine', 'modules/custom/mine', false]
		]);
		expect(delivery.packages[0]?.autoload).toEqual({ 'psr-4': { 'Acme\\': 'src/' } });
	});

	it('reads a site under a top folder with no composer files, hand-unpacked modules and all', async () => {
		const blobs = createMemoryBlobStore();
		const trees = createTreeOverBlobs(blobs);
		const entries: TreeEntry[] = [];
		for (const path of [
			'mysite/core/lib/Drupal.php',
			'mysite/core/modules/node/node.info.yml',
			'mysite/modules/token/token.info.yml',
			'mysite/modules/token/tests/token_test/token_test.info.yml',
			'mysite/themes/contrib/gin/gin.info.yml',
			'mysite/sites/default/settings.php',
			'elsewhere/modules/no/no.info.yml'
		]) {
			entries.push({
				path,
				mode: '100644',
				size: 1,
				digest: await putBytes(blobs, enc('x'))
			});
		}
		const tree = await trees.put(entries);
		const project = await preparedFromTree(tree.digest, { blobs, trees }, { root: 'mysite' });
		const seen: string[] = [];
		for await (const pkg of eachDeliveryPackage(project, blobs, { webroot: '' })) {
			seen.push(`${pkg.mount} ${pkg.files.length}`);
		}
		expect(seen).toEqual(['modules/token 2', 'themes/contrib/gin 1']);
	});

	it('takes a tree with a composer.json and no lock, and refuses a lock with no install', async () => {
		const { trees, blobs, tree } = await store({ 'composer.json': '{}' });
		const project = await preparedFromTree(tree, { blobs, trees });
		expect((await deliveryPackages(project, blobs)).packages).toEqual([]);
		const locked = await store({
			'composer.json': '{}',
			'composer.lock': '{"content-hash":"x","packages":[],"packages-dev":[]}'
		});
		await expect(preparedFromTree(locked.tree, locked)).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});

	it('delivers a module or theme uploaded on its own, submodules and all', async () => {
		const one = await store({
			'shop.info.yml': 'name: Shop\ntype: module',
			'shop.module': '<?php',
			'composer.json': '{"type":"drupal-module"}',
			'composer.lock': '{}',
			'modules/shop_tax/shop_tax.info.yml': 'type: module'
		});
		const project = await preparedFromTree(one.tree, one);
		const delivery = await deliveryPackages(project, one.blobs);
		expect(delivery.packages.map((p) => [p.name, p.mount, p.files.length])).toEqual([
			['shop', 'modules/custom/shop', 5]
		]);
		expect(delivery.packages[0]!.files.map((f) => f.path)).toContain(
			'modules/custom/shop/modules/shop_tax/shop_tax.info.yml'
		);
	});

	it('marks a package under sites/<dir> with its site and leaves sites/all shared', async () => {
		const one = await store({
			'web/core/lib/Drupal.php': '<?php',
			'web/sites/default/modules/custom/mine/mine.info.yml': 'name: Mine',
			'web/sites/default/themes/mytheme/mytheme.info.yml': 'name: T',
			'web/sites/default/libraries/lib1/lib.js': 'x',
			'web/sites/all/modules/shared/shared.info.yml': 'name: S',
			'web/modules/custom/own/own.info.yml': 'name: O'
		});
		const project = await preparedFromTree(one.tree, one);
		const delivery = await deliveryPackages(project, one.blobs);
		expect(delivery.packages.map((p) => [p.name, p.mount, p.site])).toEqual([
			['own', 'modules/custom/own', undefined],
			['shared', 'sites/all/modules/shared', undefined],
			['sites/default/libraries/lib1', 'sites/default/libraries/lib1', 'default'],
			['mine', 'sites/default/modules/custom/mine', 'default'],
			['mytheme', 'sites/default/themes/mytheme', 'default']
		]);
	});

	it('delivers a mix of loose modules and themes, each by its type', async () => {
		const mix = await store({
			'mail/mail.info.yml': 'type: module',
			'paper/paper.info.yml': "type: 'theme'",
			'paper/css/a.css': 'a{}'
		});
		const project = await preparedFromTree(mix.tree, mix);
		const delivery = await deliveryPackages(project, mix.blobs, { webroot: 'web' });
		expect(delivery.packages.map((p) => [p.mount, p.files.map((f) => f.path)])).toEqual([
			['modules/custom/mail', ['modules/custom/mail/mail.info.yml']],
			[
				'themes/custom/paper',
				['themes/custom/paper/css/a.css', 'themes/custom/paper/paper.info.yml']
			]
		]);
	});

	it('delivers a drupal 7 upload as it is, with no info file added', async () => {
		const old = await store({
			'shop/shop.info': 'core = 7.x',
			'shop/shop.module': '<?php',
			'paper/paper.info': 'core = 7.x\nengine = phptemplate',
			'paper/template.php': '<?php'
		});
		const project = await preparedFromTree(old.tree, old);
		const delivery = await deliveryPackages(project, old.blobs);
		expect(delivery.packages.map((p) => [p.mount, p.files.map((f) => f.path)])).toEqual([
			[
				'themes/custom/paper',
				['themes/custom/paper/paper.info', 'themes/custom/paper/template.php']
			],
			[
				'modules/custom/shop',
				['modules/custom/shop/shop.info', 'modules/custom/shop/shop.module']
			]
		]);
	});

	it('flags a file too large for one request', async () => {
		const { blobs, project } = await prepared();
		const delivery = await deliveryPackages(project, blobs, { maxRequestBytes: 1030 });
		const flagged = delivery.packages.flatMap((p) => p.files).filter((f) => f.oversize);
		expect(flagged.map((f) => f.path)).toContain('modules/custom/mine/mine.info.yml');
		expect(flagged.map((f) => f.path)).not.toContain('libraries/popper/popper.js');
	});

	it('hashes the bytes and marks the files that are not text', async () => {
		const { blobs, project } = await prepared();
		const token = (await deliveryPackages(project, blobs)).packages[1];
		const module = token?.files.find((f) => f.path === 'modules/contrib/token/token.module');
		expect(module).toEqual({
			path: 'modules/contrib/token/token.module',
			hash: toHex(hashBytes('sha256', enc('<?php'))),
			bytes: 5,
			text: true
		});
		expect(token?.files.find((f) => f.path.endsWith('icon.png'))?.text).toBe(false);
	});
});
