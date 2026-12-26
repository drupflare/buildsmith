import { describe, expect, it } from 'vitest';
import {
	DRUPAL_ADVISORIES,
	PACKAGIST_ADVISORIES,
	packagistAdvisories
} from '../../src/composer/advisories';
import type { Host } from '../../src/core/types';

const LOCK = JSON.stringify({
	'content-hash': 'fixture',
	packages: [
		{ name: 'vendor/old', version: '1.2.0' },
		{ name: 'vendor/new', version: '3.0.0' }
	],
	'packages-dev': [{ name: 'vendor/dev', version: '0.9.0' }]
});

function fakeHost(body: unknown, status = 200) {
	const urls: string[] = [];
	const host = {
		fetch: async (url: string) => {
			urls.push(url);
			return new Response(JSON.stringify(body), {
				status,
				headers: { 'content-type': 'application/json' }
			});
		}
	} as unknown as Pick<Host, 'fetch'>;
	return { host, urls };
}

const ADVISORIES = {
	advisories: {
		'vendor/old': [
			{
				advisoryId: 'PKSA-1',
				title: 'Cross-site scripting',
				link: 'https://example.test/PKSA-1',
				cve: 'CVE-2026-0001',
				severity: 'high',
				affectedVersions: '>=1.0,<1.5'
			},
			{ advisoryId: 'PKSA-2', affectedVersions: '>=2.0' }
		]
	}
};

describe('packagistAdvisories', () => {
	it('lists the advisories whose constraint covers the locked version and skips the rest', async () => {
		const { host } = fakeHost(ADVISORIES);
		const report = await packagistAdvisories(LOCK, host);
		expect(report).toEqual({
			advisories: [
				{
					id: 'PKSA-1',
					package: 'vendor/old',
					version: '1.2.0',
					title: 'Cross-site scripting',
					link: 'https://example.test/PKSA-1',
					cve: 'CVE-2026-0001',
					severity: 'high'
				}
			]
		});
	});

	it('asks for every locked package, dev packages included', async () => {
		const { host, urls } = fakeHost({ advisories: {} });
		await packagistAdvisories(LOCK, host);
		expect(urls[0]!.startsWith(PACKAGIST_ADVISORIES)).toBe(true);
		expect(urls[0]).toContain('packages[]=vendor%2Fold');
		expect(urls[0]).toContain('packages[]=vendor%2Fdev');
	});

	it('asks drupal.org about drupal packages only', async () => {
		const lock = JSON.stringify({
			'content-hash': 'fixture',
			packages: [
				{ name: 'drupal/webform', version: '5.0.0' },
				{ name: 'vendor/old', version: '1.2.0' }
			]
		});
		const { host, urls } = fakeHost({
			advisories: {
				'drupal/webform': [{ advisoryId: 'SA-CONTRIB-1', affectedVersions: '<5.11.0' }]
			}
		});
		const report = await packagistAdvisories(lock, host);
		const drupal = urls.filter((url) => url.startsWith(DRUPAL_ADVISORIES));
		expect(drupal).toHaveLength(1);
		expect(drupal[0]).not.toContain('vendor');
		// the same advisory from both feeds is listed once
		expect(report?.advisories.map((a) => a.id)).toEqual(['SA-CONTRIB-1']);
	});

	it('keeps an advisory whose constraint does not parse, since it cannot be ruled out', async () => {
		const { host } = fakeHost({
			advisories: {
				'vendor/new': [{ advisoryId: 'PKSA-3', affectedVersions: 'not a constraint' }]
			}
		});
		const report = await packagistAdvisories(LOCK, host);
		expect(report?.advisories.map((a) => a.id)).toEqual(['PKSA-3']);
	});

	it('returns null when the feed is not read, which is not the same as no advisories', async () => {
		const failing = fakeHost({}, 500);
		expect(await packagistAdvisories(LOCK, failing.host)).toBeNull();
		const unreachable = {
			fetch: async () => {
				throw new Error('offline');
			}
		} as unknown as Pick<Host, 'fetch'>;
		expect(await packagistAdvisories(LOCK, unreachable)).toBeNull();
	});
});
