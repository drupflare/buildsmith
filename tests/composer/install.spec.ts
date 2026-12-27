import { tarStream } from '@drupflare/untarl';
import { zipSync, type Zippable } from 'fflate';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gzip } from '../../src/archive/gzip';
import { applyPatch } from '../../src/archive/patch';
import {
	installLock,
	type InstallOptions,
	type InstallResult,
	type PathFile
} from '../../src/composer/install';
import { installPath } from '../../src/composer/installers';
import { lockedPackages, parseLock, type ParsedLock } from '../../src/composer/lock';
import {
	checkPatchSet,
	resolveComposerPatches,
	type PatchSet,
	type PatchSpec
} from '../../src/composer/patches';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import { hashBytes, toHex } from '../../src/core/hash';
import type { BuildEvent, Policy } from '../../src/core/types';
import { createMemoryBlobStore, readBytes } from '../../src/storage/cas';
import ginPatch from '../archive/fixtures/gin--2026-11-18--3583491--mr-785.patch?raw';
import ginOriginal from '../archive/fixtures/targets/gin-views-view-field--status.html.twig?raw';

const SITE = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site';
const ORACLE_PRESENT = existsSync(join(SITE, 'composer.lock'));
const GIN_FILE = 'templates/views/views-view-field--status.html.twig';
const GIN_INSTALLED = `themes/gin/${GIN_FILE}`;

const enc = (text: string) => new TextEncoder().encode(text);
const sha256Hex = (bytes: Uint8Array) => toHex(hashBytes('sha256', bytes));
const sha1Hex = (bytes: Uint8Array) => toHex(hashBytes('sha1', bytes));

interface FileSpec {
	text?: string;
	bytes?: Uint8Array;
	mode?: number;
}

const contentOf = ({ text = '', bytes }: FileSpec) => bytes ?? enc(text);

function zipOf(files: Record<string, FileSpec>): Uint8Array {
	const entries: Zippable = {};
	for (const [path, spec] of Object.entries(files)) {
		entries[path] = [contentOf(spec), { os: 3, attrs: ((spec.mode ?? 0o644) << 16) >>> 0 }];
	}
	return zipSync(entries);
}

async function tgzOf(files: Record<string, FileSpec>): Promise<Uint8Array> {
	const entries = Object.entries(files).map(([path, spec]) => {
		const body = contentOf(spec);
		return { path, mode: spec.mode ?? 0o644, size: body.byteLength, body };
	});
	return new Uint8Array(await new Response(gzip(tarStream(entries))).arrayBuffer());
}

interface Dist {
	type: string;
	url: string;
	reference?: string;
	shasum?: string;
}

interface PackageSpec {
	name: string;
	type?: string;
	dist?: Dist;
	bin?: string[];
	extra?: Record<string, unknown>;
}

function lockOf(packages: PackageSpec[], devPackages: PackageSpec[] = []): ParsedLock {
	const shape = (p: PackageSpec) => ({
		name: p.name,
		version: '1.0.0',
		type: p.type ?? 'library',
		...(p.dist ? { dist: p.dist } : {}),
		...(p.bin ? { bin: p.bin } : {}),
		...(p.extra ? { extra: p.extra } : {}),
		require: {},
		autoload: {}
	});
	return parseLock({
		'content-hash': 'x',
		packages: packages.map(shape),
		'packages-dev': devPackages.map(shape)
	});
}

interface Fake {
	fetch: typeof fetch;
	hits: string[];
	served: Map<string, Uint8Array | string>;
	gauge: { now: number; max: number };
}

function fakeHost(delayMs = 0): Fake {
	const served = new Map<string, Uint8Array | string>();
	const hits: string[] = [];
	const gauge = { now: 0, max: 0 };
	const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		hits.push(url);
		gauge.now++;
		gauge.max = Math.max(gauge.max, gauge.now);
		try {
			if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
			init?.signal?.throwIfAborted();
			const item = served.get(url);
			if (item === undefined) return new Response('missing', { status: 404 });
			if (typeof item === 'string') {
				return new Response(null, { status: 302, headers: { location: item } });
			}
			return new Response(item as BodyInit, { status: 200 });
		} finally {
			gauge.now--;
		}
	};
	return { fetch: fetchFn as unknown as typeof fetch, hits, served, gauge };
}

function policyFor(budget = defaultBudget('latency'), patches?: Policy['patches']): Policy {
	return {
		lock: 'prefer',
		objective: 'latency',
		compression: { mode: 'auto' },
		trustScope: 'test',
		budget,
		...(patches ? { patches } : {})
	};
}

function optionsFor(
	lock: ParsedLock,
	fake: Fake,
	overrides: Partial<InstallOptions> & { blobs?: ReturnType<typeof createMemoryBlobStore> } = {}
): InstallOptions {
	const budget = overrides.meter?.budget ?? defaultBudget('latency');
	const { blobs = createMemoryBlobStore(), ...rest } = overrides;
	return {
		lock,
		composerJson: {},
		host: { fetch: fake.fetch, blobs, credentials: { lease: async () => null } },
		meter: new BudgetMeter(budget),
		policy: policyFor(budget, rest.policy?.patches),
		...rest
	};
}

function codeOf(error: unknown): string | undefined {
	return isBuildsmithError(error) ? error.code : undefined;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error('expected the call to reject');
}

async function fileText(
	result: InstallResult,
	blobs: ReturnType<typeof createMemoryBlobStore>,
	path: string
) {
	const entry = result.manifest.entries.find((e) => e.path === path);
	if (!entry?.digest) return undefined;
	const bytes = await readBytes(blobs, entry.digest);
	return bytes ? new TextDecoder().decode(bytes) : undefined;
}

const GIN_SHA = sha256Hex(enc(ginPatch));
const GIN_SPEC: PatchSpec = {
	description: 'fix: gin status field',
	url: 'https://patches.test/gin.patch',
	sha256: GIN_SHA,
	depth: 1,
	source: 'root'
};
const GIN_PACKAGE = {
	name: 'drupal/gin',
	type: 'drupal-theme',
	dist: { type: 'zip', url: 'https://packages.test/gin.zip' }
};
const GIN_ZIP = () => zipOf({ [`gin-3.0/${GIN_FILE}`]: { text: ginOriginal } });

describe('installLock: archives', () => {
	it('installs a zip with its top folder stripped, keeps the executable bit and links bin', async () => {
		const fake = fakeHost();
		const url = 'https://packages.test/acme-lib.zip';
		fake.served.set(
			url,
			zipOf({
				'acme-lib-1.0/src/a.php': { text: '<?php' },
				'acme-lib-1.0/bin/tool': { text: '#!/bin/sh', mode: 0o755 }
			})
		);
		const lock = lockOf([{ name: 'acme/lib', dist: { type: 'zip', url }, bin: ['bin/tool'] }]);
		const result = await installLock(optionsFor(lock, fake));
		const modes = Object.fromEntries(result.manifest.entries.map((e) => [e.path, e.mode]));
		expect(modes).toEqual({
			'vendor/acme/lib/src/a.php': '100644',
			'vendor/acme/lib/bin/tool': '100755',
			'vendor/bin/tool': '120000'
		});
		const link = result.manifest.entries.find((e) => e.path === 'vendor/bin/tool');
		expect(link?.target).toBe('../acme/lib/bin/tool');
		expect(result.selected).toEqual([
			{
				name: 'acme/lib',
				version: '1.0.0',
				provenance: 'trust-on-first-use',
				digest: expect.stringMatching(/^sha256:/),
				installPath: 'vendor/acme/lib',
				plugin: false
			}
		]);
	});

	it('keeps a symlink in a zip that stays inside the package', async () => {
		const fake = fakeHost();
		const url = 'https://packages.test/acme-link.zip';
		fake.served.set(
			url,
			zipOf({
				'acme-link-1.0/bin/tool.sh': { text: '#!/bin/sh' },
				'acme-link-1.0/bin/tool': { text: 'tool.sh', mode: 0o120777 }
			})
		);
		const lock = lockOf([{ name: 'acme/link', dist: { type: 'zip', url } }]);
		const result = await installLock(optionsFor(lock, fake));
		const link = result.manifest.entries.find((e) => e.path === 'vendor/acme/link/bin/tool');
		expect(link).toMatchObject({ mode: '120000', target: 'tool.sh' });
	});

	it('installs a tar.gz with the same layout', async () => {
		const fake = fakeHost();
		const url = 'https://packages.test/acme-tar.tgz';
		fake.served.set(
			url,
			await tgzOf({
				'acme-tar-2.0/README.md': { text: 'hello' },
				'acme-tar-2.0/bin/run': { text: 'run', mode: 0o755 }
			})
		);
		const lock = lockOf([{ name: 'acme/tar', dist: { type: 'tar', url } }]);
		const result = await installLock(optionsFor(lock, fake));
		const modes = Object.fromEntries(result.manifest.entries.map((e) => [e.path, e.mode]));
		expect(modes).toEqual({
			'vendor/acme/tar/README.md': '100644',
			'vendor/acme/tar/bin/run': '100755'
		});
	});

	it('keeps a symlink that stays inside the tree and refuses one that leaves it', async () => {
		const fake = fakeHost();
		const tgz = async (link: string) =>
			new Uint8Array(
				await new Response(
					gzip(
						tarStream([
							{ path: 'l-1/a.txt', size: 1, body: enc('a') },
							{ path: 'l-1/link', type: 'symlink', linkTarget: link }
						])
					)
				).arrayBuffer()
			);
		fake.served.set('https://packages.test/ok.tgz', await tgz('a.txt'));
		const ok = await installLock(
			optionsFor(
				lockOf([
					{ name: 'acme/ok', dist: { type: 'tar', url: 'https://packages.test/ok.tgz' } }
				]),
				fake
			)
		);
		expect(ok.manifest.entries.find((e) => e.path === 'vendor/acme/ok/link')).toMatchObject({
			mode: '120000',
			target: 'a.txt'
		});
		fake.served.set('https://packages.test/bad.tgz', await tgz('../../../../etc/passwd'));
		const error = await rejectionOf(
			installLock(
				optionsFor(
					lockOf([
						{
							name: 'acme/bad',
							dist: { type: 'tar', url: 'https://packages.test/bad.tgz' }
						}
					]),
					fake
				)
			)
		);
		expect(codeOf(error)).toBe('PolicyDenied');
	});

	it('refuses a package that holds a .git directory', async () => {
		const fake = fakeHost();
		const url = 'https://packages.test/git.zip';
		fake.served.set(
			url,
			zipOf({ 'x-1/.git/HEAD': { text: 'ref' }, 'x-1/a.txt': { text: 'a' } })
		);
		const lock = lockOf([{ name: 'acme/git', dist: { type: 'zip', url } }]);
		const error = await rejectionOf(installLock(optionsFor(lock, fake)));
		expect(codeOf(error)).toBe('PolicyDenied');
	});
});

describe('installLock: integrity and provenance', () => {
	it('refuses a publisher digest that does not match, and stores nothing', async () => {
		const fake = fakeHost();
		const url = 'https://packages.test/bad.zip';
		fake.served.set(url, zipOf({ 'bad-1/a.txt': { text: 'a' } }));
		const blobs = createMemoryBlobStore();
		const lock = lockOf([
			{ name: 'acme/bad', dist: { type: 'zip', url, shasum: '0'.repeat(40) } }
		]);
		const error = await rejectionOf(installLock(optionsFor(lock, fake, { blobs })));
		expect(codeOf(error)).toBe('IntegrityMismatch');
		expect(blobs.keys()).toEqual([]);
	});

	it('labels each package with its provenance: publisher-digest, pinned-commit, trust-on-first-use', async () => {
		const fake = fakeHost();
		const zip = zipOf({ 'p-1/a.txt': { text: 'a' } });
		const commit = 'c'.repeat(40);
		const publisherUrl = 'https://packages.test/publisher.zip';
		const pinnedUrl = `https://api.github.com/repos/acme/pinned/zipball/${commit}`;
		const plainUrl = 'https://packages.test/plain.zip';
		fake.served.set(publisherUrl, zip);
		fake.served.set(`https://codeload.github.com/acme/pinned/legacy.zip/${commit}`, zip);
		fake.served.set(plainUrl, zip);
		const lock = lockOf([
			{
				name: 'acme/publisher',
				dist: { type: 'zip', url: publisherUrl, shasum: sha1Hex(zip) }
			},
			{ name: 'acme/pinned', dist: { type: 'zip', url: pinnedUrl, reference: commit } },
			{ name: 'acme/plain', dist: { type: 'zip', url: plainUrl } }
		]);
		const result = await installLock(optionsFor(lock, fake));
		const provenance = Object.fromEntries(result.selected.map((s) => [s.name, s.provenance]));
		expect(provenance).toEqual({
			'acme/publisher': 'publisher-digest',
			'acme/pinned': 'pinned-commit',
			'acme/plain': 'trust-on-first-use'
		});
	});

	it('asks codeload for a GitHub zipball, and the API only with a credential for it', async () => {
		const commit = 'd'.repeat(40);
		const api = `https://api.github.com/repos/acme/p/zipball/${commit}`;
		const codeload = `https://codeload.github.com/acme/p/legacy.zip/${commit}`;
		const lock = lockOf([
			{ name: 'acme/p', dist: { type: 'zip', url: api, reference: commit } }
		]);
		const zip = zipOf({ 'p-1/a.txt': { text: 'a' } });

		const anonymous = fakeHost();
		anonymous.served.set(codeload, zip);
		await installLock(optionsFor(lock, anonymous));
		expect(anonymous.hits).toEqual([codeload]);

		const leased = fakeHost();
		leased.served.set(api, zip);
		await installLock({
			...optionsFor(lock, leased),
			host: {
				fetch: leased.fetch,
				blobs: createMemoryBlobStore(),
				credentials: {
					lease: async ({ host }) =>
						host === 'api.github.com' ? { scheme: 'bearer' as const, value: 't' } : null
				}
			}
		});
		expect(leased.hits).toEqual([api]);
	});

	it('refuses a redirect to a host the policy refuses', async () => {
		const fake = fakeHost();
		const url = 'https://packages.test/start.zip';
		fake.served.set(url, 'https://refused.test/x.zip');
		const lock = lockOf([{ name: 'acme/redirect', dist: { type: 'zip', url } }]);
		const error = await rejectionOf(
			installLock(
				optionsFor(lock, fake, {
					allowRemote: (u) => u.hostname !== 'refused.test'
				})
			)
		);
		expect(codeOf(error)).toBe('PolicyDenied');
		expect(fake.hits).toEqual([url]);
	});

	it('follows a redirect to an allowed host', async () => {
		const fake = fakeHost();
		const url = 'https://packages.test/start.zip';
		fake.served.set(url, 'https://cdn.test/final.zip');
		fake.served.set('https://cdn.test/final.zip', zipOf({ 'r-1/a.txt': { text: 'a' } }));
		const lock = lockOf([{ name: 'acme/redirect', dist: { type: 'zip', url } }]);
		const result = await installLock(optionsFor(lock, fake));
		expect(result.manifest.entries.map((e) => e.path)).toEqual(['vendor/acme/redirect/a.txt']);
		expect(fake.hits).toEqual([url, 'https://cdn.test/final.zip']);
	});

	it('makes one request per unique archive and none on a warm store', async () => {
		const fake = fakeHost();
		const packages = ['a', 'b', 'c'].map((letter) => {
			const url = `https://packages.test/${letter}.zip`;
			fake.served.set(url, zipOf({ [`${letter}-1/f.txt`]: { text: letter } }));
			return {
				name: `acme/${letter}`,
				dist: { type: 'zip', url, reference: 'r'.repeat(40) }
			};
		});
		const lock = lockOf(packages);
		const blobs = createMemoryBlobStore();
		const first = await installLock(optionsFor(lock, fake, { blobs }));
		expect(fake.hits.length).toBe(3);
		expect(first.stats.requests).toBe(3);

		const second = await installLock(optionsFor(lock, fake, { blobs, known: first.known }));
		expect(fake.hits.length).toBe(3);
		expect(second.stats.requests).toBe(0);
		expect(second.stats.reused).toBe(3);
		expect(second.manifest.digest).toBe(first.manifest.digest);
	});

	it('never runs more fetches at once than the budget allows', async () => {
		const fake = fakeHost(5);
		const packages = Array.from({ length: 6 }, (_, i) => {
			const url = `https://packages.test/p${i}.zip`;
			fake.served.set(url, zipOf({ [`p${i}-1/f.txt`]: { text: String(i) } }));
			return { name: `acme/p${i}`, dist: { type: 'zip', url } };
		});
		const budget = { ...defaultBudget('latency'), maxConcurrentFetches: 2 };
		const result = await installLock(
			optionsFor(lockOf(packages), fake, { meter: new BudgetMeter(budget) })
		);
		expect(result.selected.length).toBe(6);
		expect(fake.gauge.max).toBeLessThanOrEqual(2);
		expect(fake.gauge.max).toBeGreaterThan(0);
	});

	it('stops when the signal aborts', async () => {
		const fake = fakeHost(50);
		const url = 'https://packages.test/slow.zip';
		fake.served.set(url, zipOf({ 'slow-1/a.txt': { text: 'a' } }));
		const controller = new AbortController();
		const lock = lockOf([{ name: 'acme/slow', dist: { type: 'zip', url } }]);
		const pending = installLock(optionsFor(lock, fake, { signal: controller.signal }));
		setTimeout(() => controller.abort(new Error('stop')), 5);
		await expect(pending).rejects.toThrow('stop');
	});
});

describe('installLock: reporting', () => {
	it('reports a metapackage as skipped and a plugin without a declarative handler as requiring execution', async () => {
		const fake = fakeHost();
		const url = 'https://packages.test/plugin.zip';
		fake.served.set(url, zipOf({ 'plugin-1/src/P.php': { text: '<?php' } }));
		const lock = lockOf([
			{ name: 'acme/meta', type: 'metapackage', dist: { type: 'zip', url } },
			{ name: 'acme/plugin', type: 'composer-plugin', dist: { type: 'zip', url } }
		]);
		const result = await installLock(optionsFor(lock, fake));
		expect(result.skipped.map((s) => s.name)).toEqual(['acme/meta']);
		expect(result.requiresExecution.map((s) => s.name)).toEqual(['acme/plugin']);
		expect(result.selected.find((s) => s.name === 'acme/plugin')?.plugin).toBe(true);
	});

	it('places framework types by composer/installers when only the lock has it', async () => {
		const fake = fakeHost();
		const url = 'https://packages.test/akismet.zip';
		fake.served.set(url, zipOf({ 'akismet-1/a.php': { text: '<?php' } }));
		const plugin = {
			name: 'acme/akismet',
			type: 'wordpress-plugin',
			dist: { type: 'zip', url }
		};
		const installers = { name: 'composer/installers', type: 'composer-plugin' };

		const withInstallers = await installLock(optionsFor(lockOf([installers, plugin]), fake));
		expect(withInstallers.selected.find((s) => s.name === 'acme/akismet')?.installPath).toBe(
			'wp-content/plugins/akismet'
		);
		expect(withInstallers.manifest.entries.map((e) => e.path)).toContain(
			'wp-content/plugins/akismet/a.php'
		);

		const without = await installLock(optionsFor(lockOf([plugin]), fake));
		expect(without.selected[0]?.installPath).toBe('vendor/acme/akismet');
	});

	it('installs packages-dev only when dev is set', async () => {
		const fake = fakeHost();
		const url = 'https://packages.test/dev.zip';
		fake.served.set(url, zipOf({ 'dev-1/a.txt': { text: 'a' } }));
		const lock = lockOf([], [{ name: 'acme/dev', dist: { type: 'zip', url } }]);
		const without = await installLock(optionsFor(lock, fake));
		expect(without.selected).toEqual([]);
		const withDev = await installLock(optionsFor(lock, fake, { dev: true }));
		expect(withDev.selected.map((s) => s.name)).toEqual(['acme/dev']);
	});

	it('skips a path package without pathSources, and installs it from pathSources', async () => {
		const fake = fakeHost();
		const lock = lockOf([{ name: 'acme/local', dist: { type: 'path', url: '../local' } }]);
		const without = await installLock(optionsFor(lock, fake));
		expect(without.skipped[0]?.reason).toBe('path dist needs a host path');
		const sources = new Map([['src/a.php', enc('<?php')]]);
		const withSources = await installLock(
			optionsFor(lock, fake, { pathSources: async () => sources })
		);
		expect(withSources.manifest.entries.map((e) => e.path)).toEqual([
			'vendor/acme/local/src/a.php'
		]);
	});
});

describe('installLock: path packages', () => {
	it('keeps the executable bit a pathSources entry carries', async () => {
		const fake = fakeHost();
		const lock = lockOf([{ name: 'acme/tool', dist: { type: 'path', url: '../tool' } }]);
		const sources = new Map<string, Uint8Array | PathFile>([
			['bin/tool', { bytes: enc('#!/bin/sh'), mode: 0o755 }],
			['src/a.php', enc('<?php')]
		]);
		const result = await installLock(
			optionsFor(lock, fake, { pathSources: async () => sources })
		);
		const modes = Object.fromEntries(result.manifest.entries.map((e) => [e.path, e.mode]));
		expect(modes['vendor/acme/tool/bin/tool']).toBe('100755');
		expect(modes['vendor/acme/tool/src/a.php']).toBe('100644');
	});

	it('reports a path-dist composer plugin as needing execution', async () => {
		const fake = fakeHost();
		const lock = lockOf([
			{ name: 'acme/plugin', type: 'composer-plugin', dist: { type: 'path', url: '../p' } }
		]);
		const sources = new Map([['src/Plugin.php', enc('<?php')]]);
		const result = await installLock(
			optionsFor(lock, fake, { pathSources: async () => sources })
		);
		expect(result.requiresExecution.map((entry) => entry.name)).toEqual(['acme/plugin']);
	});
});

describe('installLock: patches', () => {
	const zipUrl = 'https://packages.test/gin.zip';

	it('applies a served patch to the package file and reports it applied', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		fake.served.set(GIN_SPEC.url, enc(ginPatch));
		const patches: PatchSet = new Map([['drupal/gin', [GIN_SPEC]]]);
		const blobs = createMemoryBlobStore();
		const result = await installLock(
			optionsFor(lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]), fake, {
				blobs,
				patches
			})
		);
		const applied = applyPatch(new Map([[GIN_FILE, ginOriginal]]), ginPatch, 1);
		const expected = applied.ok ? applied.files.get(GIN_FILE) : undefined;
		expect(expected).toBeDefined();
		expect(await fileText(result, blobs, GIN_INSTALLED)).toBe(expected);
		const added = ginPatch
			.split('\n')
			.find(
				(line) => line.startsWith('+') && !line.startsWith('+++') && line.trim().length > 1
			);
		expect(expected).toContain(added!.slice(1));
		expect(result.patches).toEqual([
			{
				package: 'drupal/gin',
				description: GIN_SPEC.description,
				url: GIN_SPEC.url,
				sha256: GIN_SHA,
				provenance: 'lock-digest',
				status: 'applied'
			}
		]);
	});

	it('logs one line for each download, extraction and patch, in the order they happen', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		fake.served.set(GIN_SPEC.url, enc(ginPatch));
		const patches: PatchSet = new Map([['drupal/gin', [GIN_SPEC]]]);
		const lines: string[] = [];
		await installLock(
			optionsFor(lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]), fake, {
				patches,
				onEvent: (event) => void (event.sub || lines.push(event.message))
			})
		);
		expect(lines).toEqual([
			'- Downloading drupal/gin (1.0.0)',
			'- Installing drupal/gin (1.0.0): Extracting archive',
			`- Applying patch: ${GIN_SPEC.description}`
		]);
	});

	it('closes the download and unpack bars with a final done=total', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		const subs: BuildEvent['sub'][] = [];
		await installLock(
			optionsFor(lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]), fake, {
				onEvent: (event) => event.sub && subs.push(event.sub)
			})
		);
		const last = (key: string) => subs.filter((sub) => sub?.key === key).at(-1);
		expect(last('download')).toMatchObject({ unit: 'bytes', total: last('download')?.done });
		expect(last('download')?.done).toBeGreaterThan(0);
		expect(last('unpack')).toMatchObject({ unit: 'files', total: last('unpack')?.done });
	});

	it('applies a project-local patch through patchSources and refuses one without it', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		const local: PatchSpec = {
			...GIN_SPEC,
			url: 'local:patches/gin.patch',
			source: 'patch-package'
		};
		const patches: PatchSet = new Map([['drupal/gin', [local]]]);
		const lock = lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]);
		const blobs = createMemoryBlobStore();
		const read: string[] = [];
		const result = await installLock(
			optionsFor(lock, fake, {
				blobs,
				patches,
				patchSources: async (path) => {
					read.push(path);
					return enc(ginPatch);
				}
			})
		);
		expect(read).toEqual(['patches/gin.patch']);
		expect(result.patches[0]).toMatchObject({ status: 'applied', sha256: GIN_SHA });
		expect(fake.hits).not.toContain('local:patches/gin.patch');

		const tolerant = {
			...policyFor(defaultBudget('latency')),
			patches: { mode: 'apply' as const, onFailure: 'tolerate' as const }
		};
		const without = await installLock(optionsFor(lock, fake, { patches, policy: tolerant }));
		expect(without.patches[0]).toMatchObject({ status: 'failed' });
	});

	it('applies a patch that composer.json names by a relative path', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		const patches = resolveComposerPatches({
			composerJson: { extra: { patches: { 'drupal/gin': { fix: 'patches/gin.patch' } } } },
			lock: lockOf([]),
			policy: { lock: 'prefer' }
		});
		const read: string[] = [];
		const result = await installLock(
			optionsFor(lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]), fake, {
				patches,
				patchSources: async (path) => {
					read.push(path);
					return enc(ginPatch);
				}
			})
		);
		expect(read).toEqual(['patches/gin.patch']);
		expect(result.patches[0]).toMatchObject({
			status: 'applied',
			url: 'local:patches/gin.patch'
		});
	});

	it('refuses a local patch from a dependency, an unsafe local path and a non-patch file', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		const lock = lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]);
		const tolerant = {
			...policyFor(defaultBudget('latency')),
			patches: { mode: 'apply' as const, onFailure: 'tolerate' as const }
		};
		const read: string[] = [];
		const cases: [string, PatchSpec['source']][] = [
			['local:patches/gin.patch', 'dependency:acme/evil'],
			['local:../secrets.patch', 'patch-package'],
			['local:/etc/passwd.patch', 'root'],
			['local:patches/notes.txt', 'package-manager']
		];
		for (const [url, source] of cases) {
			const patches: PatchSet = new Map([['drupal/gin', [{ ...GIN_SPEC, url, source }]]]);
			const result = await installLock(
				optionsFor(lock, fake, {
					patches,
					policy: tolerant,
					patchSources: async (path) => {
						read.push(path);
						return enc(ginPatch);
					}
				})
			);
			expect(result.patches[0]).toMatchObject({ status: 'failed' });
		}
		expect(read).toEqual([]);
	});

	it('refuses a patch whose sha256 does not match', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		fake.served.set(GIN_SPEC.url, enc(ginPatch));
		const patches: PatchSet = new Map([
			['drupal/gin', [{ ...GIN_SPEC, sha256: 'f'.repeat(64) }]]
		]);
		const error = await rejectionOf(
			installLock(
				optionsFor(lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]), fake, {
					patches
				})
			)
		);
		expect(codeOf(error)).toBe('IntegrityMismatch');
	});

	const BOGUS = enc(
		'--- a/templates/views/views-view-field--status.html.twig\n+++ b/templates/views/views-view-field--status.html.twig\n@@ -1,1 +1,1 @@\n-not in the file\n+changed\n'
	);
	const bogusSpec: PatchSpec = {
		description: 'does not apply',
		url: 'https://patches.test/bogus.patch',
		sha256: sha256Hex(BOGUS),
		depth: 1,
		source: 'root'
	};

	it('records a patch that does not apply under tolerate, and leaves the file as it was', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		fake.served.set(bogusSpec.url, BOGUS);
		const blobs = createMemoryBlobStore();
		const result = await installLock(
			optionsFor(lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]), fake, {
				blobs,
				patches: new Map([['drupal/gin', [bogusSpec]]]),
				policy: policyFor(undefined, { mode: 'apply', onFailure: 'tolerate' })
			})
		);
		expect(result.patches[0]?.status).toBe('failed');
		expect(result.patches[0]?.reason).toContain('does not match');
		expect(await fileText(result, blobs, GIN_INSTALLED)).toBe(ginOriginal);
	});

	it('warns, and records a skip, for a patch whose package the lock does not install', async () => {
		const fake = fakeHost();
		const warnings: string[] = [];
		const result = await installLock(
			optionsFor(lockOf([]), fake, {
				patches: new Map([['drupal/gin', [GIN_SPEC]]]),
				onEvent: (event) => {
					if (event.severity === 'warn') warnings.push(event.message);
				}
			})
		);
		expect(result.patches).toMatchObject([
			{ status: 'skipped', reason: 'package is not in the lock' }
		]);
		expect(warnings).toEqual([
			`patch ${GIN_SPEC.description} not applied: package is not in the lock`
		]);
	});

	it('stops the install under exit with a Conflict that names the package and the patch', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		fake.served.set(bogusSpec.url, BOGUS);
		const error = await rejectionOf(
			installLock(
				optionsFor(lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]), fake, {
					patches: new Map([['drupal/gin', [bogusSpec]]]),
					policy: policyFor(undefined, { mode: 'apply', onFailure: 'exit' })
				})
			)
		);
		expect(codeOf(error)).toBe('Conflict');
		expect(String(error)).toContain('drupal/gin');
		expect(String(error)).toContain('does not apply');
	});

	it('skips the patches of a package in skipPackages and of every package under mode skip', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		const patches: PatchSet = new Map([['drupal/gin', [GIN_SPEC]]]);
		const lock = lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]);
		const listed = await installLock(
			optionsFor(lock, fake, {
				patches,
				policy: policyFor(undefined, {
					mode: 'apply',
					onFailure: 'exit',
					skipPackages: ['drupal/gin']
				})
			})
		);
		expect(listed.patches[0]?.status).toBe('skipped');
		expect(listed.patches[0]?.reason).toContain('skipPackages');
		const off = await installLock(
			optionsFor(lock, fake, {
				patches,
				policy: policyFor(undefined, { mode: 'skip', onFailure: 'exit' })
			})
		);
		expect(off.patches[0]?.status).toBe('skipped');
		expect(fake.hits).not.toContain(GIN_SPEC.url);
	});

	it('does not fetch a patch twice across runs', async () => {
		const fake = fakeHost();
		fake.served.set(zipUrl, GIN_ZIP());
		fake.served.set(GIN_SPEC.url, enc(ginPatch));
		const blobs = createMemoryBlobStore();
		const lock = lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]);
		const patches: PatchSet = new Map([['drupal/gin', [GIN_SPEC]]]);
		const first = await installLock(optionsFor(lock, fake, { blobs, patches }));
		expect(fake.hits.filter((u) => u === GIN_SPEC.url).length).toBe(1);
		await installLock(optionsFor(lock, fake, { blobs, patches, known: first.known }));
		expect(fake.hits.filter((u) => u === GIN_SPEC.url).length).toBe(1);
	});

	it('refuses more patches for one package than the cap, before it fetches anything', async () => {
		const fake = fakeHost();
		const many: PatchSpec[] = Array.from({ length: 33 }, (_, i) => ({
			description: `fix ${i}`,
			url: `https://patches.test/${i}.patch`,
			depth: 1,
			source: 'root'
		}));
		const patches: PatchSet = new Map([['drupal/gin', many]]);
		expect(() => checkPatchSet(patches, policyFor())).toThrow();
		const error = await rejectionOf(
			installLock(
				optionsFor(lockOf([{ ...GIN_PACKAGE, dist: { type: 'zip', url: zipUrl } }]), fake, {
					patches
				})
			)
		);
		expect(codeOf(error)).toBe('BudgetExhausted');
		expect(fake.hits).toEqual([]);
	});
});

describe.skipIf(!ORACLE_PRESENT)('installLock against the Varbase oracle install', () => {
	if (!ORACLE_PRESENT) return;
	const composerJson = JSON.parse(readFileSync(join(SITE, 'composer.json'), 'utf8')) as Record<
		string,
		unknown
	>;
	const oracle = parseLock(readFileSync(join(SITE, 'composer.lock'), 'utf8'));
	const patched = new Set(
		Object.keys(
			(
				JSON.parse(readFileSync(join(SITE, 'patches.lock.json'), 'utf8')) as {
					patches: object;
				}
			).patches
		)
	);

	function walk(dir: string, prefix = ''): string[] {
		return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) return walk(dir, rel);
			return [rel];
		});
	}

	it('installs a slice of packages with the same paths, modes and bytes as the oracle', async () => {
		const pick = (type: string, count: number) =>
			lockedPackages(oracle)
				.filter(
					(pkg) => pkg.type === type && !patched.has(pkg.name) && pkg.dist?.type === 'zip'
				)
				.sort((a, b) => a.name.localeCompare(b.name))
				.slice(0, count);
		const picks = [
			...pick('library', 3),
			...pick('drupal-module', 3),
			...pick('drupal-recipe', 1),
			...pick('drupal-library', 2),
			...lockedPackages(oracle)
				.filter((pkg) => pkg.bin.length > 0 && !patched.has(pkg.name))
				.slice(0, 1)
		].filter((pkg, i, all) => all.findIndex((other) => other.name === pkg.name) === i);
		expect(picks.length).toBeGreaterThanOrEqual(8);

		const fake = fakeHost();
		const packages = picks.map((pkg) => {
			const dir = installPath(pkg, composerJson);
			const root = join(SITE, dir);
			const files: Record<string, FileSpec> = {};
			for (const rel of walk(root)) {
				const mode = lstatSync(join(root, rel)).mode & 0o777;
				files[`${pkg.name.split('/')[1]}-${pkg.version}/${rel}`] = {
					bytes: readFileSync(join(root, rel)),
					mode
				};
			}
			const url = `https://packages.test/${pkg.name.replace('/', '--')}.zip`;
			fake.served.set(url, zipOf(files));
			return {
				name: pkg.name,
				type: pkg.type,
				bin: pkg.bin,
				extra: pkg.extra,
				dist: { type: 'zip', url }
			};
		});
		const lock = lockOf(packages);
		const blobs = createMemoryBlobStore();
		const result = await installLock(optionsFor(lock, fake, { blobs, composerJson }));

		const mismatches: string[] = [];
		for (const pkg of picks) {
			const dir = installPath(pkg, composerJson);
			const root = join(SITE, dir);
			const oracleFiles = walk(root).sort();
			const ours = result.manifest.entries.filter((e) => e.path.startsWith(`${dir}/`));
			const oursPaths = ours.map((e) => e.path.slice(dir.length + 1)).sort();
			if (JSON.stringify(oursPaths) !== JSON.stringify(oracleFiles)) {
				mismatches.push(`${pkg.name}: path set differs`);
				continue;
			}
			for (const entry of ours) {
				const rel = entry.path.slice(dir.length + 1);
				const bytes = await readBytes(blobs, entry.digest!);
				const want = readFileSync(join(root, rel));
				const wantExec = (lstatSync(join(root, rel)).mode & 0o111) !== 0;
				if (!bytes || Buffer.compare(Buffer.from(bytes), want) !== 0) {
					mismatches.push(`${entry.path}: bytes differ`);
				} else if ((entry.mode === '100755') !== wantExec) {
					mismatches.push(`${entry.path}: mode differs`);
				}
			}
		}
		expect(mismatches).toEqual([]);
		expect(result.selected.length).toBe(picks.length);
	});
});
