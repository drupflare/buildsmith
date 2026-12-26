import { tarStream, type TarWriteEntry } from '@drupflare/untarl';
import { sha512 } from '@noble/hashes/sha2.js';
import { zipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { gzip } from '../../src/archive/gzip';
import { isBuildsmithError } from '../../src/core/errors';
import {
	discoverLibraries,
	parseComposerLibraries,
	prepareLibraries,
	type LibraryDeclaration
} from '../../src/libraries';
import { createMemoryBlobStore } from '../../src/storage/cas';

const enc = (text: string) => new TextEncoder().encode(text);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const sri512 = (bytes: Uint8Array) => `sha512-${b64(sha512(bytes))}`;
const COMMIT = 'a'.repeat(40);
const FIXTURE = 'tests/composer/fixtures/webform-6.2.composer.libraries.json';

interface Redirect {
	redirect: string;
}

/** Serves bytes by URL. A `Redirect` answers 302; anything else answers 404. */
function fakeFetch() {
	const served = new Map<string, Uint8Array | Redirect>();
	const hits: string[] = [];
	const fetch = async (input: string | URL | Request) => {
		const url = String(input);
		hits.push(url);
		const item = served.get(url);
		if (item === undefined) return new Response('missing', { status: 404 });
		if ('redirect' in item) {
			return new Response(null, { status: 302, headers: { location: item.redirect } });
		}
		return new Response(item as BodyInit, { status: 200 });
	};
	return { fetch: fetch as unknown as typeof fetch, served, hits };
}

async function targz(files: Record<string, string>): Promise<Uint8Array> {
	const entries: TarWriteEntry[] = Object.entries(files).map(([path, text]) => {
		const body = enc(text);
		return { path, mode: 0o644, size: body.byteLength, body };
	});
	return new Uint8Array(await new Response(gzip(tarStream(entries))).arrayBuffer());
}

const zipOf = (files: Record<string, string>) =>
	zipSync(Object.fromEntries(Object.entries(files).map(([p, t]) => [p, enc(t)])));

/** A tree of text files plus the fake network they are served from. */
function setup(files: Record<string, string>) {
	const net = fakeFetch();
	const blobs = createMemoryBlobStore();
	const entries = Object.entries(files).map(([path, text]) => ({
		path,
		mode: '100644' as const,
		size: enc(text).byteLength
	}));
	const read = async (path: string) => enc(files[path] ?? '');
	const run = (options: { declared?: LibraryDeclaration[]; offline?: boolean } = {}) =>
		prepareLibraries({
			host: { fetch: net.fetch, blobs },
			entries,
			read,
			...options
		});
	return { net, blobs, run };
}

const LIBRARIES_YML = [
	'chosen:',
	'  js:',
	'    /libraries/chosen/chosen.jquery.js: {}',
	'    /core/misc/drupal.js: {}',
	''
].join('\n');

const MODULE = { 'modules/webform/webform.libraries.yml': LIBRARIES_YML };

describe('library discovery', () => {
	it('skips a libraries file that does not parse, with a warning', async () => {
		const found = await discoverLibraries(
			[{ path: 'core/invalid_file.libraries.yml' }, { path: 'm/m.libraries.yml' }],
			async (path) => enc(path.startsWith('core/') ? 'a: [unclosed' : LIBRARIES_YML)
		);
		expect(found.needed.get('chosen')).toEqual(['chosen.jquery.js']);
		expect(found.warnings).toEqual([
			expect.objectContaining({ library: 'core/invalid_file.libraries.yml' })
		]);
	});

	it('reads library references and composer declarations from the tree', async () => {
		const fixture = readFileSync(FIXTURE, 'utf8');
		const found = await discoverLibraries(
			[
				{ path: 'modules/webform/webform.libraries.yml' },
				{ path: 'composer.libraries.json' },
				{ path: 'core/core.libraries.yml' }
			],
			async (path) => enc(path === 'composer.libraries.json' ? fixture : LIBRARIES_YML)
		);
		expect(found.needed.get('chosen')).toEqual(['chosen.jquery.js']);
		expect(found.needed.has('core')).toBe(false);
		expect(found.declared).toHaveLength(Object.keys(JSON.parse(fixture).repositories).length);
	});

	it('maps each composer repository to a url source named by installer-name', () => {
		const repos = JSON.parse(readFileSync(FIXTURE, 'utf8')).repositories;
		const declared = parseComposerLibraries(JSON.stringify({ repositories: repos }));
		const chosen = declared.find((d) => d.name === 'jquery.chosen');
		expect(chosen?.source).toEqual({
			kind: 'url',
			url: repos['jquery.chosen'].package.dist.url
		});
	});
});

describe('library sources', () => {
	it('places an npm library at the tree path and records its publisher digest', async () => {
		const tgz = await targz({ 'package/dist/tippy.umd.js': 'tippy' });
		const { net, run } = setup({
			'modules/x/x.libraries.yml': 'x:\n  js:\n    /libraries/chosen/dist/tippy.umd.js: {}\n'
		});
		net.served.set(
			'https://registry.npmjs.org/tippy.js/latest',
			enc(
				JSON.stringify({
					version: '6.3.7',
					dist: {
						tarball: 'https://registry.npmjs.org/tippy.js/-/tippy.js-6.3.7.tgz',
						integrity: sri512(tgz)
					}
				})
			)
		);
		net.served.set('https://registry.npmjs.org/tippy.js/-/tippy.js-6.3.7.tgz', tgz);
		const result = await run({
			declared: [
				{ name: 'chosen', source: { kind: 'npm', package: 'tippy.js', version: 'latest' } }
			]
		});
		expect(result.entries.map((e) => e.path)).toEqual(['libraries/chosen/dist/tippy.umd.js']);
		expect(result.added[0]).toMatchObject({
			name: 'chosen',
			pin: '6.3.7',
			provenance: 'publisher-digest'
		});
		expect(result.warnings).toEqual([]);
	});

	it('refuses an npm tarball that does not match its published digest', async () => {
		const tgz = await targz({ 'package/a.js': 'a' });
		const { net, run } = setup(MODULE);
		net.served.set(
			'https://registry.npmjs.org/chosen/1.0.0',
			enc(
				JSON.stringify({
					version: '1.0.0',
					dist: {
						tarball: 'https://registry.npmjs.org/chosen/-/chosen-1.0.0.tgz',
						integrity: sri512(enc('other'))
					}
				})
			)
		);
		net.served.set('https://registry.npmjs.org/chosen/-/chosen-1.0.0.tgz', tgz);
		const failure = await run({
			declared: [
				{ name: 'chosen', source: { kind: 'npm', package: 'chosen', version: '1.0.0' } }
			]
		}).catch((error: unknown) => error);
		expect(isBuildsmithError(failure, 'IntegrityMismatch')).toBe(true);
	});

	it('pins a jsDelivr npm file to a resolved version, trust-on-first-use without a digest', async () => {
		const { net, run } = setup(MODULE);
		net.served.set(
			'https://registry.npmjs.org/jquery/3.7.1',
			enc(JSON.stringify({ version: '3.7.1' }))
		);
		net.served.set('https://cdn.jsdelivr.net/npm/jquery@3.7.1/dist/jquery.min.js', enc('jq'));
		const result = await run({
			declared: [
				{
					name: 'chosen',
					source: {
						kind: 'jsdelivr',
						ecosystem: 'npm',
						package: 'jquery',
						version: '3.7.1',
						files: ['dist/jquery.min.js']
					}
				}
			]
		});
		expect(result.entries.map((e) => e.path)).toEqual(['libraries/chosen/dist/jquery.min.js']);
		expect(result.added[0]?.provenance).toBe('trust-on-first-use');
	});

	it('pins a jsDelivr gh file to a commit and checks a declared digest', async () => {
		const body = enc('x');
		const { net, run } = setup(MODULE);
		net.served.set(
			`https://api.github.com/repos/user/repo/commits/main`,
			enc(JSON.stringify({ sha: COMMIT }))
		);
		net.served.set(`https://cdn.jsdelivr.net/gh/user/repo@${COMMIT}/src/x.js`, body);
		const result = await run({
			declared: [
				{
					name: 'chosen',
					source: {
						kind: 'jsdelivr',
						ecosystem: 'gh',
						package: 'user/repo',
						version: 'main',
						files: ['src/x.js'],
						integrity: { 'src/x.js': sri512(body) }
					}
				}
			]
		});
		expect(result.added[0]).toMatchObject({ pin: COMMIT, provenance: 'lock-digest' });
	});

	it('strips the top folder of a GitHub archive at the resolved commit', async () => {
		const { net, run } = setup(MODULE);
		net.served.set(
			'https://api.github.com/repos/user/repo/commits/v1.0',
			enc(JSON.stringify({ sha: COMMIT }))
		);
		net.served.set(
			`https://codeload.github.com/user/repo/zip/${COMMIT}`,
			zipOf({ [`repo-${COMMIT}/src/x.js`]: 'x' })
		);
		const result = await run({
			declared: [
				{
					name: 'chosen',
					source: { kind: 'github', repo: 'user/repo', ref: 'v1.0', format: 'zip' }
				}
			]
		});
		expect(result.entries.map((e) => e.path)).toEqual(['libraries/chosen/src/x.js']);
		expect(result.added[0]).toMatchObject({ pin: COMMIT, provenance: 'pinned-commit' });
	});

	it('reads a gist file at its latest revision', async () => {
		const gistRev = 'b'.repeat(40);
		const { net, run } = setup(MODULE);
		net.served.set(
			'https://api.github.com/gists/abc',
			enc(
				JSON.stringify({
					history: [{ version: gistRev }],
					files: {
						'lib.js': {
							filename: 'lib.js',
							raw_url: `https://gist.githubusercontent.com/u/abc/raw/${gistRev}/lib.js`
						}
					}
				})
			)
		);
		net.served.set(
			`https://gist.githubusercontent.com/u/abc/raw/${gistRev}/lib.js`,
			enc('gist')
		);
		const result = await run({
			declared: [{ name: 'chosen', source: { kind: 'gist', id: 'abc' } }]
		});
		expect(result.entries.map((e) => e.path)).toEqual(['libraries/chosen/lib.js']);
		expect(result.added[0]).toMatchObject({ pin: gistRev, provenance: 'pinned-commit' });
	});

	it('follows a redirect to a zip at a plain url and places an explicit library without references', async () => {
		const { net, run } = setup({});
		net.served.set('https://example.org/dl/lib.zip', {
			redirect: 'https://cdn.example.org/lib.zip'
		});
		net.served.set(
			'https://cdn.example.org/lib.zip',
			zipOf({ 'lib-1/a.js': 'a', 'lib-1/b/c.js': 'c' })
		);
		const result = await run({
			declared: [
				{ name: 'lib', source: { kind: 'url', url: 'https://example.org/dl/lib.zip' } }
			]
		});
		expect(result.entries.map((e) => e.path).sort()).toEqual([
			'libraries/lib/a.js',
			'libraries/lib/b/c.js'
		]);
		expect(result.added[0]?.provenance).toBe('trust-on-first-use');
	});

	it('places a single plain file at the path the declaration names', async () => {
		const { net, run } = setup({});
		net.served.set('https://example.org/x.js', enc('plain'));
		const result = await run({
			declared: [
				{
					name: 'lib',
					source: { kind: 'url', url: 'https://example.org/x.js', path: 'x.min.js' }
				}
			]
		});
		expect(result.entries.map((e) => e.path)).toEqual(['libraries/lib/x.min.js']);
	});

	it('refuses a plain url that is not an archive and names no path', async () => {
		const { net, run } = setup({});
		net.served.set('https://example.org/x.js', enc('plain'));
		const failure = await run({
			declared: [{ name: 'lib', source: { kind: 'url', url: 'https://example.org/x.js' } }]
		}).catch((error: unknown) => error);
		expect(isBuildsmithError(failure, 'UnsupportedFeature')).toBe(true);
	});
});

describe('the webform fixture', () => {
	it('places a fixture library from its dist url and reports the rest as missing', async () => {
		const repos = JSON.parse(readFileSync(FIXTURE, 'utf8')).repositories;
		const dist = repos['jquery.chosen'].package.dist.url as string;
		const fixture = readFileSync(FIXTURE, 'utf8');
		const files = {
			'modules/webform/webform.libraries.yml': [
				'chosen:',
				'  js:',
				'    /libraries/jquery.chosen/chosen.jquery.js: {}',
				'popper:',
				'  js:',
				'    /libraries/popperjs/dist/popper.js: {}',
				''
			].join('\n'),
			'composer.libraries.json': fixture
		};
		const popper = repos.popperjs.package.dist.url as string;
		const { net, run } = setup(files);
		net.served.set(dist, zipOf({ 'chosen_v1.8.7/chosen.jquery.js': 'chosen' }));
		const result = await run();
		expect(result.entries.map((e) => e.path)).toEqual([
			'libraries/jquery.chosen/chosen.jquery.js'
		]);
		expect(result.warnings).toEqual([
			{
				library: 'popperjs',
				file: 'libraries/popperjs/dist/popper.js',
				reason: expect.any(String)
			}
		]);
		expect(net.hits).toEqual([dist, popper]);
	});
});

describe('failures and offline', () => {
	it('warns with the file name when the library is offline and does not fetch', async () => {
		const { net, run } = setup(MODULE);
		const result = await run({
			offline: true,
			declared: [{ name: 'chosen', source: { kind: 'gist', id: 'abc' } }]
		});
		expect(net.hits).toEqual([]);
		expect(result.warnings).toEqual([
			{
				library: 'chosen',
				file: 'libraries/chosen/chosen.jquery.js',
				reason: 'offline; the library was not fetched'
			}
		]);
	});

	it('warns and carries on when the source does not publish the library', async () => {
		const { run } = setup(MODULE);
		const result = await run({
			declared: [{ name: 'chosen', source: { kind: 'gist', id: 'missing' } }]
		});
		expect(result.entries).toEqual([]);
		expect(result.warnings[0]?.file).toBe('libraries/chosen/chosen.jquery.js');
	});

	it('rejects a reference that climbs out of the libraries directory', async () => {
		const { run } = setup({
			'modules/x/x.libraries.yml': 'x:\n  js:\n    /libraries/../core/x.js: {}\n'
		});
		const failure = await run().catch((error: unknown) => error);
		expect(isBuildsmithError(failure, 'PolicyDenied')).toBe(true);
	});

	it('refuses a plain http url', async () => {
		const { run } = setup(MODULE);
		const failure = await run({
			declared: [
				{
					name: 'chosen',
					source: { kind: 'url', url: 'http://example.org/x.js', path: 'x.js' }
				}
			]
		}).catch((error: unknown) => error);
		expect(isBuildsmithError(failure, 'PolicyDenied')).toBe(true);
	});
});
