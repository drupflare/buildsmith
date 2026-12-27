import { describe, expect, it } from 'vitest';
import { prepareWordPress, wordpressMetadataUrl } from '../../../src/cms/wordpress';
import { isBuildsmithError } from '../../../src/core/errors';
import { digestOf } from '../../../src/core/hash';
import {
	ALPHA,
	ALPHA_URL,
	BETA,
	BETA_URL,
	bytesOf,
	CORE_PIN,
	CORE_TARBALL,
	CORE_VERSION,
	CORE_ZIP,
	CORE_ZIP_URL,
	coreTarball,
	dec,
	DRIVER,
	enc,
	header,
	hostOver,
	NEW,
	NEW_URL,
	ORIGIN
} from './fixtures';

describe('wordpress core from a zip', () => {
	it('prepares core from the wordpress.org zip, checked by its sha1', async () => {
		const { host } = hostOver({ [CORE_ZIP_URL]: CORE_ZIP });
		const prepared = await prepareWordPress({
			origin: ORIGIN,
			core: {
				version: CORE_VERSION,
				tarball: CORE_ZIP_URL,
				digest: digestOf('sha1', CORE_ZIP)
			},
			driver: DRIVER,
			php: '8.5',
			host
		});
		const paths = prepared.entries.map((e) => e.path);
		expect(paths).toContain('wp-includes/version.php');
		expect(paths.some((p) => p.startsWith('wordpress/'))).toBe(false);
		expect(prepared.core).toBe(CORE_VERSION);
	});

	it('refuses a zip whose sha1 does not match the pinned digest', async () => {
		const { host } = hostOver({ [CORE_ZIP_URL]: CORE_ZIP });
		const error = await prepareWordPress({
			origin: ORIGIN,
			core: {
				version: CORE_VERSION,
				tarball: CORE_ZIP_URL,
				digest: digestOf('sha1', enc('x'))
			},
			driver: DRIVER,
			php: '8.5',
			host
		}).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'IntegrityMismatch')).toBe(true);
	});
});

describe('prepareWordPress', () => {
	it('lays out core, packages and the driver, and writes a salted config', async () => {
		const { host, blobs } = hostOver({
			[wordpressMetadataUrl('plugin', 'alpha')]: JSON.stringify({ version: '1.0.0' }),
			[ALPHA_URL]: ALPHA,
			[BETA_URL]: BETA
		});
		const prepared = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			driver: DRIVER,
			packages: [{ from: 'wporg', type: 'plugin', slug: 'alpha' }],
			catalog: { beta: { from: 'url', type: 'plugin', slug: 'beta', url: BETA_URL } },
			php: '8.5',
			host
		});
		const paths = prepared.entries.map((e) => e.path);
		expect(paths).toContain('wp-load.php');
		expect(paths).toContain('wp-content/themes/twentytwentyfive/style.css');
		expect(paths).toContain('wp-content/plugins/alpha/alpha.php');
		expect(paths).toContain('wp-content/plugins/alpha/includes/run.php');
		expect(paths).toContain('wp-content/plugins/beta/beta.php');
		expect(paths).toContain('wp-content/db.php');
		expect(paths).toContain('wp-content/Bridge.php');
		expect(paths).toContain('wp-content/mu-plugins/drupflare.php');
		expect(paths).toContain('wp-config.php');
		expect(prepared.activate).toEqual(['beta/beta.php', 'alpha/alpha.php']);
		expect(prepared.warnings).toEqual([]);
	});

	it('writes the driver files unchanged and fetches no SQLite drop-in', async () => {
		const { host, blobs, hits } = hostOver({});
		const prepared = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			driver: DRIVER,
			php: '8.5',
			host
		});
		expect(dec(await bytesOf(prepared, blobs, 'wp-content/db.php'))).toBe(
			DRIVER['wp-content/db.php']
		);
		expect(prepared.entries.some((e) => e.path.includes('sqlite'))).toBe(false);
		expect(hits.some((url) => url.includes('sqlite'))).toBe(false);
		expect(prepared.activate).toEqual([]);
	});

	it('refuses a driver map that has no wp-content/db.php', async () => {
		const { host } = hostOver({});
		const error = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			driver: { 'wp-content/Bridge.php': '<?php // bridge' },
			php: '8.5',
			host
		}).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'Unsatisfiable')).toBe(true);
		expect((error as Error).message).toContain('wp-content/db.php');
	});

	it('writes eight distinct 64-character salts and draws them fresh each time', async () => {
		const salts = async () => {
			const { host, blobs } = hostOver({});
			const prepared = await prepareWordPress({
				origin: ORIGIN,
				core: CORE_PIN,
				driver: DRIVER,
				php: '8.5',
				host
			});
			const config = dec(await bytesOf(prepared, blobs, 'wp-config.php'));
			expect(config).toContain(`define( 'WP_HOME', '${ORIGIN}' );`);
			expect(config).toContain("$table_prefix = 'wp_';");
			return [...config.matchAll(/define\( '[A-Z_]+', '([^']*)' \);/g)]
				.map((m) => m[1]!)
				.filter((v) => v.length === 64);
		};
		const first = await salts();
		const second = await salts();
		expect(first).toHaveLength(8);
		expect(new Set(first).size).toBe(8);
		expect(first.some((v, i) => v === second[i])).toBe(false);
	});

	it('refuses a dependency that no source supplies', async () => {
		const { host } = hostOver({ [ALPHA_URL]: ALPHA });
		const error = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			driver: DRIVER,
			packages: [{ from: 'url', type: 'plugin', slug: 'alpha', url: ALPHA_URL }],
			php: '8.5',
			host
		}).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'Unsatisfiable')).toBe(true);
		expect((error as Error).message).toContain('beta');
	});

	it('records a PHP or core requirement the target misses as a warning', async () => {
		const { host } = hostOver({ [NEW_URL]: NEW });
		const prepared = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			driver: DRIVER,
			packages: [{ from: 'url', type: 'plugin', slug: 'newer', url: NEW_URL }],
			php: '8.5',
			host
		});
		expect(prepared.activate).toEqual(['newer/newer.php']);
		expect(prepared.warnings.map((w) => w.package)).toEqual(['newer', 'newer']);
		expect(prepared.warnings[0]!.reason).toContain('PHP 8.9');
		expect(prepared.warnings[1]!.reason).toContain('7.0');
	});

	it('refuses a core tarball that does not match its pinned digest', async () => {
		const { host } = hostOver({});
		const error = await prepareWordPress({
			origin: ORIGIN,
			core: { ...CORE_PIN, digest: digestOf('sha256', enc('other')) },
			driver: DRIVER,
			php: '8.5',
			host
		}).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'IntegrityMismatch')).toBe(true);
	});

	it('refuses a core tarball that holds another version than the pin names', async () => {
		const other = await coreTarball('6.8');
		const { host } = hostOver({ [CORE_TARBALL]: other });
		const error = await prepareWordPress({
			origin: ORIGIN,
			core: { ...CORE_PIN, digest: digestOf('sha256', other) },
			driver: DRIVER,
			php: '8.5',
			host
		}).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'IntegrityMismatch')).toBe(true);
		expect((error as Error).message).toContain('6.8');
	});

	it('refuses a pinned archive whose digest does not match', async () => {
		const { host } = hostOver({ [ALPHA_URL]: ALPHA });
		const error = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			driver: DRIVER,
			packages: [
				{
					from: 'url',
					type: 'plugin',
					slug: 'alpha',
					url: ALPHA_URL,
					digest: digestOf('sha256', enc('not the archive'))
				}
			],
			catalog: { beta: { from: 'url', type: 'plugin', slug: 'beta', url: BETA_URL } },
			php: '8.5',
			host
		}).catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'IntegrityMismatch')).toBe(true);
	});

	it('takes a local directory as a package without a fetch', async () => {
		const { host, hits } = hostOver({});
		const before = hits.length;
		const prepared = await prepareWordPress({
			origin: ORIGIN,
			core: CORE_PIN,
			driver: DRIVER,
			packages: [
				{
					from: 'local',
					type: 'plugin',
					slug: 'gamma',
					files: [{ path: 'gamma.php', bytes: enc(header('Gamma')), mode: '100644' }]
				}
			],
			php: '8.5',
			host
		});
		expect(prepared.entries.map((e) => e.path)).toContain('wp-content/plugins/gamma/gamma.php');
		expect(prepared.activate).toEqual(['gamma/gamma.php']);
		expect(hits.slice(before).some((url) => url.includes('gamma'))).toBe(false);
	});
});
