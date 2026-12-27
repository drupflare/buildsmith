import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { configDigest, settingsDigest, type ConfigRow } from '../../../src/bake/image';
import {
	bakeBooted,
	captureVariant,
	postFirstrun,
	stopGroup,
	type BootSeam
} from '../../../src/hosts/node/bake-booted';

const enc = new TextEncoder();
const WASM = 'wasm-bytes';
const TREE = '{"tree":1}';
const WORDPRESS_CONFIG = settingsDigest({ prefix: 'wp_', installed: true, constants: [] });
const dirs: string[] = [];

afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** a hydrated worker in miniature: the spool library, the prefill list, an interpreter and a pack */
function fixtureWorker(blob = false): { worker: string; digest: string } {
	const worker = mkdtempSync(join(tmpdir(), 'bake-booted-spec-'));
	dirs.push(worker);
	const put = (path: string, text: string) => {
		mkdirSync(join(worker, path, '..'), { recursive: true });
		writeFileSync(join(worker, path), text);
	};
	put(
		'node_modules/@drupflare/spool/package.json',
		'{"name":"@drupflare/spool","version":"1.0.0"}'
	);
	put('config/prefill.yml', 'paths:\n  - /\n  - /user/login\n');
	put('.interp/php8.5.unified.wasm', WASM);
	put('assets/wordpress/pf/core.pf.json', TREE);
	put('assets/.spool/0.9.0/client.js', 'stale');
	const config = [
		['system', 'site', '{}'],
		['system', 'theme', 'olivero']
	];
	put('assets/drupal-sql/manifest.json', JSON.stringify({ chunks: [{ file: '0000.json' }] }));
	put(
		'assets/drupal-sql/0000.json',
		JSON.stringify({
			i: 0,
			statements: [
				{ s: 'CREATE TABLE config (collection TEXT, name TEXT, data TEXT)', p: [] },
				...config.map(([collection, name, data]) => ({
					s: 'INSERT INTO config VALUES (?, ?, ?)',
					p: [
						collection,
						name,
						blob ? { $b64: Buffer.from(data).toString('base64') } : data
					]
				}))
			]
		})
	);
	// the tracked database is older than the chunks; the digest must not read it
	mkdirSync(join(worker, 'assets/drupal'), { recursive: true });
	const db = new DatabaseSync(join(worker, 'assets/drupal/site.sqlite'));
	db.exec(
		'CREATE TABLE config (collection TEXT, name TEXT, data TEXT);' +
			"INSERT INTO config VALUES ('system', 'stale', 'old');"
	);
	db.close();
	const rows = config.map(([collection, name, data]) => ({ collection, name, data }));
	return { worker, digest: configDigest(rows as ConfigRow[]) };
}

/**
 * A worker that answers the routes the bake calls. Each boot names its vars, so a spec can count
 * the processes a bake starts.
 */
function fakeSeam(calls: string[], opts: { digest: string; pagedFails?: boolean }): BootSeam {
	const fetch = async (url: string) => {
		const u = new URL(url);
		const q = u.searchParams;
		calls.push(`${u.pathname}${u.search}`);
		if (u.pathname === '/migrate') return Response.json({ done: true, prefilled: 0 });
		if (u.pathname === '/firstrun') return Response.json({ ok: true });
		if (u.pathname === '/heap') {
			const op = q.get('op');
			if (op === 'pagedimage' && opts.pagedFails)
				return new Response('broke', { status: 500 });
			if (q.has('file')) return new Response(enc.encode(`${q.get('file')} bytes`));
			const paged = op === 'pagedimage';
			const config = q.get('scope') === 'reset' ? 'reset' : opts.digest;
			return Response.json({
				index: {
					version: 2,
					pageBytes: 65_536,
					byteLength: 65_536,
					context: paged ? 'paged' : `generation=g|driver=d|config=${config}|settings=s`,
					chunks: [{ file: paged ? 'chunk-0.bin' : 'c000.bin', pages: [0], hashes: [1] }],
					streams: [],
					handles: [{ id: 1, name: 'h' }]
				},
				rendered: [{ path: '/', filled: 'yes' }]
			});
		}
		if (u.pathname === '/serve') {
			return new Response(`<html>${'x'.repeat(300)}</html>`, {
				headers: { 'content-type': 'text/html; charset=utf-8', 'x-cfw-render-ms': '4' }
			});
		}
		if (u.pathname === '/spool-sw.js' || u.pathname.startsWith('/.spool/')) {
			return new Response(`// ${u.pathname}`);
		}
		return new Response('missing', { status: 404 });
	};
	const boot = async <T>(
		_state: string,
		vars: readonly string[],
		run: (b: string) => Promise<T>
	) => {
		calls.push(`boot ${vars.join(',')}`);
		return run('http://fake.test');
	};
	return { boot, fetch };
}

describe('bakeBooted', () => {
	it('bakes the drupal artifacts, each from its own boot', async () => {
		const { worker, digest } = fixtureWorker();
		const calls: string[] = [];
		const result = await bakeBooted(worker, {
			cms: 'drupal',
			seam: fakeSeam(calls, { digest }),
			log: () => {}
		});
		expect(result.skipped).toEqual([]);
		expect(result.boots).toBe(8);
		expect(calls.filter((c) => c.startsWith('boot')).length).toBe(8);
		const assets = join(worker, 'assets');
		expect(Object.keys(JSON.parse(readFileSync(join(assets, 'prefill.json'), 'utf8')))).toEqual(
			['/', '/user/login']
		);
		expect(existsSync(join(assets, '.spool/1.0.0/navigate.js'))).toBe(true);
		expect(existsSync(join(assets, '.spool/0.9.0'))).toBe(false);
		expect(existsSync(join(assets, 'bootimage/paged/chunk-0.bin'))).toBe(true);
	});

	it('keys the pack image to the interpreter and the claimed image to a reset config', async () => {
		const { worker, digest } = fixtureWorker();
		await bakeBooted(worker, {
			cms: 'drupal',
			seam: fakeSeam([], { digest }),
			log: () => {}
		});
		const interpreter = createHash('sha256').update(WASM).digest('hex');
		const pack = JSON.parse(
			readFileSync(join(worker, 'assets/bootimage/pack/index.json'), 'utf8')
		);
		const claimed = JSON.parse(
			readFileSync(join(worker, 'assets/bootimage/claimed/index.json'), 'utf8')
		);
		expect(pack.interpreter).toBe(interpreter);
		expect(claimed.context).toContain('config=reset');
	});

	it('reads blob parameters in the chunks as bytes', async () => {
		const { worker, digest } = fixtureWorker(true);
		await expect(
			bakeBooted(worker, {
				cms: 'drupal',
				seam: fakeSeam([], { digest }),
				log: () => {}
			})
		).resolves.toMatchObject({ skipped: [] });
	});

	it('refuses a pack image whose config is not the pack database', async () => {
		const { worker } = fixtureWorker();
		await expect(
			bakeBooted(worker, {
				cms: 'drupal',
				seam: fakeSeam([], { digest: '0'.repeat(32) }),
				log: () => {}
			})
		).rejects.toThrow("the migration chunks' is");
	});

	it('records a failed paged image as skipped and bakes the rest', async () => {
		const { worker, digest } = fixtureWorker();
		const result = await bakeBooted(worker, {
			cms: 'drupal',
			seam: fakeSeam([], { digest, pagedFails: true }),
			log: () => {}
		});
		expect(result.skipped.map((s) => s.artifact)).toEqual(['bootimage/paged']);
		expect(existsSync(join(worker, 'assets/prefill.json'))).toBe(true);
	});

	it('writes only the spool files for a CMS that has no boot image', async () => {
		const { worker, digest } = fixtureWorker();
		const calls: string[] = [];
		const result = await bakeBooted(worker, {
			cms: 'joomla',
			seam: fakeSeam(calls, { digest }),
			log: () => {}
		});
		expect(result.boots).toBe(1);
		expect(result.written.sort()).toEqual([
			'.spool/1.0.0/client.js',
			'.spool/1.0.0/navigate.js',
			'spool-sw.js'
		]);
		expect(existsSync(join(worker, 'assets/prefill.json'))).toBe(false);
	});

	it('bakes the WordPress image from a WordPress boot, keyed to its config and tree', async () => {
		const { worker } = fixtureWorker();
		const calls: string[] = [];
		const result = await bakeBooted(worker, {
			cms: 'wordpress',
			seam: fakeSeam(calls, { digest: WORDPRESS_CONFIG }),
			log: () => {}
		});
		expect(result.boots).toBe(3);
		expect(calls.filter((c) => c.includes('CMS:wordpress')).length).toBe(2);
		expect(result.written).toContain('bootimage/wordpress/index.json');
		expect(result.written).toContain('bootimage/wordpress/c000.bin');
		expect(result.owned).toContainEqual({ path: 'assets/bootimage', dir: true });
		expect(result.skipped).toEqual([]);
		const index = JSON.parse(
			readFileSync(join(worker, 'assets/bootimage/wordpress/index.json'), 'utf8')
		);
		expect(index.interpreter).toBe(createHash('sha256').update(WASM).digest('hex'));
		expect(index.tree).toBe(createHash('sha256').update(TREE).digest('hex').slice(0, 32));
	});

	it('refuses a WordPress image whose config is not the WordPress config', async () => {
		const { worker } = fixtureWorker();
		await expect(
			bakeBooted(worker, {
				cms: 'wordpress',
				seam: fakeSeam([], { digest: '0'.repeat(32) }),
				log: () => {}
			})
		).rejects.toThrow('WordPress config is not');
	});
});

describe('postFirstrun', () => {
	const pace = { timeoutMs: 20, retryMs: 1 };
	const headers = { Host: 'site.localhost' };

	/** a claim that answers each call with the next step: a hang, a 503 after a delay, or a 200 */
	function claimSteps(steps: ('hang' | 'busy' | 'ok')[]) {
		const calls: number[] = [];
		const fetch = (_url: string, init?: RequestInit) => {
			calls.push(calls.length);
			const step = steps[calls.length - 1] ?? 'ok';
			if (step === 'hang') {
				return new Promise<Response>((_, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
				});
			}
			if (step === 'busy') {
				return new Promise<Response>((resolve) =>
					setTimeout(() => resolve(new Response('rebuilding', { status: 503 })), 5)
				);
			}
			return Promise.resolve(Response.json({ ok: true }));
		};
		return { calls, fetch };
	}

	it('retries a claim whose answer outlasts the per-request timeout', async () => {
		const claim = claimSteps(['hang', 'ok']);
		await postFirstrun('http://x', headers, claim.fetch, { siteName: 'Baked Site' }, pace);
		expect(claim.calls.length).toBe(2);
	});

	it('retries a 503 rebuild that answers after the request has started', async () => {
		const claim = claimSteps(['busy', 'busy', 'ok']);
		await postFirstrun('http://x', headers, claim.fetch, { siteName: 'Baked Site' }, pace);
		expect(claim.calls.length).toBe(3);
	});

	it('waits out a claim that answers while the site is still migrating', async () => {
		let calls = 0;
		await postFirstrun(
			'http://x',
			headers,
			async () =>
				calls++
					? Response.json({ ok: true })
					: new Response('{"stage":"migrating"}', { status: 503 }),
			{ siteName: 'Baked Site' },
			pace
		);
		expect(calls).toBe(2);
	});

	it('gives up after the attempt cap rather than retrying a busy claim forever', async () => {
		const claim = claimSteps(Array(40).fill('busy'));
		await expect(
			postFirstrun('http://x', headers, claim.fetch, { siteName: 'Baked Site' }, pace)
		).rejects.toThrow('firstrun answered 503');
		expect(claim.calls.length).toBe(31);
	});

	it('calls a server stuck after two unanswered requests in a row', async () => {
		const claim = claimSteps(Array(40).fill('hang'));
		await expect(
			postFirstrun('http://x', headers, claim.fetch, { siteName: 'Baked Site' }, pace)
		).rejects.toThrow('firstrun: no answer within 20 ms');
		expect(claim.calls.length).toBe(2);
	});

	it('counts only unanswered requests in a row', async () => {
		const claim = claimSteps(['hang', 'busy', 'hang', 'ok']);
		await postFirstrun('http://x', headers, claim.fetch, { siteName: 'Baked Site' }, pace);
		expect(claim.calls.length).toBe(4);
	});
});

describe('captureVariant', () => {
	/** a seam whose requests to `hang` never answer until the caller's signal fires */
	function hangingSeam(hang: string): BootSeam {
		return {
			boot: (_state, _vars, run) => run('http://fake.test'),
			fetch: (url: string, init?: RequestInit) => {
				if (new URL(url).pathname !== hang) {
					return Promise.resolve(Response.json({ done: true, prefilled: 0 }));
				}
				return new Promise<Response>((_, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
				});
			}
		} as BootSeam;
	}
	const plan = { site: 'hang', op: 'bootimage' as const, claim: false, vars: [] };

	it('names the migrate step when the server does not answer', async () => {
		await expect(
			captureVariant(hangingSeam('/migrate'), plan, () => {}, { requestMs: 20 })
		).rejects.toThrow('migrate: no answer within 20 ms');
	});

	it('fails at the limit even when the fetch ignores its abort signal', async () => {
		const deaf: BootSeam = {
			boot: (_state, _vars, run) => run('http://fake.test'),
			fetch: () => new Promise<Response>(() => {})
		};
		await expect(captureVariant(deaf, plan, () => {}, { requestMs: 20 })).rejects.toThrow(
			'migrate: no answer within 20 ms'
		);
	});

	it('names the capture step when the heap read does not answer', async () => {
		await expect(
			captureVariant(hangingSeam('/heap'), plan, () => {}, { requestMs: 20 })
		).rejects.toThrow('capture: no answer within 20 ms');
	});

	/** claims go unanswered on the first `stuck` states; counts the states a capture used */
	function stuckClaim(stuck: number) {
		const states: string[] = [];
		const seam: BootSeam = {
			boot: (state, _vars, run) => {
				if (!states.includes(state)) states.push(state);
				return run('http://fake.test');
			},
			fetch: (url: string) => {
				const path = new URL(url).pathname;
				if (path === '/firstrun' && states.length <= stuck) {
					return new Promise<Response>(() => {});
				}
				return Promise.resolve(
					Response.json(path === '/heap' ? { index: { chunks: [] }, rendered: [] } : {})
				);
			}
		};
		return { states, seam };
	}
	const claimPace = { requestMs: 1_000, claim: { timeoutMs: 20, retryMs: 1 } };

	it('starts over in a new state when the claim stops answering', async () => {
		const { states, seam } = stuckClaim(1);
		const log: string[] = [];
		await captureVariant(seam, { ...plan, claim: true }, (line) => log.push(line), claimPace);
		expect(states.length).toBe(2);
		expect(log.join()).toContain('starting over (2/4)');
	});

	it('gives up after four stuck servers', async () => {
		const { states, seam } = stuckClaim(10);
		await expect(
			captureVariant(seam, { ...plan, claim: true }, () => {}, claimPace)
		).rejects.toThrow('firstrun: no answer within 20 ms');
		expect(states.length).toBe(4);
	});
});

describe('stopGroup', () => {
	it('SIGKILLs a process group that ignores SIGTERM once the grace period passes', async () => {
		const child = spawn('sh', ['-c', "trap '' TERM; sleep 30"], {
			detached: true,
			stdio: 'ignore'
		});
		const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
		await new Promise((resolve) => setTimeout(resolve, 100));
		await stopGroup(child, exited, 50);
		expect(child.signalCode).toBe('SIGKILL');
	});
});
