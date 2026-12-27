import { describe, expect, it } from 'vitest';
import {
	assetHashOf,
	boxBundleName,
	buildRelease,
	configWithoutBuild,
	mainModuleOf,
	managedBundleName,
	managedKeyBase,
	parseJsonc,
	releaseIdFor,
	shippedAssetPaths,
	uploadMetadata,
	validateRelease,
	type ReleaseInput,
	type ReleaseLimits,
	type ReleaseManifest
} from '../../src/bake/release';

describe('managed and box names and keys', () => {
	it('keys a managed release under its v-prefixed tag and names both tarballs by version', () => {
		expect(managedKeyBase('1.0.5')).toBe('payloads/managed/releases/v1.0.5');
		expect(managedKeyBase('v1.0.5')).toBe('payloads/managed/releases/v1.0.5');
		expect(managedBundleName('1.0.5')).toBe('drupflare-managed-bundle-1.0.5.tar.gz');
		expect(boxBundleName('1.0.5')).toBe('drupflare-box-bundle-1.0.5.tar.gz');
	});
});

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const HI_ASSET_HASH = '8f434346648f6b96df89dda901c5176b';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const bytes = (text: string) => new TextEncoder().encode(text);

function input(overrides: Partial<ReleaseInput> = {}): ReleaseInput {
	return {
		releaseId: 'drupal-0123456789ab',
		workerCommit: COMMIT,
		mainModule: 'index.js',
		modules: new Map([['index.js', new Uint8Array()]]),
		metadata: bytes('{}'),
		assets: new Map([['/hi.txt', bytes('hi')]]),
		...overrides
	};
}

function manifestOf(overrides: Partial<ReleaseInput> = {}): ReleaseManifest {
	return structuredClone(buildRelease(input(overrides)).manifest);
}

describe('buildRelease', () => {
	it('writes the reader layout with its key names and digests', () => {
		const { manifest, files } = buildRelease(input());
		expect(manifest).toEqual({
			v: 1,
			releaseId: 'drupal-0123456789ab',
			workerCommit: COMMIT,
			mainModule: 'index.js',
			modules: [
				{
					name: 'index.js',
					contentType: 'application/javascript+module',
					sha256: EMPTY_SHA256,
					size: 0
				}
			],
			metadata: { sha256: expect.any(String), size: 2 },
			assets: [{ path: '/hi.txt', hash: HI_ASSET_HASH, size: 2 }],
			counts: { modules: 1, assets: 1 }
		});
		expect([...files.keys()].sort()).toEqual([
			`releases/drupal-0123456789ab/assets/${HI_ASSET_HASH}`,
			'releases/drupal-0123456789ab/manifest.json',
			'releases/drupal-0123456789ab/metadata.json',
			'releases/drupal-0123456789ab/modules/index.js'
		]);
	});

	it('refuses a main module the release does not carry', () => {
		expect(() => buildRelease(input({ mainModule: 'nope.js' }))).toThrow(
			'nope.js is not among the modules'
		);
	});

	it('refuses a release id or commit the reader would reject', () => {
		expect(() => buildRelease(input({ releaseId: 'has space' }))).toThrow('releaseId');
		expect(() => buildRelease(input({ workerCommit: 'ABC' }))).toThrow('workerCommit');
	});

	it('refuses a module over the module limit', () => {
		const limits: ReleaseLimits = {
			maxModuleBytes: 1,
			maxTotalBytes: 100,
			maxAssetBytes: 100,
			maxAssets: 10
		};
		const modules = new Map([['index.js', bytes('too big')]]);
		expect(() => buildRelease(input({ modules }), limits)).toThrow('over the module limit');
	});
});

describe('validateRelease', () => {
	it('accepts what buildRelease writes', () => {
		expect(() => validateRelease(manifestOf())).not.toThrow();
	});

	it('refuses a count that does not match its list', () => {
		const manifest = manifestOf();
		manifest.counts.assets = 2;
		expect(() => validateRelease(manifest)).toThrow('counts do not match');
	});

	it('refuses an asset path that does not start at the root', () => {
		const manifest = manifestOf();
		manifest.assets[0]!.path = 'hi.txt';
		expect(() => validateRelease(manifest)).toThrow('path from /');
	});

	it('refuses a duplicate asset path', () => {
		const manifest = manifestOf({
			assets: new Map([
				['/a', bytes('x')],
				['/b', bytes('y')]
			])
		});
		manifest.assets[1]!.path = '/a';
		expect(() => validateRelease(manifest)).toThrow('appears twice');
	});

	it('counts the script against the total limit and leaves assets out of it', () => {
		const manifest = manifestOf();
		const script =
			manifest.modules.reduce((sum, module) => sum + module.size, 0) + manifest.metadata.size;
		const limits = (maxTotalBytes: number): ReleaseLimits => ({
			maxModuleBytes: script,
			maxTotalBytes,
			maxAssetBytes: 100,
			maxAssets: 10
		});
		expect(manifest.assets.length).toBeGreaterThan(0);
		expect(() => validateRelease(manifest, limits(script))).not.toThrow();
		expect(() => validateRelease(manifest, limits(script - 1))).toThrow(
			'over the bundle limit'
		);
	});

	it('refuses a field the reader does not know', () => {
		expect(() => validateRelease({ ...manifestOf(), extra: 1 })).toThrow('unexpected field');
	});
});

describe('naming and hashing', () => {
	it('keys an asset by the first 32 hex characters of its sha-256', () => {
		expect(assetHashOf(bytes('hi'))).toBe(HI_ASSET_HASH);
	});

	it('names a release by its checkout name and the first 12 commit characters', () => {
		expect(releaseIdFor('drupal', COMMIT)).toBe('drupal-0123456789ab');
	});

	it('maps the worker entry to the module name wrangler writes', () => {
		expect(mainModuleOf('src/site.ts')).toBe('site.js');
		expect(mainModuleOf('index.mjs')).toBe('index.js');
	});
});

describe('config helpers', () => {
	it('drops the build command and keeps the rest of the config', () => {
		const config = parseJsonc(
			'// managed config\n{"main":"src/site.ts","build":{"command":"bun run hydrate"}}'
		);
		expect(JSON.parse(configWithoutBuild(config))).toEqual({ main: 'src/site.ts' });
	});

	it('carries the main module and the compatibility fields as upload metadata', () => {
		const config = { compatibility_date: '2026-08-01', compatibility_flags: ['nodejs_compat'] };
		expect(JSON.parse(new TextDecoder().decode(uploadMetadata(config, 'site.js')))).toEqual({
			main_module: 'site.js',
			compatibility_date: '2026-08-01',
			compatibility_flags: ['nodejs_compat']
		});
	});

	it('ships the negated paths of an assetsignore, minus a directory it also ignores', () => {
		const ignore = '# edge files\ncore/*\n!core/\n!driver.json\n!modules/\n';
		expect(shippedAssetPaths(ignore)).toEqual(['driver.json', 'modules']);
	});
});
