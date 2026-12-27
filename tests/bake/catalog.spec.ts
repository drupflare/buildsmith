import { describe, expect, it } from 'vitest';
import {
	CATALOG_FILE,
	CATALOG_NAME,
	CATALOG_PREFIX,
	CATALOG_VERSION,
	fetchBuild,
	fetchCatalog,
	formatCatalog,
	installRowsOf,
	parseCatalog,
	type CertifiedBuild
} from '../../src/bake/catalog';
import {
	buildPayload,
	WORKER_CDN_ORIGINS,
	type FetchLike,
	type PayloadBuildInput
} from '../../src/bake/payload';
import type { BakedFile } from '../../src/bake/types';
import { BuildsmithError } from '../../src/core/errors';
import { sha256Hex } from '../../src/core/hash';

const enc = new TextEncoder();
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const ORIGIN = WORKER_CDN_ORIGINS[0]!;

/** the smallest tree a payload accepts: every required plan entry, plus one interpreter file */
function tree(): BakedFile[] {
	return [
		{ path: 'assets/robots.txt', bytes: enc.encode('User-agent: *\n') },
		{ path: 'assets/driver.json', bytes: enc.encode('{}') },
		{ path: 'assets/prefill.json', bytes: enc.encode('{}') },
		{ path: 'assets/core/a.js', bytes: enc.encode('a') },
		{ path: 'assets/modules/m.js', bytes: enc.encode('m') },
		{ path: 'assets/drupal-pf/core.pf.json', bytes: enc.encode('{}') },
		{ path: 'assets/drupal-pf/core.pf.bin', bytes: new Uint8Array([1, 2, 3]) },
		{ path: 'assets/drupal-sql/0000.json', bytes: enc.encode('[]') },
		{ path: 'assets/spool-sw.js', bytes: enc.encode('//') },
		{ path: 'assets/.spool/x.js', bytes: enc.encode('x') },
		{ path: 'assets/drupal/twig-bake.json', bytes: enc.encode('{}') },
		{ path: '.interp/php.wasm', bytes: new Uint8Array([0, 97, 115, 109]) }
	];
}

function build(
	id: string,
	tarball: Uint8Array,
	overrides: Partial<CertifiedBuild> = {}
): CertifiedBuild {
	return {
		id,
		cms: 'drupal',
		title: 'Drupal standard',
		description: 'Drupal on the standard profile',
		cmsVersion: '11.4.0',
		profile: 'standard',
		workerCommit: COMMIT,
		driverDigest: 'abcd',
		path: `${id}.tar.gz`,
		sha256: sha256Hex(tarball),
		bytes: tarball.byteLength,
		built: '2026-12-26',
		...overrides
	};
}

async function payloadFor(id: string): Promise<Uint8Array> {
	const input: PayloadBuildInput = {
		release: id,
		cms: 'drupal',
		commit: COMMIT,
		interpreter: ['.interp/php.wasm'],
		files: tree()
	};
	return (await buildPayload(input)).tarball;
}

/** a fake CDN: serves each URL from the map; a number answers with that status */
function cdn(routes: Record<string, Uint8Array | string | number>) {
	const calls: string[] = [];
	const fetch: FetchLike = async (url) => {
		calls.push(url);
		const body = routes[url];
		if (body === undefined) return new Response(null, { status: 404, statusText: 'Not Found' });
		if (typeof body === 'number') return new Response(null, { status: body });
		return new Response(body as BodyInit);
	};
	return { fetch, calls };
}

const catalogUrl = (origin: string) => `${origin}/${CATALOG_PREFIX}/${CATALOG_FILE}`;
const buildUrl = (origin: string, path: string) => `${origin}/${CATALOG_PREFIX}/${path}`;

describe('installRowsOf', () => {
	it('counts INSERT statements and leaves out CREATE and index writes', () => {
		const chunk = JSON.stringify({
			i: 0,
			statements: [
				{ s: 'CREATE TABLE "node" (id INTEGER)' },
				{ s: 'CREATE INDEX "node_id" ON "node" (id)' },
				{ s: 'INSERT INTO "node" ("id") VALUES (?)', p: [1] },
				{ s: 'INSERT INTO "node" ("id") VALUES (?)', p: [2] }
			]
		});
		expect(installRowsOf(chunk)).toBe(2);
		expect(installRowsOf('{"i":1,"statements":[]}')).toBe(0);
	});
});

describe('certified build catalog', () => {
	it('formats a catalog that parses back, sorted by id', async () => {
		const a = build('thunder', await payloadFor('thunder'));
		const b = build('drupal-standard', await payloadFor('drupal-standard'));
		const text = formatCatalog([a, b]);
		const parsed = parseCatalog(text);
		expect(parsed.name).toBe(CATALOG_NAME);
		expect(parsed.version).toBe(CATALOG_VERSION);
		expect(parsed.builds.map((x) => x.id)).toEqual(['drupal-standard', 'thunder']);
		expect(parsed.builds[1]).toEqual(a);
	});

	it('refuses catalogs that do not validate, naming the problem', () => {
		const good = JSON.parse(formatCatalog([build('x', new Uint8Array([1]))])) as {
			builds: Record<string, unknown>[];
		};
		const cases: [string, string][] = [
			['not json', 'not JSON'],
			['null', 'is not a JSON object'],
			[JSON.stringify({ name: 'other', version: 1, builds: [] }), 'not a drupflare-builds'],
			[
				JSON.stringify({ name: CATALOG_NAME, version: 2, builds: [] }),
				'not a drupflare-builds'
			],
			[JSON.stringify({ name: CATALOG_NAME, version: 1 }), 'lists no builds'],
			[JSON.stringify({ name: CATALOG_NAME, version: 1, builds: [null] }), 'not an object'],
			[withBuild(good, { path: '../evil.tar.gz' }), 'path ../evil.tar.gz'],
			[withBuild(good, { path: 'a/b.tar.gz' }), 'path a/b.tar.gz'],
			[withBuild(good, { sha256: 'xyz' }), 'sha256 is not a 64-digit'],
			[withBuild(good, { bytes: 0 }), 'bytes must be a positive integer'],
			[withBuild(good, { cms: 'ghost' }), 'cms ghost'],
			[withBuild(good, { id: 'Bad Id' }), 'lowercase letters'],
			[withBuild(good, { built: '26-12-26' }), 'built must be YYYY-MM-DD'],
			[withBuild(good, { profile: '' }), 'profile is missing'],
			[withBuild(good, { releaseId: 'a/b' }), 'releaseId a/b is not a release name'],
			[withBuild(good, { installRows: 1.5 }), 'installRows must be a whole count'],
			[withBuild(good, { databaseBytes: 2.5 }), 'databaseBytes must be a whole count'],
			[
				withBuild(good, { patchesFailed: [{ package: 'drupal/gin' }] }),
				'patchesFailed must list a package and a patch'
			],
			[
				withBuild(good, { certified: { passed: 5, rows: 4, date: '2026-12-26' } }),
				'passed <= rows'
			],
			[
				JSON.stringify({
					name: CATALOG_NAME,
					version: 1,
					builds: [good.builds[0], good.builds[0]]
				}),
				'is listed twice'
			]
		];
		for (const [text, reason] of cases) {
			expect(() => parseCatalog(text), text).toThrow(reason);
		}
	});

	it('fetches a build, checks its bytes and opens it', async () => {
		const tarball = await payloadFor('drupal-standard');
		const catalog = formatCatalog([build('drupal-standard', tarball)]);
		const { fetch, calls } = cdn({
			[catalogUrl(ORIGIN)]: catalog,
			[buildUrl(ORIGIN, 'drupal-standard.tar.gz')]: tarball
		});
		const opened = await fetchBuild('drupal-standard', { fetch });
		expect(opened.build.id).toBe('drupal-standard');
		expect(opened.manifest.commit).toBe(COMMIT);
		expect(opened.files.map((f) => f.path).sort()).toContain('assets/core/a.js');
		expect(calls.every((url) => WORKER_CDN_ORIGINS.some((o) => url.startsWith(o)))).toBe(true);
	});

	it('keeps one build per id and commit, and takes the newest unless a commit is named', async () => {
		const old = 'a'.repeat(40);
		const oldTar = (
			await buildPayload({
				release: 'drupal-standard',
				cms: 'drupal',
				commit: old,
				interpreter: ['.interp/php.wasm'],
				files: tree()
			})
		).tarball;
		const newTar = await payloadFor('drupal-standard');
		const catalog = formatCatalog([
			build('drupal-standard', oldTar, {
				workerCommit: old,
				built: '2026-12-01',
				path: 'old.tar.gz'
			}),
			build('drupal-standard', newTar, { path: 'new.tar.gz' })
		]);
		const { fetch } = cdn({
			[catalogUrl(ORIGIN)]: catalog,
			[buildUrl(ORIGIN, 'old.tar.gz')]: oldTar,
			[buildUrl(ORIGIN, 'new.tar.gz')]: newTar
		});
		expect((await fetchBuild('drupal-standard', { fetch })).build.workerCommit).toBe(COMMIT);
		const named = await fetchBuild('drupal-standard', { fetch, workerCommit: old });
		expect(named.build.built).toBe('2026-12-01');
		expect(named.manifest.commit).toBe(old);
	});

	it('names the known ids when asked for an unknown one', async () => {
		const tarball = await payloadFor('drupal-standard');
		const { fetch } = cdn({
			[catalogUrl(ORIGIN)]: formatCatalog([build('drupal-standard', tarball)])
		});
		await expect(fetchBuild('thunder', { fetch })).rejects.toThrow(
			'no build thunder; the catalog lists drupal-standard'
		);
		await expect(fetchBuild('thunder', { fetch })).rejects.toBeInstanceOf(BuildsmithError);
	});

	it('moves to the next origin when the first serves other bytes', async () => {
		const tarball = await payloadFor('drupal-standard');
		const second = WORKER_CDN_ORIGINS[1]!;
		const lines: string[] = [];
		const { fetch } = cdn({
			[catalogUrl(ORIGIN)]: formatCatalog([build('drupal-standard', tarball)]),
			[buildUrl(ORIGIN, 'drupal-standard.tar.gz')]: new Uint8Array(tarball.byteLength),
			[catalogUrl(second)]: formatCatalog([build('drupal-standard', tarball)]),
			[buildUrl(second, 'drupal-standard.tar.gz')]: tarball
		});
		const opened = await fetchBuild('drupal-standard', { fetch, log: (l) => lines.push(l) });
		expect(opened.files.length).toBeGreaterThan(0);
		expect(lines.some((l) => l.includes('sha256'))).toBe(true);
	});

	it('refuses when every origin serves other bytes', async () => {
		const tarball = await payloadFor('drupal-standard');
		const wrong = await payloadFor('thunder');
		const routes: Record<string, Uint8Array | string> = {
			[catalogUrl(ORIGIN)]: formatCatalog([build('drupal-standard', tarball)])
		};
		for (const origin of WORKER_CDN_ORIGINS) {
			routes[catalogUrl(origin)] = routes[catalogUrl(ORIGIN)]!;
			routes[buildUrl(origin, 'drupal-standard.tar.gz')] = wrong;
		}
		const { fetch } = cdn(routes);
		await expect(fetchBuild('drupal-standard', { fetch })).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
	});

	it('refuses a tarball whose manifest names another build', async () => {
		const tarball = await payloadFor('thunder');
		const { fetch } = cdn({
			[catalogUrl(ORIGIN)]: formatCatalog([build('drupal-standard', tarball)]),
			[buildUrl(ORIGIN, 'drupal-standard.tar.gz')]: tarball
		});
		await expect(fetchBuild('drupal-standard', { fetch })).rejects.toThrow(
			'is release thunder'
		);
	});

	it('reports a network failure when no origin answers', async () => {
		const { fetch } = cdn({});
		await expect(fetchCatalog({ fetch })).rejects.toMatchObject({ code: 'NetworkFailure' });
	});
});

/** a copy of a catalog with one build's fields replaced */
function withBuild(
	catalog: { builds: Record<string, unknown>[] },
	fields: Record<string, unknown>
): string {
	return JSON.stringify({
		name: CATALOG_NAME,
		version: CATALOG_VERSION,
		builds: [{ ...catalog.builds[0], ...fields }]
	});
}
