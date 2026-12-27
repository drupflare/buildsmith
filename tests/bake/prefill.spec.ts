import { describe, expect, it } from 'vitest';
import { liftPages, migrateSite, prefillJson, prefillPaths } from '../../src/bake/prefill';

const json = (body: unknown): Response => Response.json(body);

describe('prefillPaths', () => {
	it('returns the declared paths in order', () => {
		expect(prefillPaths('paths:\n  - /\n  - /user/login\n')).toEqual(['/', '/user/login']);
	});

	it('refuses a file with no paths', () => {
		expect(() => prefillPaths('paths: []\n')).toThrow('declares no paths');
	});

	it('refuses an entry that is not a path', () => {
		expect(() => prefillPaths('paths:\n  - user/login\n')).toThrow('user/login');
	});
});

describe('migrateSite', () => {
	it('runs passes until done, with prefill off on every one', async () => {
		const urls: string[] = [];
		const replies = [json({ done: false }), json({ done: true, prefilled: 0 })];
		const passes = await migrateSite('http://w', 'bake', async (url) => {
			urls.push(url);
			return replies.shift() ?? json({ done: true });
		});
		expect(passes).toBe(2);
		expect(urls.every((u) => u.includes('prefill=0') && u.includes('site=bake'))).toBe(true);
	});

	it('refuses a pass that prefilled the table anyway', async () => {
		await expect(
			migrateSite('http://w', 'bake', async () => json({ done: true, prefilled: 3 }))
		).rejects.toThrow('prefilled 3 page(s)');
	});

	it('refuses a reply that is not JSON', async () => {
		await expect(
			migrateSite(
				'http://w',
				'bake',
				async () => new Response('owner token required', { status: 401 })
			)
		).rejects.toThrow('no JSON (HTTP 401)');
	});

	it('gives up after the pass limit', async () => {
		await expect(
			migrateSite('http://w', 'bake', async () => json({ done: false }), 2)
		).rejects.toThrow('did not finish in 2 passes');
	});
});

describe('liftPages', () => {
	it('records the rendered page and retries a 202 while the object warms', async () => {
		let waits = 0;
		let calls = 0;
		const html = `<html>${'x'.repeat(300)}</html>`;
		const pages = await liftPages(
			'http://w',
			'bake',
			['/'],
			async () => {
				calls++;
				if (calls === 1) return new Response('warming', { status: 202 });
				return new Response(html, {
					headers: { 'content-type': 'text/html; charset=utf-8', 'x-cfw-render-ms': '7' }
				});
			},
			async () => {
				waits++;
			}
		);
		expect(waits).toBe(1);
		expect(pages['/']).toEqual({
			status: 200,
			contentType: 'text/html; charset=utf-8',
			html,
			renderMs: 7
		});
	});

	it('refuses a path that never renders', async () => {
		await expect(
			liftPages(
				'http://w',
				'bake',
				['/'],
				async () => new Response('warming', { status: 202 }),
				async () => {}
			)
		).rejects.toThrow('never returned a rendered 200');
	});
});

describe('prefillJson', () => {
	it('keeps the paths in the order they were lifted', () => {
		const page = { status: 200, contentType: 'text/html', html: 'h', renderMs: 1 };
		const text = prefillJson({ '/user/login': page, '/': page });
		expect(Object.keys(JSON.parse(text))).toEqual(['/user/login', '/']);
	});
});
