import { describe, expect, it } from 'vitest';
import { fetchSpool, spoolPaths, spoolVersion, staleSpoolVersions } from '../../src/bake/spool';

describe('spool', () => {
	it('reads the library version from its package.json', () => {
		expect(spoolVersion('{"name":"@drupflare/spool","version":"1.0.0"}')).toBe('1.0.0');
	});

	it('names the worker script and the page scripts of one version', () => {
		expect(spoolPaths('1.0.0')).toEqual([
			'/spool-sw.js',
			'/.spool/1.0.0/client.js',
			'/.spool/1.0.0/navigate.js'
		]);
	});

	it('encodes the version in the directory name', () => {
		expect(spoolPaths('1.0.0+b')[1]).toBe('/.spool/1.0.0%2Bb/client.js');
	});

	it('marks every version directory but the installed one as stale', () => {
		expect(staleSpoolVersions(['0.9.0', '1.0.0'], '1.0.0')).toEqual(['0.9.0']);
	});

	it('fetches each path from the origin and keeps its bytes', async () => {
		const seen: string[] = [];
		const files = await fetchSpool('http://w', spoolPaths('1.0.0'), async (url) => {
			seen.push(url);
			return new Response(`bytes of ${new URL(url).pathname}`);
		});
		expect(seen).toEqual([
			'http://w/spool-sw.js',
			'http://w/.spool/1.0.0/client.js',
			'http://w/.spool/1.0.0/navigate.js'
		]);
		expect(new TextDecoder().decode(files.get('/.spool/1.0.0/client.js'))).toBe(
			'bytes of /.spool/1.0.0/client.js'
		);
	});

	it('refuses a path the worker does not answer with 200', async () => {
		await expect(
			fetchSpool(
				'http://w',
				['/spool-sw.js'],
				async () => new Response('no', { status: 404 })
			)
		).rejects.toThrow('/spool-sw.js with 404');
	});
});
