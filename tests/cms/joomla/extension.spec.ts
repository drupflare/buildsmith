import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { resolveExtension, type ExtensionSource } from '../../../src/cms/joomla';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import { digestOf } from '../../../src/core/hash';
import { createMemoryHost } from '../../../src/hosts/memory';
import { COMPONENT, enc, fetchOf, PROBE_FILES, tarGzOf, zipOf } from './fixtures';

describe('resolveExtension', () => {
	const host = () => createMemoryHost();
	const meter = () => new BudgetMeter(defaultBudget());

	it('resolves a directory source and finds the manifest at the root', async () => {
		const files = Object.entries(PROBE_FILES).map(([path, text]) => ({
			path,
			bytes: enc.encode(text)
		}));
		const pkg = await resolveExtension(
			{ kind: 'directory', files },
			{ host: host(), meter: meter(), major: 6 }
		);
		expect(pkg.manifest.name).toBe('com_bsprobe');
		expect(pkg.files.map((f) => f.path).sort()).toEqual(Object.keys(PROBE_FILES).sort());
	});

	it('installs the composer.lock packages into vendor/ when the source has none', async () => {
		const url = 'https://packages.test/acme-lib.zip';
		const lib = zipSync({ 'acme-lib-1.0/src/a.php': enc.encode('<?php') });
		const lock = JSON.stringify({
			packages: [
				{
					name: 'acme/lib',
					version: '1.0.0',
					type: 'library',
					dist: { type: 'zip', url },
					require: {},
					autoload: {}
				}
			],
			'packages-dev': [],
			'content-hash': '',
			platform: {},
			'platform-dev': {},
			aliases: [],
			'minimum-stability': 'stable',
			'stability-flags': {}
		});
		const pkg = await resolveExtension(
			{
				kind: 'directory',
				files: [
					{ path: 'com_bsprobe.xml', bytes: enc.encode(COMPONENT) },
					{
						path: 'composer.json',
						bytes: enc.encode('{"require":{"acme/lib":"1.0.0"}}')
					},
					{ path: 'composer.lock', bytes: enc.encode(lock) }
				]
			},
			{ host: createMemoryHost({ fetch: fetchOf({ [url]: lib }) }), meter: meter(), major: 6 }
		);
		expect(pkg.files.map((f) => f.path)).toContain('vendor/acme/lib/src/a.php');
	});

	it('fills vendor/ beside a nested composer.lock, as a component folder ships it', async () => {
		const url = 'https://packages.test/acme-lib.zip';
		const lib = zipSync({ 'acme-lib-1.0/src/a.php': enc.encode('<?php') });
		const lock = JSON.stringify({
			packages: [
				{
					name: 'acme/lib',
					version: '1.0.0',
					type: 'library',
					dist: { type: 'zip', url },
					require: {},
					autoload: {}
				}
			],
			'packages-dev': [],
			'content-hash': '',
			platform: {}
		});
		const pkg = await resolveExtension(
			{
				kind: 'directory',
				files: [
					{ path: 'com_bsprobe.xml', bytes: enc.encode(COMPONENT) },
					{
						path: 'admin/composer.json',
						bytes: enc.encode('{"require":{"acme/lib":"1.0.0"}}')
					},
					{ path: 'admin/composer.lock', bytes: enc.encode(lock) }
				]
			},
			{ host: createMemoryHost({ fetch: fetchOf({ [url]: lib }) }), meter: meter(), major: 6 }
		);
		expect(pkg.files.map((f) => f.path)).toContain('admin/vendor/acme/lib/src/a.php');
	});

	it('keeps a source that already has vendor/ as it is', async () => {
		const lock = JSON.stringify({ packages: [], 'packages-dev': [], platform: {} });
		const pkg = await resolveExtension(
			{
				kind: 'directory',
				files: [
					{ path: 'com_bsprobe.xml', bytes: enc.encode(COMPONENT) },
					{ path: 'composer.json', bytes: enc.encode('{}') },
					{ path: 'composer.lock', bytes: enc.encode(lock) },
					{ path: 'vendor/acme/lib/a.php', bytes: enc.encode('<?php') }
				]
			},
			{ host: host(), meter: meter(), major: 6 }
		);
		expect(pkg.files.filter((f) => f.path.startsWith('vendor/'))).toHaveLength(1);
	});

	it('refuses a directory source with no manifest', async () => {
		await expect(
			resolveExtension(
				{ kind: 'directory', files: [{ path: 'a.php', bytes: enc.encode('<?php') }] },
				{ host: host(), meter: meter(), major: 6 }
			)
		).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});

	it('refuses an unsafe path in a directory source', async () => {
		const files = [
			{ path: 'bsprobe.xml', bytes: enc.encode(COMPONENT) },
			{ path: '../escape.php', bytes: enc.encode('<?php') }
		];
		await expect(
			resolveExtension(
				{ kind: 'directory', files },
				{ host: host(), meter: meter(), major: 6 }
			)
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('unpacks a pinned ZIP and checks its digest', async () => {
		const zip = zipOf(PROBE_FILES);
		const url = 'https://example.test/com_bsprobe.zip';
		const sha = digestOf('sha256', zip).slice('sha256:'.length);
		const h = createMemoryHost({ fetch: fetchOf({ [url]: zip }) });
		const pkg = await resolveExtension(
			{ kind: 'archive', url, sha256: sha },
			{ host: h, meter: meter(), major: 6 }
		);
		expect(pkg.manifest.roots).toEqual(['components/com_bsprobe']);
		expect(pkg.files.map((f) => f.path)).toContain('site/bsprobe.php');
		expect(pkg.notes).toEqual([]);
	});

	it('unpacks a gzipped tar with its top folder stripped', async () => {
		const tgz = tarGzOf(PROBE_FILES, 'com_bsprobe-1.0');
		const url = 'https://example.test/com_bsprobe.tar.gz';
		const sha = digestOf('sha256', tgz).slice('sha256:'.length);
		const h = createMemoryHost({ fetch: fetchOf({ [url]: tgz }) });
		const pkg = await resolveExtension(
			{ kind: 'archive', url, sha256: sha },
			{ host: h, meter: meter(), major: 6 }
		);
		expect(pkg.manifest.name).toBe('com_bsprobe');
		expect(pkg.files.map((f) => f.path).sort()).toEqual(Object.keys(PROBE_FILES).sort());
	});

	it('refuses an archive that does not match its pinned digest', async () => {
		const zip = zipOf(PROBE_FILES);
		const url = 'https://example.test/com_bsprobe.zip';
		const h = createMemoryHost({ fetch: fetchOf({ [url]: zip }) });
		await expect(
			resolveExtension(
				{ kind: 'archive', url, sha256: 'a'.repeat(64) },
				{ host: h, meter: meter(), major: 6 }
			)
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});

	it('reports a missing download as a network failure', async () => {
		const h = createMemoryHost({ fetch: fetchOf({}) });
		await expect(
			resolveExtension(
				{ kind: 'archive', url: 'https://example.test/missing.zip' },
				{ host: h, meter: meter(), major: 6 }
			)
		).rejects.toMatchObject({ code: 'NetworkFailure' });
	});

	describe('download guard', () => {
		const zip = zipOf(PROBE_FILES);

		it('refuses a plain http URL', async () => {
			const h = createMemoryHost({ fetch: fetchOf({ 'http://example.test/p.zip': zip }) });
			await expect(
				resolveExtension(
					{ kind: 'archive', url: 'http://example.test/p.zip' },
					{ host: h, meter: meter(), major: 6 }
				)
			).rejects.toMatchObject({ code: 'PolicyDenied' });
		});

		it('refuses a URL on a private address', async () => {
			const h = createMemoryHost({ fetch: fetchOf({ 'https://10.0.0.5/p.zip': zip }) });
			await expect(
				resolveExtension(
					{ kind: 'archive', url: 'https://10.0.0.5/p.zip' },
					{ host: h, meter: meter(), major: 6 }
				)
			).rejects.toMatchObject({ code: 'PolicyDenied' });
		});

		it('refuses a redirect that lands on a private address', async () => {
			const h = createMemoryHost({
				fetch: fetchOf({
					'https://example.test/p.zip': { redirect: 'https://10.0.0.5/p.zip' },
					'https://10.0.0.5/p.zip': zip
				})
			});
			await expect(
				resolveExtension(
					{ kind: 'archive', url: 'https://example.test/p.zip' },
					{ host: h, meter: meter(), major: 6 }
				)
			).rejects.toMatchObject({ code: 'PolicyDenied' });
		});

		it('refuses an update feed whose release points at a private address', async () => {
			const feed = `<updates><update><name>x</name><version>1.0.0</version><downloads><downloadurl type="full" format="zip">https://localhost/p.zip</downloadurl></downloads><targetplatform name="joomla" version="6.*"/></update></updates>`;
			const h = createMemoryHost({
				fetch: fetchOf({
					'https://example.test/feed.xml': feed,
					'https://localhost/p.zip': zip
				})
			});
			await expect(
				resolveExtension(
					{ kind: 'update', url: 'https://example.test/feed.xml' },
					{ host: h, meter: meter(), major: 6 }
				)
			).rejects.toMatchObject({ code: 'PolicyDenied' });
		});
	});

	it('downloads the newest update for the major and notes the unpinned download', async () => {
		const zip = zipOf(PROBE_FILES);
		const feed = `<updates><update><name>x</name><version>1.0.0</version><downloads><downloadurl type="full" format="zip">https://example.test/p.zip</downloadurl></downloads><targetplatform name="joomla" version="6.*"/></update></updates>`;
		const h = createMemoryHost({
			fetch: fetchOf({
				'https://example.test/feed.xml': feed,
				'https://example.test/p.zip': zip
			})
		});
		const pkg = await resolveExtension(
			{ kind: 'update', url: 'https://example.test/feed.xml' } as ExtensionSource,
			{ host: h, meter: meter(), major: 6 }
		);
		expect(pkg.source).toBe('update');
		expect(pkg.notes).toEqual(['the update feed pins no digest for 1.0.0']);
	});

	it('refuses an update feed with no release for the major', async () => {
		const h = createMemoryHost({
			fetch: fetchOf({ 'https://example.test/feed.xml': '<updates></updates>' })
		});
		await expect(
			resolveExtension(
				{ kind: 'update', url: 'https://example.test/feed.xml' },
				{ host: h, meter: meter(), major: 6 }
			)
		).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});
});
