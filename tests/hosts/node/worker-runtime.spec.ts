import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	bakeEach,
	hydrateWorkerRuntime,
	namedDrivers,
	workerArgs,
	writeGeneratedSources
} from '../../../src/hosts/node/worker-runtime';

const dirs: string[] = [];

afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function checkout(files: Record<string, string> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), 'worker-runtime-'));
	dirs.push(dir);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	return dir;
}
const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8');

describe('bakeEach', () => {
	it('waits for the slow bake before reporting every failure', async () => {
		let slow = false;
		const run = bakeEach([
			Promise.reject(new Error('joomla')),
			new Promise<void>((done) =>
				setTimeout(() => {
					slow = true;
					done();
				}, 5)
			),
			Promise.reject(new Error('drupal'))
		]);

		await expect(run).rejects.toThrow('joomla; drupal');
		expect(slow).toBe(true);
	});
});

describe('namedDrivers', () => {
	it('reads the checkouts CI names, taking the stream-http src folder back to its root', () => {
		expect(
			namedDrivers({
				DRUPFLARE_SRC: '.siblings/drupflare',
				STREAM_HTTP_SRC: 'x/stream-http/src'
			})
		).toEqual({ drupflare: '.siblings/drupflare', streamHttp: 'x/stream-http' });
		expect(namedDrivers({})).toEqual({});
	});
});

describe('workerArgs', () => {
	it('reads the flags a worker entry script takes', () => {
		expect(workerArgs(['--cms=drupal,joomla', '--no-boot', '--from-source'])).toMatchObject({
			cms: ['drupal', 'joomla'],
			boot: false,
			fromSource: true
		});
		expect(workerArgs(['--dev']).dev).toBe(true);
		expect(workerArgs(['--dev=next']).dev).toBe('next');
		expect(workerArgs(['--tag=v1.2.0']).tag).toBe('v1.2.0');
		expect(workerArgs([]).cms).toBeUndefined();
	});

	it('refuses a CMS it does not know', () => {
		expect(() => workerArgs(['--cms=typo3'])).toThrow('--cms takes');
	});
});

describe('writeGeneratedSources', () => {
	it('derives the digests and pins from the assets, with empty values for an absent CMS', () => {
		const dir = checkout({
			'assets/driver.json': '{}',
			'assets/drupal-pf/core.pf.bin': 'pack'
		});
		writeGeneratedSources(dir);
		const digest = /DRIVER_DIGEST = '([0-9a-f]+)'/.exec(
			read(dir, 'src/ops/driver-digest.ts')
		)?.[1];
		expect(digest).toBeTruthy();
		expect(read(dir, 'src/ops/container-digest.ts')).toContain(`= '${digest}';`);
		expect(read(dir, 'src/ops/generated/core-pack.ts')).toContain('CORE_PACK_LENGTH = 4;');
		expect(read(dir, 'src/ops/generated/core-pack.ts')).toContain('WORDPRESS_PACK_LENGTH = 0;');
		expect(read(dir, 'src/joomla/driver-digest.ts')).toContain("DRIVER_DIGEST = '';");
		expect(existsSync(join(dir, 'src/wordpress/generated/layout.ts'))).toBe(true);
	});

	it('keeps a layout a bake already wrote', () => {
		const dir = checkout({ 'src/wordpress/generated/layout.ts': 'from a bake\n' });
		writeGeneratedSources(dir);
		expect(read(dir, 'src/wordpress/generated/layout.ts')).toBe('from a bake\n');
	});
});

describe('hydrateWorkerRuntime', () => {
	it('does nothing inside a build that is already running', async () => {
		vi.stubEnv('DRUPFLARE_HYDRATING', '1');
		const log = vi.fn();
		await hydrateWorkerRuntime(checkout(), { log });
		expect(log.mock.calls[0]![0]).toContain('already producing');
	});

	const built = (cms: string): Record<string, string> => ({
		[`assets/${cms}/driver.json`]: '{}',
		[`assets/${cms}/pf/core.pf.json`]: '{}',
		[`assets/${cms}/pf/core.pf.bin`]: 'p',
		[`assets/${cms}/sql/manifest.json`]: '{}',
		'.interp/php8.5.unified.wasm': 'w'
	});

	it('leaves a complete WordPress or Joomla checkout alone', async () => {
		vi.stubEnv('DRUPFLARE_HYDRATING', '');
		for (const cms of ['wordpress', 'joomla'] as const) {
			for (const options of [{}, { cms: [cms] }]) {
				const log = vi.fn();
				await hydrateWorkerRuntime(checkout(built(cms)), { ...options, log });
				expect(log.mock.calls.at(-1)![0]).toContain('already hydrated');
			}
		}
	});

	it.each([
		['laravel', 'laravel/pf'],
		['symfony', 'symfony/app']
	] as const)('leaves a complete %s checkout alone', async (cms, prefix) => {
		vi.stubEnv('DRUPFLARE_HYDRATING', '');
		const log = vi.fn();
		const dir = checkout({
			[`assets/${prefix}/core.pf.json`]: '{}',
			[`assets/${prefix}/core.pf.bin`]: 'p'
		});
		await hydrateWorkerRuntime(dir, { cms: [cms], log });
		expect(log.mock.calls.at(-1)![0]).toContain('already hydrated');
	});

	it('hydrates a named CMS when only another one is built', async () => {
		vi.stubEnv('DRUPFLARE_HYDRATING', '');
		const dir = checkout({ ...built('joomla'), 'package.json': '{"version":"1.0.0"}' });
		// the missing payload shows it went past the complete-checkout return
		await expect(
			hydrateWorkerRuntime(dir, { cms: ['drupal'], from: join(dir, 'missing.tar.gz') })
		).rejects.toThrow('ENOENT');
	});

	it('refuses options that contradict each other', async () => {
		await expect(
			hydrateWorkerRuntime(checkout(), { fromSource: true, payloadOnly: true })
		).rejects.toThrow('opposites');
		await expect(hydrateWorkerRuntime(checkout(), { dev: true, tag: 'v1' })).rejects.toThrow(
			'branch'
		);
	});
});
