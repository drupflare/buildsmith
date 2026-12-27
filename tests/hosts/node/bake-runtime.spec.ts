import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BuildsmithError } from '../../../src/core/errors';
import {
	bakeRuntime,
	codeDigest,
	locked,
	packPin,
	resolveDrivers,
	siteSnapshot,
	withContainerDigest,
	withoutSiteSettings,
	withPackPins
} from '../../../src/hosts/node/bake-runtime';
import { createNodeHost } from '../../../src/hosts/node/store';
import { writeGeneratedSources } from '../../../src/hosts/node/worker-runtime';

const enc = new TextEncoder();
const SHA = 'a'.repeat(40);
const PACKAGES: Record<string, string> = {
	'drupflare/drupflare': 'drupflare',
	'drupflare/rom': 'rom',
	'drupflare/stream-http': 'stream-http'
};

let root: string;

describe('locked', () => {
	it('lets one writer in at a time and frees the lock afterwards', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'lock-'));
		const file = join(dir, 'pins');
		const order: string[] = [];
		mkdirSync(`${file}.lock`);
		const waiting = locked(file, () => order.push('second'));
		setTimeout(() => {
			order.push('first');
			rmSync(`${file}.lock`, { recursive: true });
		}, 40);
		await waiting;
		await locked(file, () => order.push('third'));
		expect(order).toEqual(['first', 'second', 'third']);
		rmSync(dir, { recursive: true });
	});

	it('names the lock it could not take', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'lock-'));
		mkdirSync(join(dir, 'pins.lock'));
		await expect(locked(join(dir, 'pins'), () => {}, 30)).rejects.toThrow('pins.lock');
		rmSync(dir, { recursive: true });
	});
});

describe('withoutSiteSettings', () => {
	it('drops only the site settings a developer checkout holds', () => {
		const paths = [
			'sites/default/settings.php',
			'web/sites/default/settings.php',
			'web/sites/default/default.settings.php',
			'web/modules/x/settings.php'
		];
		expect(withoutSiteSettings(paths.map((path) => ({ path }))).map((e) => e.path)).toEqual([
			'web/sites/default/default.settings.php',
			'web/modules/x/settings.php'
		]);
	});
});

describe('codeDigest', () => {
	it('agrees across checkouts, changes with a file and ignores the skipped ones', () => {
		const dir = mkdtempSync(join(tmpdir(), 'code-'));
		try {
			const digest = (name: string, files: Record<string, string>) => {
				const root = join(dir, name);
				for (const [path, text] of Object.entries(files)) {
					mkdirSync(dirname(join(root, path)), { recursive: true });
					writeFileSync(join(root, path), text);
				}
				return codeDigest(root, ['src', 'missing'], /^src\/ops\/generated/);
			};
			const code = { 'src/a.ts': 'a' };
			expect(digest('one', code)).toBe(
				digest('two', { ...code, 'src/ops/generated/pin.ts': 'p' })
			);
			expect(digest('three', { 'src/a.ts': 'b' })).not.toBe(digest('one', code));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('siteSnapshot', () => {
	it('serves a repeat from the store and runs the producer again only for changed inputs', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'snapshot-'));
		try {
			const host = createNodeHost({ root: join(dir, 'store') });
			let runs = 0;
			const produce = async () => {
				runs += 1;
				return [{ path: 'site/a.txt', bytes: enc.encode('one') }];
			};
			const first = await siteSnapshot(dir, host, ['drupal', 'tree-1'], produce);
			const repeat = await siteSnapshot(dir, host, ['drupal', 'tree-1'], produce);
			const changed = await siteSnapshot(dir, host, ['drupal', 'tree-2'], produce);
			expect(first.hit).toBe(false);
			expect(repeat.hit).toBe(true);
			expect(new TextDecoder().decode(repeat.files[0]!.bytes)).toBe('one');
			expect(changed.hit).toBe(false);
			expect(runs).toBe(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'bake-runtime-'));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** A worker checkout whose composer.lock pins the three driver packages. */
function workerWithLock(dir: string, lockName = 'drupflare/drupflare') {
	mkdirSync(dir, { recursive: true });
	const packages = Object.keys(PACKAGES).map((name) => ({
		name,
		version: 'v0.0.1',
		type: 'library',
		dist: {
			type: 'zip',
			url: `https://api.github.com/repos/${name}/zipball/${SHA}`,
			reference: SHA,
			shasum: ''
		},
		require: {},
		autoload: {},
		bin: [],
		extra: {}
	}));
	writeFileSync(
		join(dir, 'composer.lock'),
		JSON.stringify({ 'content-hash': 'test', packages, 'packages-dev': [] })
	);
	return lockName;
}

describe('pack pins', () => {
	it('writes the drupal and wordpress pins into the core-pack module', () => {
		const source = [
			"export const CORE_PACK_DIGEST = '" + 'b'.repeat(64) + "';",
			'export const CORE_PACK_LENGTH = 1;',
			"export const WORDPRESS_PACK_DIGEST = '" + 'c'.repeat(64) + "';",
			'export const WORDPRESS_PACK_LENGTH = 2;'
		].join('\n');
		const pin = packPin(enc.encode('hello'));
		const next = withPackPins(source, { drupal: pin, wordpress: pin });
		expect(next).toContain(`CORE_PACK_DIGEST = '${pin.digest}'`);
		expect(next).toContain(`CORE_PACK_LENGTH = ${pin.length}`);
		expect(next).toContain(`WORDPRESS_PACK_DIGEST = '${pin.digest}'`);
		expect(pin.length).toBe(5);
	});

	it('fills the empty pins a fresh checkout is generated with', () => {
		const root = mkdtempSync(join(tmpdir(), 'pins-'));
		writeGeneratedSources(root);
		const source = readFileSync(join(root, 'src/ops/generated/core-pack.ts'), 'utf8');
		rmSync(root, { recursive: true, force: true });
		const pin = packPin(enc.encode('hello'));

		const next = withPackPins(source, { drupal: pin, wordpress: pin });

		expect(next).toContain(`CORE_PACK_DIGEST = '${pin.digest}'`);
		expect(next).toContain(`WORDPRESS_PACK_DIGEST = '${pin.digest}'`);
	});

	it('refuses a module that lost a pin constant', () => {
		expect(() =>
			withPackPins('export const OTHER = 1;', { drupal: packPin(new Uint8Array()) })
		).toThrow(/CORE_PACK_DIGEST/);
	});

	it('sets the container digest and refuses a module without the constant', () => {
		const source = "export const PACKED_CONTAINER_DIGEST: string = '40bd85eab8b96a82';";
		expect(withContainerDigest(source, 'abc123')).toBe(
			"export const PACKED_CONTAINER_DIGEST: string = 'abc123';"
		);
		expect(() => withContainerDigest('export const X = 1;', 'abc')).toThrow(
			/PACKED_CONTAINER_DIGEST/
		);
	});
});

describe('bakeRuntime refusals', () => {
	it('names composer.lock when a Drupal worker has no tree and no lock', async () => {
		const worker = join(root, 'worker');
		mkdirSync(worker);
		await expect(bakeRuntime(worker, { cms: 'drupal' })).rejects.toThrow(/composer\.lock/);
	});

	it('refuses a source tree that does not exist', async () => {
		const worker = join(root, 'worker');
		workerWithLock(worker);
		await expect(
			bakeRuntime(worker, { cms: 'drupal', src: join(root, 'absent') })
		).rejects.toBeInstanceOf(BuildsmithError);
	});

	it('refuses a driver directory that does not exist', async () => {
		const worker = join(root, 'worker');
		workerWithLock(worker);
		mkdirSync(join(worker, 'drupal-src'), { recursive: true });
		writeFileSync(join(worker, 'drupal-src', 'composer.json'), '{}');
		mkdirSync(join(root, 'drupflare'));
		await expect(
			bakeRuntime(worker, {
				cms: 'drupal',
				drivers: { drupflare: join(root, 'drupflare'), rom: join(root, 'absent') }
			})
		).rejects.toBeInstanceOf(BuildsmithError);
	});

	it('refuses an anachron mode that is not auto, on or off', async () => {
		const worker = join(root, 'worker');
		mkdirSync(worker);
		await expect(
			bakeRuntime(worker, { cms: 'drupal', anachron: 'maybe' as 'auto' })
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});

	it('refuses skipModules outside Drupal and extensions outside Joomla', async () => {
		const worker = join(root, 'worker');
		mkdirSync(worker);
		await expect(
			bakeRuntime(worker, { cms: 'joomla', skipModules: ['media'] })
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
		await expect(
			bakeRuntime(worker, {
				cms: 'drupal',
				extensions: [{ kind: 'directory', files: [] }]
			})
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});

	it('names composer.lock when WordPress or Joomla has no tree to fetch', async () => {
		const worker = join(root, 'worker');
		mkdirSync(worker);
		await expect(bakeRuntime(worker, { cms: 'wordpress' })).rejects.toThrow(/composer\.lock/);
		await expect(bakeRuntime(worker, { cms: 'joomla' })).rejects.toThrow(/composer\.lock/);
	});
});

describe('resolveDrivers', () => {
	it('uses the directories beside the worker and an explicit one first', async () => {
		const worker = join(root, 'worker');
		workerWithLock(worker);
		mkdirSync(join(root, 'rom'));
		mkdirSync(join(root, 'stream-http'));
		mkdirSync(join(root, 'explicit'));
		const host = createNodeHost({ root: join(root, 'store') });
		const dirs = await resolveDrivers(
			worker,
			host,
			join(root, 'cache'),
			{ drupflare: join(root, 'explicit') },
			() => {}
		);
		expect(dirs.drupflare).toBe(join(root, 'explicit'));
		expect(dirs.rom).toBe(join(root, 'rom'));
		expect(dirs.streamHttp).toBe(join(root, 'stream-http'));
	});

	it('takes the tip of master for a repository with no checkout beside the worker', async () => {
		const worker = join(root, 'worker');
		workerWithLock(worker);
		mkdirSync(join(root, 'stream-http'));
		const asked: string[] = [];
		const host = createNodeHost({ root: join(root, 'store') });
		const dirs = await resolveDrivers(
			worker,
			host,
			join(root, 'cache'),
			{},
			() => {},
			async (spec) => {
				asked.push(spec);
				return { dir: join(root, spec.split('/')[1]!.split('#')[0]!), reused: false };
			}
		);
		// the lock names a release, and the worker's own build ignores it
		expect(asked).toEqual(['drupflare/drupflare#master', 'drupflare/rom#master']);
		expect(dirs.rom).toBe(join(root, 'rom'));
		expect(dirs.streamHttp).toBe(join(root, 'stream-http'));
	});
});
