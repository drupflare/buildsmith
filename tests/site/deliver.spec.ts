import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { BuildEvent } from '../../src/core/types';
import { MAX_BODY_BYTES } from '../../src/migrate/mount';
import { type DeliverFile, type DeliverPackage, deliverPackages } from '../../src/site';

const ORIGIN = 'https://site.example';
const TOKEN = 'owner-token-xyz';
const enc = new TextEncoder();
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

interface Req {
	method: string;
	path: string;
	params: Record<string, string>;
	body: any;
	size: number;
}
interface Reply {
	status: number;
	body: Record<string, unknown>;
	retryAfter?: string;
}
interface FakeOptions {
	partBytes?: number;
	maxParts?: number;
	/** true when the kernel refuses to boot on this manifest */
	refuse?: (pkg: string, manifest: Record<string, string>) => boolean;
	/** every plan for the package is refused with this message */
	planFails?: Map<string, string>;
	/** the next plan for the package is refused with this message, then the plan succeeds */
	planFailsOnce?: Map<string, string>;
	enable?: (module: string, rest: string[], call: number) => Reply;
	/** the site serves action=unmount */
	unmount?: boolean;
	active?: Record<string, { rev: string; manifest: Record<string, string> }>;
}

// mirrors the worker's /modify and /enable replies, as far as the client reads them
function fakeSite(options: FakeOptions = {}) {
	const requests: Req[] = [];
	const stored = new Map<string, Uint8Array>();
	const parts = new Map<string, Map<number, Uint8Array>>();
	const state = new Map<
		string,
		{ active: string | null; revs: Map<string, Record<string, string>> }
	>();
	for (const [name, a] of Object.entries(options.active ?? {})) {
		state.set(name, { active: a.rev, revs: new Map([[a.rev, a.manifest]]) });
	}
	const pkgState = (name: string) => {
		let s = state.get(name);
		if (!s) state.set(name, (s = { active: null, revs: new Map() }));
		return s;
	};
	let counter = 0;
	let enableCalls = 0;

	const modify = (params: Record<string, string>, body: any): Reply => {
		const pkg = params['package']!;
		const s = pkgState(pkg);
		switch (params['action']) {
			case 'unmount':
				if (!options.unmount) return { status: 400, body: { error: 'unknown action' } };
				if (s.active === null) return { status: 404, body: { error: 'not mounted' } };
				s.active = null;
				return { status: 200, body: { ok: true } };
			case 'revisions':
				return { status: 200, body: { ok: true, active: s.active } };
			case 'plan': {
				const once = options.planFailsOnce?.get(pkg);
				if (once !== undefined) {
					options.planFailsOnce!.delete(pkg);
					return { status: 400, body: { error: once } };
				}
				const refused = options.planFails?.get(pkg);
				if (refused !== undefined) return { status: 400, body: { error: refused } };
				const hashes = (body.files as { hash: string }[]).map((f) => f.hash);
				const want = [...new Set(hashes.filter((h) => !stored.has(h)))];
				return {
					status: 200,
					body: {
						ok: true,
						have: hashes.filter((h) => !want.includes(h)),
						want,
						wantBytes: 0,
						counts: {},
						rowsWritten: 0,
						partBytes: options.partBytes,
						maxParts: options.maxParts
					}
				};
			}
			case 'blobs': {
				const rejected: string[] = [];
				let stores = 0;
				let bytes = 0;
				for (const blob of body.blobs as any[]) {
					const raw =
						blob.encoding === 'base64'
							? new Uint8Array(Buffer.from(blob.source, 'base64'))
							: enc.encode(blob.source);
					if (blob.seq !== undefined) {
						const slots = parts.get(blob.hash) ?? new Map<number, Uint8Array>();
						parts.set(blob.hash, slots);
						slots.set(blob.seq, raw);
						if (slots.size === blob.parts) {
							const ordered = [...slots.entries()].sort((a, b) => a[0] - b[0]);
							const joined = new Uint8Array(
								ordered.reduce((n, [, part]) => n + part.length, 0)
							);
							let at = 0;
							for (const [, part] of ordered) {
								joined.set(part, at);
								at += part.length;
							}
							parts.delete(blob.hash);
							if (sha(joined) === blob.hash) {
								stored.set(blob.hash, joined);
								stores++;
								bytes += joined.length;
							} else rejected.push(blob.hash);
						}
						continue;
					}
					if (sha(raw) !== blob.hash) {
						rejected.push(blob.hash);
						continue;
					}
					stored.set(blob.hash, raw);
					stores++;
					bytes += raw.length;
				}
				const answer = {
					ok: rejected.length === 0,
					stored: stores,
					skipped: 0,
					bytes,
					rejected
				};
				return { status: rejected.length === 0 ? 200 : 422, body: answer };
			}
			case 'commit': {
				const files = body.files as { path: string; hash: string }[];
				const missing = files.filter((f) => !stored.has(f.hash)).map((f) => f.path);
				if (missing.length > 0) {
					return {
						status: 409,
						body: {
							ok: false,
							missing,
							error: 'a file names a blob this site does not hold'
						}
					};
				}
				const manifest = Object.fromEntries(files.map((f) => [f.path, f.hash]));
				if (
					s.active !== null &&
					JSON.stringify(s.revs.get(s.active)) === JSON.stringify(manifest)
				) {
					return {
						status: 200,
						body: {
							ok: true,
							rev: s.active,
							applied: true,
							rolledBack: false,
							reused: true,
							counts: {},
							changes: []
						}
					};
				}
				if (params['verify'] !== '0' && options.refuse?.(pkg, manifest)) {
					return {
						status: 409,
						body: {
							ok: false,
							applied: false,
							rolledBack: true,
							error: 'rolled back: the kernel refused to boot'
						}
					};
				}
				const rev = `rev-${++counter}`;
				s.revs.set(rev, manifest);
				s.active = rev;
				return {
					status: 200,
					body: {
						ok: true,
						rev,
						applied: true,
						rolledBack: false,
						counts: {},
						changes: []
					}
				};
			}
			case 'activate': {
				const manifest = s.revs.get(params['rev'] ?? '');
				if (!manifest) return { status: 404, body: { error: 'no such revision' } };
				if (options.refuse?.(pkg, manifest)) {
					return {
						status: 409,
						body: {
							ok: false,
							applied: false,
							rolledBack: true,
							error: 'rolled back: the kernel refused to boot'
						}
					};
				}
				s.active = params['rev']!;
				return { status: 200, body: { ok: true, rev: s.active } };
			}
			default:
				return { status: 400, body: { error: 'unknown action' } };
		}
	};

	const send = async (input: string, init: RequestInit = {}): Promise<Response> => {
		const url = new URL(input);
		const raw = typeof init.body === 'string' ? init.body : undefined;
		const params = Object.fromEntries(url.searchParams);
		requests.push({
			method: init.method ?? 'GET',
			path: url.pathname,
			params,
			body: raw === undefined ? undefined : JSON.parse(raw),
			size: raw === undefined ? 0 : enc.encode(raw).length
		});
		const auth = (init.headers as Record<string, string>)['authorization'];
		let reply: Reply;
		if (auth !== `Bearer ${TOKEN}`)
			reply = { status: 401, body: { error: 'owner token required' } };
		else if (url.pathname === '/enable') {
			const module = params['module']!;
			const rest = params['with'] ? params['with'].split(',') : [];
			enableCalls++;
			reply = options.enable?.(module, rest, enableCalls) ?? {
				status: 200,
				body: { ok: true, done: true, module }
			};
		} else if (url.pathname === '/modify')
			reply = modify(params, raw === undefined ? undefined : JSON.parse(raw));
		else reply = { status: 404, body: { error: 'no route' } };
		return new Response(JSON.stringify(reply.body), {
			status: reply.status,
			headers: reply.retryAfter === undefined ? {} : { 'retry-after': reply.retryAfter }
		});
	};

	return {
		site: { origin: ORIGIN, fetch: send as unknown as typeof globalThis.fetch },
		requests,
		stored,
		state
	};
}

const contents = new Map<string, Uint8Array>();
const read = async (_pkg: DeliverPackage, file: DeliverFile) => contents.get(file.path)!;

function pkg(
	name: string,
	files: Record<string, Uint8Array>,
	extra: Partial<DeliverPackage> = {}
): DeliverPackage {
	const listed = Object.entries(files).map(([path, bytes]) => {
		contents.set(path, bytes);
		return { path, hash: sha(bytes), bytes: bytes.length };
	});
	return { modifyName: name, mount: `modules/custom/${name}`, files: listed, ...extra };
}

const run = (
	site: ReturnType<typeof fakeSite>['site'],
	options: Partial<Parameters<typeof deliverPackages>[2]> & { packages: DeliverPackage[] }
) => deliverPackages(site, TOKEN, { read, label: 'test', origin: 'local', ...options });

const commitsOf = (requests: Req[]) => requests.filter((q) => q.params['action'] === 'commit');
const blobsOf = (requests: Req[]) => requests.filter((q) => q.params['action'] === 'blobs');

describe('deliverPackages', () => {
	it('keeps every blob request under the body limit', async () => {
		const files: Record<string, Uint8Array> = {};
		for (let i = 0; i < 5; i++)
			files[`modules/custom/m/f${i}.php`] = enc.encode('x'.repeat(600_000) + i);
		const fake = fakeSite();
		const result = await run(fake.site, { packages: [pkg('m', files)] });
		const blobs = blobsOf(fake.requests);
		expect(blobs.length).toBeGreaterThan(1);
		for (const q of blobs) expect(q.size).toBeLessThanOrEqual(MAX_BODY_BYTES);
		expect(result.ok).toBe(true);
		expect(result.packages[0]!.stored).toBe(5);
	});

	it('sends a file past one request in parts and leaves out a file past the part count', async () => {
		const fake = fakeSite({ partBytes: 1024 * 1024, maxParts: 8 });
		const result = await run(fake.site, {
			packages: [
				pkg('m', {
					'modules/custom/m/data.bin': randomBytes(3 * 1024 * 1024),
					'modules/custom/m/huge.bin': randomBytes(9 * 1024 * 1024),
					'modules/custom/m/a.php': enc.encode('<?php')
				})
			]
		});
		const parted = blobsOf(fake.requests).filter((q) =>
			q.body.blobs.some((b: any) => b.seq !== undefined)
		);
		expect(parted).toHaveLength(3);
		expect(result.packages[0]!.skippedFiles).toEqual(['modules/custom/m/huge.bin']);
		expect(result.packages[0]!.applied).toBe(true);
		expect(result.ok).toBe(true);
	});

	it('commits nothing for a package with an oversize file under partial refuse', async () => {
		const fake = fakeSite({ partBytes: 1024 * 1024, maxParts: 8 });
		const result = await run(fake.site, {
			partial: 'refuse',
			packages: [pkg('m', { 'modules/custom/m/huge.bin': randomBytes(9 * 1024 * 1024) })]
		});
		expect(commitsOf(fake.requests)).toHaveLength(0);
		expect(result.packages[0]!.error).toContain('too large to send');
		expect(result.ok).toBe(false);
	});

	it('reads only the files the plan wants', async () => {
		const fake = fakeSite();
		const first = {
			'modules/custom/m/a.php': enc.encode('a'),
			'modules/custom/m/b.php': enc.encode('b')
		};
		await run(fake.site, { packages: [pkg('m', first)] });
		const seen: string[] = [];
		const changed = pkg('m', { ...first, 'modules/custom/m/b.php': enc.encode('b2') });
		const result = await deliverPackages(fake.site, TOKEN, {
			packages: [changed],
			label: 'test',
			origin: 'local',
			read: async (p, file) => {
				seen.push(file.path);
				return read(p, file);
			}
		});
		expect(seen).toEqual(['modules/custom/m/b.php']);
		expect(result.ok).toBe(true);
	});

	it('sends text as text and binary as base64', async () => {
		const fake = fakeSite();
		await run(fake.site, {
			packages: [
				pkg('m', {
					'modules/custom/m/a.php': enc.encode('<?php echo 1;'),
					'modules/custom/m/b.bin': new Uint8Array([0, 1, 2, 255])
				})
			]
		});
		const blobs = blobsOf(fake.requests).flatMap((q) => q.body.blobs as any[]);
		const text = blobs.find((b) => b.source === '<?php echo 1;');
		const binary = blobs.find((b) => b.encoding === 'base64');
		expect(text?.encoding).toBeUndefined();
		expect(binary?.source).toBe(Buffer.from([0, 1, 2, 255]).toString('base64'));
	});

	it.each([
		['each', [undefined, undefined, undefined], true],
		['last', ['0', '0', undefined], true],
		['none', ['0', '0', '0'], false]
	] as const)(
		'verify %s sends the boot-check flags and reports verified %s',
		async (mode, flags, verified) => {
			const fake = fakeSite();
			const result = await run(fake.site, {
				verify: mode,
				packages: [
					pkg('a', { 'modules/custom/a/a.php': enc.encode('a') }),
					pkg('b', { 'modules/custom/b/b.php': enc.encode('b') }),
					pkg('c', { 'modules/custom/c/c.php': enc.encode('c') })
				]
			});
			expect(commitsOf(fake.requests).map((q) => q.params['verify'])).toEqual(flags);
			expect(result.verified).toBe(verified);
		}
	);

	it('records a failed package and goes on with the rest, enabling none of its modules', async () => {
		const fake = fakeSite({ planFails: new Map([['b', 'the site could not read b']]) });
		const result = await run(fake.site, {
			enable: ['a', 'b'],
			packages: [
				pkg('a', { 'modules/custom/a/a.php': enc.encode('a') }),
				pkg('b', { 'modules/custom/b/b.php': enc.encode('b') }),
				pkg('c', { 'modules/custom/c/c.php': enc.encode('c') })
			]
		});
		expect(result.packages.map((p) => p.applied)).toEqual([true, false, true]);
		expect(result.failed).toEqual([
			{ name: 'b', reason: 'the site could not read b' },
			{ name: 'b', reason: 'its package did not upload' }
		]);
		expect(result.enabled).toEqual(['a']);
		expect(result.ok).toBe(false);
	});

	it('reports a rolled-back commit and keeps the other packages', async () => {
		const fake = fakeSite({ refuse: (pkgName) => pkgName === 'b' });
		const result = await run(fake.site, {
			packages: [
				pkg('a', { 'modules/custom/a/a.php': enc.encode('a') }),
				pkg('b', { 'modules/custom/b/b.php': enc.encode('b') }),
				pkg('c', { 'modules/custom/c/c.php': enc.encode('c') })
			]
		});
		expect(result.packages[1]).toMatchObject({ name: 'b', applied: false, rolledBack: true });
		expect(result.packages[1]!.error).toContain('rolled back');
		expect(result.packages[2]!.applied).toBe(true);
		expect(result.verified).toBe(true);
	});

	it('repeats the same enable request while the site answers 202', async () => {
		const fake = fakeSite({
			enable: (module, rest, call) =>
				call < 3
					? {
							status: 202,
							body: { ok: true, done: false, busy: true, job: module },
							retryAfter: '0'
						}
					: { status: 200, body: { ok: true, done: true, module } }
		});
		const result = await run(fake.site, { enable: ['a', 'b', 'c'], packages: [] });
		const enables = fake.requests.filter((q) => q.path === '/enable');
		expect(enables).toHaveLength(3);
		expect(new Set(enables.map((q) => q.params['with']))).toEqual(new Set(['b,c']));
		expect(result.enabled).toEqual(['a', 'b', 'c']);
	});

	it('retries a refused group one module at a time and names the refused module', async () => {
		const fake = fakeSite({
			enable: (module, rest) => {
				if (rest.length > 0)
					return { status: 503, body: { ok: false, error: 'needs more memory' } };
				if (module === 'b')
					return {
						status: 500,
						body: { ok: false, error: 'module b is missing a dependency' }
					};
				return { status: 200, body: { ok: true, done: true, module } };
			}
		});
		const result = await run(fake.site, { enable: ['a', 'b', 'c'], packages: [] });
		expect(result.enabled).toEqual(['a', 'c']);
		expect(result.failed).toEqual([{ name: 'b', reason: 'module b is missing a dependency' }]);
		expect(
			fake.requests.filter((q) => q.path === '/enable').map((q) => q.params['module'])
		).toEqual(['a', 'a', 'b', 'c']);
	});

	it('throws on a rejected token and keeps the token out of the message', async () => {
		const fake = fakeSite();
		const error = await deliverPackages(fake.site, 'wrong-token-123', {
			packages: [pkg('a', { 'modules/custom/a/a.php': enc.encode('a') })],
			read,
			label: 'test',
			origin: 'local'
		}).catch((e) => e);
		expect(error.code).toBe('AuthRequired');
		expect(`${error.message} ${error.remedy}`).not.toContain('wrong-token-123');
	});

	it('stops at the first failure and lists the packages it did not send', async () => {
		const fake = fakeSite({ planFails: new Map([['b', 'refused']]) });
		const result = await run(fake.site, {
			stopOnFailure: true,
			enable: ['a'],
			packages: [
				pkg('a', { 'modules/custom/a/a.php': enc.encode('a') }),
				pkg('b', { 'modules/custom/b/b.php': enc.encode('b') }),
				pkg('c', { 'modules/custom/c/c.php': enc.encode('c') })
			]
		});
		expect(result.packages.map((p) => p.name)).toEqual(['a', 'b']);
		expect(result.notSent).toEqual(['c']);
		expect(fake.requests.some((q) => q.path === '/enable')).toBe(false);
	});

	it('plans without sending bytes, committing or enabling', async () => {
		const fake = fakeSite();
		const result = await run(fake.site, {
			dryRun: true,
			enable: ['a'],
			packages: [
				pkg('a', {
					'modules/custom/a/a.php': enc.encode('a'),
					'modules/custom/a/b.php': enc.encode('b')
				})
			]
		});
		expect(blobsOf(fake.requests)).toHaveLength(0);
		expect(commitsOf(fake.requests)).toHaveLength(0);
		expect(fake.requests.some((q) => q.path === '/enable')).toBe(false);
		expect(result.packages[0]!.plan!.want).toHaveLength(2);
		expect(result.packages[0]!.batches).toBe(1);
		expect(result.enabled).toEqual([]);
	});

	it('enables modules with no packages to upload', async () => {
		const fake = fakeSite();
		const result = await run(fake.site, { enable: ['x', 'y'], packages: [] });
		expect(result.enabled).toEqual(['x', 'y']);
		expect(result.verified).toBe(false);
		expect(commitsOf(fake.requests)).toHaveLength(0);
	});

	it('refuses a package with no files without a commit', async () => {
		const fake = fakeSite();
		const result = await run(fake.site, { packages: [pkg('a', {})] });
		expect(result.packages[0]!.error).toContain('no files');
		expect(fake.requests).toHaveLength(0);
	});

	it('succeeds again on a repeated call, with nothing to send', async () => {
		const fake = fakeSite();
		const packages = () => [pkg('a', { 'modules/custom/a/a.php': enc.encode('a') })];
		await run(fake.site, { enable: ['a'], packages: packages() });
		const before = fake.requests.length;
		const again = await run(fake.site, { enable: ['a'], packages: packages() });
		expect(again.ok).toBe(true);
		expect(again.packages[0]!.applied).toBe(true);
		expect(blobsOf(fake.requests.slice(before))).toHaveLength(0);
	});

	it('reports one event per blob request with its blob count', async () => {
		const files: Record<string, Uint8Array> = {};
		for (let i = 0; i < 5; i++)
			files[`modules/custom/m/f${i}.php`] = enc.encode('x'.repeat(600_000) + i);
		const fake = fakeSite();
		const events: BuildEvent[] = [];
		await run(fake.site, { packages: [pkg('m', files)], onEvent: (e) => events.push(e) });
		const sent = events.filter((e) => e.message.includes('blob(s)'));
		expect(sent).toHaveLength(blobsOf(fake.requests).length);
		expect(sent.reduce((n, e) => n + (e.files ?? 0), 0)).toBe(5);
	});

	it('sends autoload declarations as the list it was given', async () => {
		const declarations = [
			{
				name: 'vendor/x',
				version: '1.0.0',
				mount: '',
				autoload: { 'psr-4': { 'X\\': 'src/' } }
			}
		];
		const fake = fakeSite();
		await run(fake.site, {
			packages: [
				pkg('x', { 'vendor/x/src/A.php': enc.encode('a') }, { autoload: declarations })
			]
		});
		expect(commitsOf(fake.requests)[0]!.body.autoload).toEqual(declarations);
	});

	it('tries a refused package once more after the packages it was waiting for', async () => {
		const fake = fakeSite({ planFailsOnce: new Map([['a', 'module b is missing']]) });
		const result = await run(fake.site, {
			packages: [
				pkg('a', { 'modules/custom/a/a.php': enc.encode('a') }),
				pkg('b', { 'modules/custom/b/b.php': enc.encode('b') })
			]
		});
		expect(result.packages.map((p) => p.applied)).toEqual([true, true]);
		expect(result.ok).toBe(true);
	});

	const oldA = { 'modules/custom/a/a.php': sha(enc.encode('old')) };
	const abc = () => [
		pkg('b', { 'modules/custom/b/b.php': enc.encode('b') }),
		pkg('a', { 'modules/custom/a/a.php': enc.encode('new') }),
		pkg('c', { 'modules/custom/c/c.php': enc.encode('c') })
	];
	const failing = (unmount: boolean) =>
		fakeSite({
			unmount,
			active: { a: { rev: 'rev-old', manifest: oldA } },
			refuse: (pkgName) => pkgName === 'c'
		});

	it('undoes everything after a failed final check, then lands the good ones', async () => {
		const fake = failing(true);
		const result = await run(fake.site, { verify: 'last', packages: abc() });
		expect(result.unrestored).toEqual([]);
		expect(result.packages.map((p) => [p.name, p.applied])).toEqual([
			['b', true],
			['a', true],
			['c', false]
		]);
		expect(result.verified).toBe(true);
		expect(result.ok).toBe(false);
	});

	it('names the new package it cannot unmount and still redoes the rest', async () => {
		const result = await run(failing(false).site, { verify: 'last', packages: abc() });
		expect(result.unrestored).toEqual(['b']);
		expect(result.packages[1]).toMatchObject({ name: 'a', applied: true });
		expect(result.packages[2]).toMatchObject({ name: 'c', applied: false });
	});

	it.each([
		[true, ['0', '0', undefined]],
		[false, [undefined, undefined, undefined]]
	])(
		'by default defers the check only where the site can unmount (%s)',
		async (unmount, flags) => {
			const fake = fakeSite({ unmount });
			await run(fake.site, { packages: abc() });
			expect(commitsOf(fake.requests).map((q) => q.params['verify'])).toEqual(flags);
		}
	);

	it('keeps the site words in a reason but drops any URL from them', async () => {
		const fake = fakeSite({
			planFails: new Map([['a', 'see https://leak.example/x?token=abc for detail']])
		});
		const result = await run(fake.site, {
			packages: [pkg('a', { 'modules/custom/a/a.php': enc.encode('a') })]
		});
		const reason = result.failed[0]!.reason;
		expect(reason).toContain('see for detail');
		expect(reason).not.toContain('leak.example');
		expect(reason).not.toContain('token=abc');
	});
});
