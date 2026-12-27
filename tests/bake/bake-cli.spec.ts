import { describe, expect, it } from 'vitest';
import { parseBakeArgs } from '../../scripts/bake';

describe('parseBakeArgs', () => {
	it('leaves unset paths to bakeRuntime', () => {
		const args = parseBakeArgs(['--cms', 'drupal', '--worker', '/rig/run']);
		expect(args).toMatchObject({
			cms: 'drupal',
			worker: '/rig/run',
			src: undefined,
			cache: undefined,
			out: undefined,
			drivers: {},
			cpus: 'unset'
		});
	});

	it('collects every --module and leaves the list empty by default', () => {
		expect(parseBakeArgs(['--cms', 'drupal', '--worker', 'w']).modules).toEqual([]);
		const args = parseBakeArgs([
			'--cms',
			'drupal',
			'--worker',
			'w',
			'--module',
			'my_blog',
			'--module',
			'my_forms'
		]);
		expect(args.modules).toEqual(['my_blog', 'my_forms']);
	});

	it('passes an install profile through and leaves it unset by default', () => {
		expect(parseBakeArgs(['--cms', 'drupal', '--worker', 'w']).profile).toBeUndefined();
		const args = parseBakeArgs(['--cms', 'drupal', '--worker', 'w', '--profile', 'thunder']);
		expect(args.profile).toBe('thunder');
	});

	it('keeps explicit paths, the driver directories and the cpu label', () => {
		const args = parseBakeArgs([
			'--cms',
			'wordpress',
			'--worker',
			'/rig/run',
			'--src',
			'/rig/wp',
			'--cache',
			'/rig/c',
			'--out',
			'/rig/row.json',
			'--stream-http',
			'/rig/sh',
			'--cpus',
			'12'
		]);
		expect(args).toMatchObject({
			src: '/rig/wp',
			cache: '/rig/c',
			out: '/rig/row.json',
			drivers: { streamHttp: '/rig/sh' },
			cpus: '12'
		});
	});

	it('passes git specs through and collects every --dep', () => {
		const args = parseBakeArgs([
			'--cms',
			'drupal',
			'--worker',
			'drupflare/worker#v1.0.5',
			'--drupflare',
			'master',
			'--dep',
			'@drupflare/cartridge=drupflare/cartridge#abc1234',
			'--dep',
			'left-pad=https://git.example.test/a/left-pad.git#v2'
		]);
		expect(args).toMatchObject({
			worker: 'drupflare/worker#v1.0.5',
			drivers: { drupflare: 'master' },
			deps: [
				{ name: '@drupflare/cartridge', spec: 'drupflare/cartridge#abc1234' },
				{ name: 'left-pad', spec: 'https://git.example.test/a/left-pad.git#v2' }
			]
		});
		expect(() =>
			parseBakeArgs(['--cms', 'drupal', '--worker', 'x', '--dep', 'nospec'])
		).toThrow('--dep <npm name>=<spec>');
	});

	it('boots by default and takes --no-boot without a value', () => {
		const base = ['--cms', 'drupal', '--worker', '/w'];
		expect(parseBakeArgs(base).boot).toBe(true);
		const skipped = parseBakeArgs([...base, '--no-boot', '--cpus', '4']);
		expect(skipped.boot).toBe(false);
		expect(skipped.cpus).toBe('4');
	});

	it('refuses a missing cms, a missing worker, an unknown flag and a flag without a value', () => {
		expect(() => parseBakeArgs(['--worker', '/w'])).toThrow('--cms');
		expect(() => parseBakeArgs(['--cms', 'drupal'])).toThrow('--worker');
		expect(() => parseBakeArgs(['--cms', 'drupal', '--worker', '/w', '--bogus', 'x'])).toThrow(
			'unknown argument --bogus'
		);
		expect(() => parseBakeArgs(['--cms', 'drupal', '--worker', '--cache'])).toThrow(
			'pass a value after --worker'
		);
	});
});
