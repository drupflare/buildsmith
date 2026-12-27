import { describe, expect, it } from 'vitest';
import { parsePackageList } from '../../scripts/joomla-package-list';

const SHA = 'a'.repeat(64);

describe('parsePackageList', () => {
	it('reads a pinned release and a checkout with its package root', () => {
		const items = parsePackageList(
			JSON.stringify([
				{ name: 'helix', url: 'https://example.test/h.zip', sha256: SHA, version: 'H 2' },
				{ name: 'phoca', path: '/rig/full/phoca', root: 'admin' }
			])
		);
		expect(items).toEqual([
			{
				ok: true,
				entry: {
					name: 'helix',
					url: 'https://example.test/h.zip',
					sha256: SHA,
					version: 'H 2'
				}
			},
			{ ok: true, entry: { name: 'phoca', path: '/rig/full/phoca', root: 'admin' } }
		]);
	});

	it('takes the packages to install first, and refuses a name the list does not hold', () => {
		const items = parsePackageList(
			JSON.stringify([
				{ name: 'gantry5', path: '/rig/gantry5' },
				{ name: 'helium', path: '/rig/helium', after: ['gantry5'] },
				{ name: 'orphan', path: '/rig/orphan', after: ['absent'] },
				{ name: 'loop', path: '/rig/loop', after: ['loop'] }
			])
		);
		expect(items[1]).toMatchObject({ ok: true, entry: { after: ['gantry5'] } });
		expect(items.slice(2)).toEqual([
			{ ok: false, name: 'orphan', error: 'after names absent, which is not another entry' },
			{ ok: false, name: 'loop', error: 'after names loop, which is not another entry' }
		]);
	});

	it('reports a bad entry as its own row and keeps the others', () => {
		const items = parsePackageList(
			JSON.stringify([
				{ name: 'no-hash', url: 'https://example.test/a.zip' },
				{ name: 'good', path: '/rig/full/good' },
				{ name: 'both', url: 'https://example.test/b.zip', sha256: SHA, path: '/x' },
				{ name: 'neither' },
				{ path: '/rig/full/unnamed' },
				{ name: 'good', path: '/rig/full/again' },
				'not an object'
			])
		);
		expect(items.map((i) => (i.ok ? `ok ${i.entry.name}` : `bad ${i.name}`))).toEqual([
			'bad no-hash',
			'ok good',
			'bad both',
			'bad neither',
			'bad #4',
			'bad good',
			'bad #6'
		]);
		for (const item of items) {
			if (!item.ok) expect(item.error.length).toBeGreaterThan(0);
		}
	});

	it('rejects a root without a path and a sha256 without a url', () => {
		const items = parsePackageList(
			JSON.stringify([
				{ name: 'rooted', url: 'https://example.test/c.zip', sha256: SHA, root: 'src' },
				{ name: 'hashed', path: '/rig/x', sha256: SHA }
			])
		);
		expect(items.every((i) => !i.ok)).toBe(true);
	});

	it('throws on a list that is not a JSON array', () => {
		expect(() => parsePackageList('{"name":"x"}')).toThrow(/JSON array/);
	});
});
