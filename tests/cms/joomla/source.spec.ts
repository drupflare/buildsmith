import { describe, expect, it } from 'vitest';
import { JOOMLA_RELEASES } from '../../../src/cms/joomla/releases';
import { joomlaReleaseAt, joomlaVersionsOf } from '../../../src/cms/joomla/source';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import { createMemoryHost } from '../../../src/hosts/memory';

const DIGEST = 'a'.repeat(64);

/** A host whose fetch answers with `respond` and records each URL it is asked for. */
function fakeHost(respond: (url: string) => Response) {
	const calls: string[] = [];
	const host = createMemoryHost({
		fetch: async (input) => {
			const url = String(input);
			calls.push(url);
			return respond(url);
		}
	});
	return { host, calls, meter: new BudgetMeter(defaultBudget()) };
}

describe('joomla source', () => {
	it('reads the pinned majors from composer.json extra', () => {
		const composer = { extra: { buildsmith: { joomla: { '6': '6.2.1', '5': '5.4.12' } } } };
		expect(joomlaVersionsOf(composer)).toEqual({ 6: '6.2.1', 5: '5.4.12' });
	});

	it('reads no majors when composer.json names none', () => {
		expect(joomlaVersionsOf({})).toEqual({});
	});

	it('refuses a major Buildsmith does not know', () => {
		const composer = { extra: { buildsmith: { joomla: { '7': '7.0.0' } } } };
		expect(() => joomlaVersionsOf(composer)).toThrow(/Joomla 7/);
	});

	it('refuses a version that is not x.y.z', () => {
		const composer = { extra: { buildsmith: { joomla: { '6': 'latest' } } } };
		expect(() => joomlaVersionsOf(composer)).toThrow(/latest/);
	});

	it('answers a pinned version from the built-in table without a request', async () => {
		const { host, calls, meter } = fakeHost(() => new Response('', { status: 500 }));
		const release = await joomlaReleaseAt(6, JOOMLA_RELEASES[6].version, { host, meter });
		expect(release).toEqual(JOOMLA_RELEASES[6]);
		expect(calls).toEqual([]);
	});

	it('reads the digest of another release from its GitHub asset', async () => {
		const { host, calls, meter } = fakeHost(() =>
			Response.json({
				assets: [
					{
						name: 'Joomla_6.2.1-Stable-Full_Package.zip',
						digest: `sha256:${'b'.repeat(64)}`
					},
					{ name: 'Joomla_6.2.1-Stable-Full_Package.tar.gz', digest: `sha256:${DIGEST}` }
				]
			})
		);
		const release = await joomlaReleaseAt(6, '6.2.1', { host, meter });
		expect(release).toEqual({
			major: 6,
			version: '6.2.1',
			format: 'tar.gz',
			url: 'https://github.com/joomla/joomla-cms/releases/download/6.2.1/Joomla_6.2.1-Stable-Full_Package.tar.gz',
			sha256: DIGEST
		});
		expect(calls).toEqual([
			'https://api.github.com/repos/joomla/joomla-cms/releases/tags/6.2.1'
		]);
	});

	it('uses the zip asset for Joomla 5', async () => {
		const { host, meter } = fakeHost(() =>
			Response.json({
				assets: [
					{ name: 'Joomla_5.4.13-Stable-Full_Package.zip', digest: `sha256:${DIGEST}` }
				]
			})
		);
		const release = await joomlaReleaseAt(5, '5.4.13', { host, meter });
		expect(release.format).toBe('zip');
		expect(release.url).toMatch(/Full_Package\.zip$/);
	});

	it('refuses an asset GitHub gives no sha256 for', async () => {
		const { host, meter } = fakeHost(() =>
			Response.json({
				assets: [{ name: 'Joomla_6.2.1-Stable-Full_Package.tar.gz', digest: null }]
			})
		);
		await expect(joomlaReleaseAt(6, '6.2.1', { host, meter })).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
	});

	it('refuses a release GitHub does not publish', async () => {
		const { host, meter } = fakeHost(() => new Response('{}', { status: 404 }));
		await expect(joomlaReleaseAt(6, '6.9.9', { host, meter })).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});
});
