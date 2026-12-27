import { describe, expect, it } from 'vitest';
import {
	deliveryFile,
	deliveryPackages,
	eachDeliveryPackage,
	listDeliveryPackages,
	modifyNameOf,
	packedRuntimePackages,
	preparedFromTree,
	runtimePackages
} from '../../../src/cms/drupal/delivery';
import { drupalFullSet } from '../../../src/cms/drupal/pack-rules';
import { parseLock } from '../../../src/composer/lock';
import { hashBytes, toHex } from '../../../src/core/hash';
import type { TreeEntry } from '../../../src/core/types';
import { createTreeOverBlobs } from '../../../src/storage/blob-helpers';
import { createMemoryBlobStore, putBytes } from '../../../src/storage/cas';
import { lazyPack } from '../../../src/storage/lazy-pack';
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

	it('keeps the lock and delivers only custom code when allowUninstalled is set', async () => {
		const locked = await store({
			'web/core/lib/Drupal.php': '<?php',
			'web/modules/custom/mine/mine.info.yml': 'name: Mine',
			'composer.lock': JSON.stringify({
				'content-hash': 'x',
				packages: [{ name: 'drupal/token', version: '1.15.0' }],
				'packages-dev': []
			})
		});

		const project = await preparedFromTree(locked.tree, locked, { allowUninstalled: true });

		expect(project.lock.packages.map((p) => p.name)).toEqual(['drupal/token']);
		const delivery = await deliveryPackages(project, locked.blobs);
		expect(delivery.packages.map((p) => p.mount)).toEqual(['modules/custom/mine']);
	});

	it('lists the same packages it delivers without reading a file', async () => {
		const { blobs, project } = await prepared();
		let reads = 0;
		const counting = {
			...blobs,
			get: (...args: Parameters<typeof blobs.get>) => {
				reads++;
				return blobs.get(...args);
			}
		};

		const listed = await listDeliveryPackages(project, counting);

		expect(reads).toBe(0);
		const delivered = await deliveryPackages(project, blobs);
		expect(listed.core).toBe(delivered.core);
		expect(listed.packages.map((p) => [p.name, p.modifyName, p.entries.length])).toEqual(
			delivered.packages.map((p) => [p.name, p.modifyName, p.files.length])
		);
		const entry = listed.packages[0]!.entries[0]!;
		expect(await deliveryFile(blobs, entry)).toEqual(delivered.packages[0]!.files[0]);
	});

	it('names a package the way the modify route takes it', () => {
		expect(modifyNameOf('drupal/token', 'modules/contrib/token')).toBe('token');
		expect(modifyNameOf('acme/lib', 'vendor/acme/lib')).toBe('acme__lib');
		expect(modifyNameOf('mine', 'sites/default/modules/custom/mine')).toBe('mine');
		expect(modifyNameOf('libraries/popper', 'libraries/popper')).toBe('libraries__popper');
	});

	it('reports the packages a runtime lock already carries, with their versions', () => {
		const lock = parseLock({
			'content-hash': 'x',
			packages: [{ name: 'acme/lib', version: '2.0.0' }],
			'packages-dev': [{ name: 'acme/dev', version: '1.0.0' }]
		});

		expect([...runtimePackages(lock)]).toEqual([['acme/lib', '2.0.0']]);
		expect(runtimePackages().has('drupal/core')).toBe(true);
	});

	it('reads the carried packages from a code pack built from a full tree', async () => {
		const lock = JSON.stringify({
			'content-hash': 'x',
			packages: [{ name: 'acme/lib', version: '2.0.0' }],
			'packages-dev': []
		});
		const one = await store({ 'composer.lock': lock, 'vendor/acme/lib/A.php': '<?php' });
		const manifest = (await one.trees.get(one.tree))!;
		const shipped = new Set(drupalFullSet(manifest.entries.map((e) => e.path)));
		const pack = await lazyPack(manifest, one.blobs, { include: (path) => shipped.has(path) });

		const carried = await packedRuntimePackages(pack.index, pack.blob);

		expect([...carried]).toEqual([['acme/lib', '2.0.0']]);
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

	it('leaves a cloud key out of an extension by name and by content, and records it', async () => {
		const one = await store({
			'web/core/lib/Drupal.php': '<?php',
			'web/modules/custom/mine/mine.info.yml': 'name: Mine',
			'web/modules/custom/mine/data/service-account.json': '{"type":"x"}',
			'web/modules/custom/mine/data/billing.json': JSON.stringify({
				type: 'service_account',
				private_key: 'x'
			}),
			'web/modules/custom/mine/data/notes.json': '{"type":"service_account"}',
			'web/modules/custom/mine/docs/service-accounts.md': 'how to make one'
		});
		const project = await preparedFromTree(one.tree, one);
		const delivery = await deliveryPackages(project, one.blobs);
		const [mine] = delivery.packages;
		expect(mine?.files.map((f) => f.path)).toEqual([
			'modules/custom/mine/data/notes.json',
			'modules/custom/mine/docs/service-accounts.md',
			'modules/custom/mine/mine.info.yml'
		]);
		expect(mine?.omitted.map((o) => [o.path, o.reason])).toEqual([
			['modules/custom/mine/data/billing.json', 'credential'],
			['modules/custom/mine/data/service-account.json', 'credential']
		]);
		// a caller that plans from the list and reads one file at a time never sees the keys
		const listed = await listDeliveryPackages(project, one.blobs);
		expect(listed.packages[0]?.entries.map((e) => e.path)).not.toContain(
			'modules/custom/mine/data/billing.json'
		);
	});

	describe('an extension own vendor directory', () => {
		const COMPOSER = { autoload: { 'psr-4': { 'Mine\\': 'src/' } } };
		const withVendor = (files: Record<string, string>, composer: object = COMPOSER) =>
			store({
				'web/core/lib/Drupal.php': '<?php',
				'web/modules/custom/mine/mine.info.yml': 'name: Mine',
				'web/modules/custom/mine/composer.json': JSON.stringify(composer),
				'web/modules/custom/mine/vendor/drupal/core/lib/Drupal.php': '<?php',
				...files
			});
		const deliveredFrom = async (one: Awaited<ReturnType<typeof store>>) => {
			const delivery = await deliveryPackages(
				await preparedFromTree(one.tree, one),
				one.blobs
			);
			return delivery.packages[0]!;
		};

		it('is left out when nothing of the extension needs it, and recorded', async () => {
			const mine = await deliveredFrom(await withVendor({}));
			expect(mine.files.some((f) => f.path.includes('/vendor/'))).toBe(false);
			expect(mine.omitted).toEqual([
				{ path: 'modules/custom/mine/vendor', files: 1, bytes: 5, reason: 'unused-vendor' }
			]);
		});

		it('stays when a PHP file outside tests names it', async () => {
			const mine = await deliveredFrom(
				await withVendor({
					'web/modules/custom/mine/mine.module':
						"<?php\nrequire __DIR__ . '/vendor/autoload.php';\n"
				})
			);
			expect(mine.files.some((f) => f.path.includes('/vendor/'))).toBe(true);
			expect(mine.omitted.some((o) => o.reason === 'unused-vendor')).toBe(false);
		});

		it('is left out when only a test names it', async () => {
			const mine = await deliveredFrom(
				await withVendor({
					'web/modules/custom/mine/tests/src/Boot.php':
						"<?php\nrequire '../vendor/autoload.php';"
				})
			);
			expect(mine.files.some((f) => f.path.includes('/vendor/'))).toBe(false);
		});

		it('stays when the non-dev autoload points into it', async () => {
			const mine = await deliveredFrom(
				await withVendor({}, { autoload: { 'psr-4': { 'Mine\\': 'vendor/acme/src/' } } })
			);
			expect(mine.files.some((f) => f.path.includes('/vendor/'))).toBe(true);
		});

		it('stays when a file cannot be read as text', async () => {
			const mine = await deliveredFrom(
				await withVendor({
					'web/modules/custom/mine/mine.module': '<?php\n\u0000'
				})
			);
			expect(mine.files.some((f) => f.path.includes('/vendor/'))).toBe(true);
		});

		it('is left out of a loose upload too', async () => {
			const loose = await store({
				'shop.info.yml': 'name: Shop\ntype: module',
				'shop.module': '<?php',
				'composer.json': '{"type":"drupal-module"}',
				'vendor/acme/lib/A.php': '<?php'
			});
			const shop = await deliveredFrom(loose);
			expect(shop.mount).toBe('modules/custom/shop');
			expect(shop.files.map((f) => f.path)).not.toContain(
				'modules/custom/shop/vendor/acme/lib/A.php'
			);
			expect(shop.omitted.map((o) => [o.path, o.reason])).toEqual([
				['modules/custom/shop/vendor', 'unused-vendor']
			]);
		});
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
