import { tarStream } from '@drupflare/untarl';
import { deflateSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { gzip } from '../../src/archive/gzip';
import {
	buildPayload,
	checkPackPin,
	devLabel,
	fetchPayload,
	findSeededCredentials,
	formatSums,
	isSafePayloadPath,
	openPayload,
	parseSums,
	PAYLOAD_PLAN,
	payloadBases,
	payloadName,
	payloadPlanFor,
	releaseKeyBase,
	resolvePayloadSource,
	selectPayloadFiles,
	type FetchLike,
	type PayloadCms,
	type PayloadTarget
} from '../../src/bake/payload';
import type { BakedFile } from '../../src/bake/types';
import { BuildsmithError } from '../../src/core/errors';
import { sha256Hex } from '../../src/core/hash';

const enc = new TextEncoder();
const CDN = 'https://cdn.test';
const BASE = `${CDN}/payloads/v1.2.3`;
const NAME = 'drupflare-worker-1.2.3.tar.gz';

function tree(): BakedFile[] {
	return [
		{ path: 'assets/robots.txt', bytes: enc.encode('User-agent: *\n') },
		{ path: 'assets/driver.json', bytes: enc.encode('{"a":1}') },
		{ path: 'assets/prefill.json', bytes: enc.encode('{}') },
		{ path: 'assets/core/a.js', bytes: enc.encode('a') },
		{ path: 'assets/core/b/c.js', bytes: enc.encode('bc') },
		{ path: 'assets/modules/m.js', bytes: enc.encode('m') },
		{ path: 'assets/drupal-pf/core.pf.json', bytes: enc.encode('{}') },
		{ path: 'assets/drupal-pf/core.pf.bin', bytes: new Uint8Array([1, 2, 3]) },
		{ path: 'assets/drupal-sql/0000.json', bytes: enc.encode('[]') },
		{ path: 'assets/spool-sw.js', bytes: enc.encode('//') },
		{ path: 'assets/.spool/x.js', bytes: enc.encode('x') },
		{ path: 'assets/drupal/twig-bake.json', bytes: enc.encode('{}') },
		{ path: '.interp/php.wasm', bytes: new Uint8Array([0, 97, 115, 109]) },
		{ path: 'assets/not-in-plan.txt', bytes: enc.encode('x') }
	];
}

/** serves each URL path from a queue; the last item repeats. A number is a status to answer with. */
function host(routes: Record<string, (Uint8Array | string | number)[]>) {
	const calls: { method: string; url: string; cache?: string }[] = [];
	const fetch: FetchLike = async (url, init) => {
		const u = new URL(url);
		calls.push({
			method: init?.method ?? 'GET',
			url,
			cache: init?.cache as string | undefined
		});
		const queue = routes[`${u.origin}${u.pathname}`];
		if (queue === undefined)
			return new Response('no', { status: 404, statusText: 'Not Found' });
		const next = queue.length > 1 ? queue.shift()! : queue[0]!;
		if (typeof next === 'number') return new Response('no', { status: next });
		if (init?.method === 'HEAD') return new Response(null, { status: 200 });
		return new Response(typeof next === 'string' ? enc.encode(next) : next);
	};
	return { fetch, calls };
}

async function publish(files = tree()) {
	return buildPayload({
		release: '1.2.3',
		cms: 'drupal',
		commit: 'abc123',
		interpreter: ['.interp/php.wasm'],
		files
	});
}

describe('payload paths and sums', () => {
	it('accepts paths under the payload roots and refuses everything else', () => {
		expect(isSafePayloadPath('assets/core/a.js')).toBe(true);
		expect(isSafePayloadPath('.interp/x.wasm')).toBe(true);
		for (const bad of [
			'/assets/x',
			'assets/../x',
			'assets/./x',
			'other/x',
			'assets\\x',
			'',
			'assets/'
		]) {
			expect(isSafePayloadPath(bad), bad).toBe(false);
		}
	});

	it('reads the tarball name out of SHA256SUMS and refuses a malformed line', () => {
		const digest = 'a'.repeat(64);
		expect(parseSums(formatSums(NAME, digest))).toEqual({ sha256: digest, name: NAME });
		expect(() => parseSums('')).toThrow('empty');
		expect(() => parseSums(`zz  ${NAME}\n`)).toThrow('does not open with a sha256');
		expect(() => parseSums(`${digest}  payload.zip\n`)).toThrow('names no tarball');
	});

	it('turns a branch name into one key segment and a tag into one prefix', () => {
		expect(devLabel('feat/x')).not.toContain('/');
		expect(devLabel('refs/heads/master')).toBe(devLabel('master'));
		expect(devLabel('  ')).toBe(devLabel('unknown'));
		expect(releaseKeyBase('v1.2.3')).toBe(releaseKeyBase('1.2.3'));
		expect(payloadName('1.2.3')).toBe(NAME);
	});

	it('tries the release first, then the GitHub release, then branch tips, once each', () => {
		const target: PayloadTarget = {
			tag: '1.2.3',
			origins: [CDN, 'https://b.test'],
			branches: ['feat/x', 'master', 'master'],
			repo: 'drupflare/worker'
		};
		const bases = payloadBases(target);
		const vias = bases.map((s) => s.via);
		expect(bases[0]!.base.startsWith(CDN)).toBe(true);
		expect(vias.indexOf('github')).toBeGreaterThan(vias.lastIndexOf('cdn'));
		expect(vias.indexOf('cdn-dev')).toBeGreaterThan(vias.indexOf('github'));
		expect(new Set(bases.map((s) => s.base)).size).toBe(bases.length);
	});

	it('asks only the branch line for a dev target', async () => {
		const answering = new Set(['https://b.test/payloads/dev-feat-x/SHA256SUMS']);
		const found = await resolvePayloadSource(
			{ dev: 'feat/x', origins: [CDN, 'https://b.test'] },
			async (url) => answering.has(url)
		);
		expect(found).toEqual({ via: 'cdn-dev', base: 'https://b.test/payloads/dev-feat-x' });
	});
});

describe('buildPayload', () => {
	it('ships the plan and the named interpreter, and nothing outside it', async () => {
		const built = await publish();
		const paths = built.manifest.files.map((f) => f.path);
		expect(paths).toEqual(expect.arrayContaining(['assets/driver.json', 'assets/core/b/c.js']));
		expect(paths).toContain('.interp/php.wasm');
		expect(paths).not.toContain('assets/not-in-plan.txt');
		expect(built.manifest.interpreter).toEqual(['.interp/php.wasm']);
		expect(built.name).toBe(NAME);
	});

	it('is deterministic for the same input', async () => {
		const a = await publish();
		const b = await publish();
		expect(sha256Hex(a.tarball)).toBe(sha256Hex(b.tarball));
		expect(a.sums).toBe(formatSums(NAME, sha256Hex(a.tarball)));
	});

	it('refuses a build missing a required path and names it', async () => {
		const files = tree().filter((f) => f.path !== 'assets/driver.json');
		await expect(publish(files)).rejects.toMatchObject({ code: 'Unsatisfiable' });
		await expect(publish(files)).rejects.toThrow('assets/driver.json');
	});

	it('refuses an empty required directory and an interpreter file the build lacks', async () => {
		const noCore = tree().filter((f) => !f.path.startsWith('assets/core/'));
		await expect(publish(noCore)).rejects.toThrow('assets/core');
		const noInterp = tree().filter((f) => f.path !== '.interp/php.wasm');
		await expect(publish(noInterp)).rejects.toMatchObject({ code: 'Conflict' });
	});

	it('refuses a release that is not a version', async () => {
		await expect(
			buildPayload({
				release: '../x',
				cms: 'drupal',
				commit: 'c',
				interpreter: [],
				files: tree()
			})
		).rejects.toMatchObject({ code: 'Conflict' });
	});

	it('selects an optional directory that is absent without complaint', () => {
		const picked = selectPayloadFiles(tree(), payloadPlanFor('drupal'));
		expect(picked.has('assets/themes/x.css')).toBe(false);
		expect(picked.has('assets/not-in-plan.txt')).toBe(false);
		expect(picked.has('assets/driver.json')).toBe(true);
	});
});

describe('per-CMS plans', () => {
	const at = (paths: string[]) =>
		paths.map((path) => ({
			path,
			bytes: new TextEncoder().encode(path.endsWith('.json') ? '{}' : path)
		}));
	const wordpress = () =>
		at([
			'assets/robots.txt',
			'assets/spool-sw.js',
			'assets/.spool/x.js',
			'assets/wordpress/driver.json',
			'assets/wordpress/pf/core.pf.json',
			'assets/wordpress/pf/core.pf.bin',
			'assets/wordpress/sql/0000.json',
			'assets/wordpress-site/index.php',
			'.interp/php.wasm'
		]);
	const wordpressPublish = (files = wordpress()) =>
		buildPayload({
			release: '1.2.3',
			cms: 'wordpress',
			commit: 'abc123',
			interpreter: ['.interp/php.wasm'],
			files
		});

	it('ships a WordPress build under the WordPress paths', async () => {
		const built = await wordpressPublish();
		const paths = built.manifest.files.map((f) => f.path);
		expect(paths).toEqual(
			expect.arrayContaining([
				'assets/wordpress/driver.json',
				'assets/wordpress-site/index.php'
			])
		);
		expect(paths.some((p) => p.startsWith('assets/drupal'))).toBe(false);
	});

	it('refuses a WordPress build that lacks its driver and names the path', async () => {
		const files = wordpress().filter((f) => f.path !== 'assets/wordpress/driver.json');
		await expect(wordpressPublish(files)).rejects.toThrow('assets/wordpress/driver.json');
	});

	it('carries several CMSes in one tarball and names the driver a CMS lacks', async () => {
		const drupal = tree();
		const seen = new Set(drupal.map((f) => f.path));
		const both = [...drupal, ...wordpress().filter((f) => !seen.has(f.path))];
		const built = await buildPayload({
			release: '1.2.3',
			cms: ['drupal', 'wordpress'],
			commit: 'abc123',
			interpreter: ['.interp/php.wasm'],
			files: both
		});
		const paths = built.manifest.files.map((f) => f.path);
		expect(paths).toEqual(
			expect.arrayContaining([
				'assets/driver.json',
				'assets/drupal-sql/0000.json',
				'assets/wordpress/driver.json',
				'assets/wordpress-site/index.php'
			])
		);
		const opened = await openPayload(built.tarball);
		expect(opened.files.map((f) => f.path)).toEqual(paths);

		const noWordpress = both.filter((f) => f.path !== 'assets/wordpress/driver.json');
		await expect(
			buildPayload({
				release: '1.2.3',
				cms: ['drupal', 'wordpress'],
				commit: 'abc123',
				interpreter: ['.interp/php.wasm'],
				files: noWordpress
			})
		).rejects.toThrow('assets/wordpress/driver.json');
	});

	it('plans the union of the named CMSes once per path, and refuses an empty list', () => {
		const paths = payloadPlanFor(['drupal', 'wordpress']).map((e) => e.path);
		expect(new Set(paths).size).toBe(paths.length);
		expect(paths).toEqual(
			expect.arrayContaining(['assets/drupal-sql', 'assets/wordpress/sql'])
		);
		expect(() => payloadPlanFor([])).toThrow();
		expect(() => payloadPlanFor(['nope' as PayloadCms])).toThrow('no payload plan for nope');
	});

	it('owns the paths of every CMS when a load writes a payload', () => {
		const owned = PAYLOAD_PLAN.map((entry) => entry.path);
		expect(owned).toEqual(
			expect.arrayContaining(['assets/driver.json', 'assets/wordpress/pf/core.pf.bin'])
		);
	});
});

describe('the seeded-credential gate', () => {
	it('refuses a planted hash salt and names the file, never the value', async () => {
		const files = tree().map((f) =>
			f.path === 'assets/drupal/twig-bake.json'
				? {
						path: f.path,
						bytes: enc.encode(`{"s":"$settings['hash_salt'] = 'PLANTED-SALT-9'"}`)
					}
				: f
		);
		const failure = (await publish(files).catch((e: unknown) => e)) as BuildsmithError;
		expect(failure).toBeInstanceOf(BuildsmithError);
		expect(failure.code).toBe('PolicyDenied');
		expect(failure.message).toContain('assets/drupal/twig-bake.json  hash salt');
		expect(failure.message).not.toContain('PLANTED-SALT');
	});

	it('refuses a planted bcrypt hash and a serialized private key row', () => {
		const bcrypt = `{"h":"$2y$12$${'a'.repeat(53)}"}`;
		const key = `{"k":"system.private_key","v":"s:64:"}`;
		const kinds = findSeededCredentials([
			{ path: 'assets/drupal/twig-bake.json', bytes: enc.encode(bcrypt) },
			{ path: 'assets/drupal-sql/0000.json', bytes: enc.encode(key) }
		]).map((s) => s.kind);
		expect(kinds).toEqual(
			expect.arrayContaining(['bcrypt password hash', 'system.private_key'])
		);
	});

	it('scans inside a stored and a deflated per-file pack member', () => {
		const text = enc.encode(`<?php $settings['hash_salt'] = 'PACKED-SALT';`);
		const deflated = deflateSync(text);
		const index = (entry: object) =>
			enc.encode(JSON.stringify({ e: { p: 'settings.php', ...entry } }));
		const stored = findSeededCredentials([
			{ path: 'assets/drupal-pf/core.pf.bin', bytes: text },
			{
				path: 'assets/drupal-pf/core.pf.json',
				bytes: index({ o: 0, c: text.length, s: 1 })
			}
		]);
		expect(stored.map((s) => s.path)).toEqual(['assets/drupal-pf/core.pf.bin:settings.php']);
		const packed = findSeededCredentials([
			{ path: 'assets/drupal-pf/core.pf.bin', bytes: deflated },
			{
				path: 'assets/drupal-pf/core.pf.json',
				bytes: index({ o: 0, c: deflated.length, s: 0 })
			}
		]);
		expect(packed.map((s) => s.path)).toEqual(['assets/drupal-pf/core.pf.bin:settings.php']);
	});

	it('publishes anyway when the caller allows it', async () => {
		const files = tree().map((f) =>
			f.path === 'assets/drupal/twig-bake.json'
				? { path: f.path, bytes: enc.encode(`$settings['hash_salt'] = 'X-SALT'`) }
				: f
		);
		const built = await buildPayload({
			release: '1.2.3',
			cms: 'drupal',
			commit: 'c',
			interpreter: ['.interp/php.wasm'],
			files,
			allowSeededCredentials: true
		});
		expect(built.manifest.files.map((f) => f.path)).toContain('assets/drupal/twig-bake.json');
	});

	it('finds nothing in a clean tree and nothing in a pack with no index beside it', () => {
		expect(findSeededCredentials(tree())).toEqual([]);
		expect(
			findSeededCredentials([
				{ path: 'assets/drupal-pf/core.pf.bin', bytes: enc.encode('hash_salt') }
			])
		).toEqual([]);
	});
});

describe('the pack pin', () => {
	it('matches a pin of the same bytes and names the difference otherwise', () => {
		const files = tree();
		const bin = files.find((f) => f.path === 'assets/drupal-pf/core.pf.bin')!;
		const digest = sha256Hex(bin.bytes);
		expect(checkPackPin(files, { digest, length: bin.bytes.byteLength })).toBeUndefined();
		expect(checkPackPin(files, { digest: 'b'.repeat(64), length: 3 })).toContain('pins');
		expect(checkPackPin(files, undefined)).toBeUndefined();
	});
});

describe('fetchPayload and openPayload', () => {
	it('round trips a built payload through a fake CDN and returns its files', async () => {
		const built = await publish();
		const { fetch, calls } = host({
			[`${BASE}/SHA256SUMS`]: [built.sums],
			[`${BASE}/${NAME}`]: [built.tarball]
		});
		const fetched = await fetchPayload({ tag: '1.2.3', origins: [CDN] }, { fetch });
		expect(fetched.source).toEqual({ via: 'cdn', base: BASE });
		expect(fetched.manifest.release).toBe('1.2.3');
		expect(fetched.files.map((f) => f.path)).toEqual(built.manifest.files.map((f) => f.path));
		const original = new Map(tree().map((f) => [f.path, f.bytes]));
		for (const f of fetched.files) expect(f.bytes).toEqual(original.get(f.path));
		const tarballCall = calls.find((c) => c.url.includes(NAME));
		expect(tarballCall?.url).toBe(`${BASE}/${NAME}?sha256=${sha256Hex(built.tarball)}`);
	});

	it('retries a failed download up to three attempts and reports each one', async () => {
		const built = await publish();
		const lines: string[] = [];
		const { fetch, calls } = host({
			[`${BASE}/SHA256SUMS`]: [built.sums],
			[`${BASE}/${NAME}`]: [503, 503, built.tarball]
		});
		await fetchPayload({ tag: '1.2.3', origins: [CDN] }, { fetch, log: (l) => lines.push(l) });
		expect(calls.filter((c) => c.url.includes(NAME))).toHaveLength(3);
		expect(lines.filter((l) => l.includes('failed'))).toHaveLength(2);
	});

	it('gives up after three failed attempts with a network failure', async () => {
		const built = await publish();
		const { fetch } = host({
			[`${BASE}/SHA256SUMS`]: [built.sums],
			[`${BASE}/${NAME}`]: [500]
		});
		await expect(
			fetchPayload({ tag: '1.2.3', origins: [CDN] }, { fetch })
		).rejects.toMatchObject({ code: 'NetworkFailure' });
	});

	it('refetches once without the cache when the first bytes do not match', async () => {
		const built = await publish();
		const { fetch, calls } = host({
			[`${BASE}/SHA256SUMS`]: [built.sums],
			[`${BASE}/${NAME}`]: [new Uint8Array(built.tarball.byteLength), built.tarball]
		});
		await fetchPayload({ tag: '1.2.3', origins: [CDN] }, { fetch });
		const retry = calls.filter((c) => c.url.includes(NAME)).at(-1)!;
		expect(retry.url).toContain('&fresh=');
		expect(retry.cache).toBe('no-store');
	});

	it('refuses bytes that stay different from SHA256SUMS', async () => {
		const built = await publish();
		const { fetch } = host({
			[`${BASE}/SHA256SUMS`]: [built.sums],
			[`${BASE}/${NAME}`]: [new Uint8Array(10)]
		});
		await expect(
			fetchPayload({ tag: '1.2.3', origins: [CDN] }, { fetch })
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});

	it('refuses when no host answers, with the Unsatisfiable code', async () => {
		const { fetch } = host({});
		await expect(
			fetchPayload({ tag: '9.9.9', origins: [CDN], branches: [] }, { fetch })
		).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});
});

describe('openPayload refusals', () => {
	async function tarOf(manifest: unknown, extra: Record<string, Uint8Array> = {}) {
		const body = enc.encode(JSON.stringify(manifest));
		const entries = [
			{ path: 'manifest.json', size: body.byteLength, body },
			...Object.entries(extra).map(([path, bytes]) => ({
				path,
				size: bytes.byteLength,
				body: bytes
			}))
		];
		return new Uint8Array(await new Response(gzip(tarStream(entries))).arrayBuffer());
	}
	const one = (path: string, bytes: Uint8Array) => ({
		name: 'drupflare-worker-payload',
		version: 1,
		release: '1.2.3',
		commit: 'c',
		interpreter: [],
		files: [{ path, bytes: bytes.byteLength, sha256: sha256Hex(bytes) }],
		totals: { files: 1, bytes: bytes.byteLength }
	});

	it('opens a well-formed tarball', async () => {
		const bytes = enc.encode('a');
		const opened = await openPayload(
			await tarOf(one('assets/core/a.js', bytes), { 'assets/core/a.js': bytes })
		);
		expect(opened.files).toEqual([{ path: 'assets/core/a.js', bytes }]);
	});

	it('refuses a manifest version it does not know', async () => {
		await expect(
			openPayload(await tarOf({ ...one('assets/x', enc.encode('')), version: 2 }))
		).rejects.toThrow('version 2');
	});

	it('refuses a manifest that names a path outside the roots', async () => {
		await expect(
			openPayload(
				await tarOf(one('other/evil.js', enc.encode('x')), {
					'other/evil.js': enc.encode('x')
				})
			)
		).rejects.toThrow('outside assets/ and .interp/');
	});

	it('refuses a tarball member that climbs out of the tree', async () => {
		await expect(
			openPayload(
				await tarOf(one('../evil', enc.encode('x')), { '../evil': enc.encode('x') })
			)
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});

	it('refuses a file the manifest names and the tarball lacks, and one it does not name', async () => {
		const bytes = enc.encode('a');
		await expect(openPayload(await tarOf(one('assets/core/a.js', bytes)))).rejects.toThrow(
			'missing'
		);
		await expect(
			openPayload(
				await tarOf(one('assets/core/a.js', bytes), {
					'assets/core/a.js': bytes,
					'assets/x': bytes
				})
			)
		).rejects.toThrow('not in its manifest');
	});

	it('refuses a file whose bytes disagree with its manifest digest', async () => {
		const bytes = enc.encode('a');
		const wrong = enc.encode('b');
		await expect(
			openPayload(await tarOf(one('assets/core/a.js', bytes), { 'assets/core/a.js': wrong }))
		).rejects.toThrow('sha256');
	});
});
