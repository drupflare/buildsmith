import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	codecBytes,
	interpreterLock,
	repinInterpreter,
	restoreInterpreter,
	type InterpreterFile,
	type InterpreterLock
} from '../../../../src/hosts/node/interp/restore';

const dirs: string[] = [];

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), 'restore-interp-'));
	dirs.push(dir);
	return dir;
}

/** a directory holding the seam that marks a checkout which runs the interpreter */
function checkout(): string {
	const dir = scratch();
	mkdirSync(join(dir, 'src/runtime'), { recursive: true });
	writeFileSync(join(dir, 'src/runtime/php-binary-raw.ts'), '');
	return dir;
}

function lockOf(files: InterpreterFile[], unified = interpreterLock().unified): InterpreterLock {
	return { ...interpreterLock(), release: 'snapshot-test', files, unified };
}

const RELEASE = 'https://github.com/drupflare/phasm/releases/download/snapshot-test';
const ASSET = `${RELEASE}/phasm-long64-php8.5-worker.mjs`;

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function entry(path: string, bytes: Uint8Array) {
	return { path, bytes: bytes.length, sha256: sha(bytes) };
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('restoreInterpreter downloads', () => {
	it('fetches nothing when the restore is skipped by environment', async () => {
		vi.stubEnv('DRUPFLARE_SKIP_RESTORE', '1');
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		await restoreInterpreter(checkout(), lockOf([entry('.interp/a.mjs', new Uint8Array([1]))]));
		expect(fetch).not.toHaveBeenCalled();
	});

	it('leaves a directory that runs no interpreter alone', async () => {
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		await restoreInterpreter(scratch());
		expect(fetch).not.toHaveBeenCalled();
	});

	it('fetches both files from the pinned release', async () => {
		const body = new Uint8Array([1, 2, 3]);
		const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body));
		vi.stubGlobal('fetch', fetch);
		const dir = checkout();
		const lock = lockOf([
			entry('.interp/php8.5.wasm', body),
			entry('.interp/php8.5-worker.mjs', body)
		]);
		// the later build steps have no real inputs, so the restore fails after the downloads
		await expect(restoreInterpreter(dir, lock)).rejects.toMatchObject({
			code: 'NetworkFailure'
		});
		expect(fetch.mock.calls.map((c) => c[0])).toEqual([`${ASSET}.wasm`, ASSET]);
		expect(readFileSync(join(dir, '.interp/php8.5.wasm'))).toEqual(Buffer.from(body));
		// the worker imports the brotli frame, so a restore has to leave one
		const frame = readFileSync(join(dir, '.interp/php8.5.wasm.br'));
		expect(brotliDecompressSync(frame)).toEqual(Buffer.from(body));
	});

	it('reads the mirror when the release does not answer', async () => {
		const body = new Uint8Array([7]);
		const fetch = vi
			.fn()
			.mockRejectedValueOnce(new TypeError('unreachable'))
			.mockResolvedValueOnce(new Response(body));
		vi.stubGlobal('fetch', fetch);
		const dir = checkout();
		await expect(
			restoreInterpreter(dir, lockOf([entry('.interp/php8.5-worker.mjs', body)]))
		).rejects.toMatchObject({ code: 'NetworkFailure' });
		expect(fetch.mock.calls[1]?.[0]).toBe(
			'https://cdn.drupflare.com/interp/snapshot-test/phasm-long64-php8.5-worker.mjs'
		);
		expect(readFileSync(join(dir, '.interp/php8.5-worker.mjs'))).toEqual(Buffer.from(body));
	});

	it('refuses a lock entry outside the interpreter folder', async () => {
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		const lock = lockOf([entry('.interp/../escape.mjs', new Uint8Array([1]))]);
		await expect(restoreInterpreter(checkout(), lock)).rejects.toMatchObject({
			message: expect.stringContaining('bad entry')
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it('refuses a body whose digest differs from the lock and writes nothing', async () => {
		vi.stubGlobal('fetch', async () => new Response(new Uint8Array([9, 9, 9])));
		const dir = checkout();
		const lock = lockOf([entry('.interp/a.mjs', new Uint8Array([1, 2, 3]))]);
		await expect(restoreInterpreter(dir, lock)).rejects.toMatchObject({
			code: 'NetworkFailure',
			message: expect.stringContaining('sha256')
		});
		expect(existsSync(join(dir, '.interp/a.mjs'))).toBe(false);
	});

	it('leaves a checkout that already holds what the lock names', async () => {
		const bytes = new TextEncoder().encode('built');
		// the codec check wants a wasm header and more than a stub's length
		const codec = Buffer.alloc(1200);
		codec.writeUInt32BE(0x0061736d, 0);
		const dir = checkout();
		const put = (path: string, body: string | Uint8Array) => {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), body);
		};
		put('.interp/php8.5.wasm', bytes);
		put('.interp/php8.5.wasm.br', brotliCompressSync(bytes));
		put('.interp/folio-codec.wasm', codec);
		put(
			'node_modules/@gmitch215/folio/dist/derived/codec-module.js',
			`export const codecBase64 = ['${codec.toString('base64')}'];`
		);
		const built = ['source', 'glueSource', 'module', 'glue', 'layout'].map(
			(name) => [name, entry(`.interp/${name}`, bytes)] as const
		);
		for (const [, file] of built) put(file.path, bytes);
		const lock = lockOf([entry('.interp/php8.5.wasm', bytes)], {
			...interpreterLock().unified,
			...Object.fromEntries(built)
		});
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);

		await restoreInterpreter(dir, lock);

		expect(fetch).not.toHaveBeenCalled();
		// a changed output is rebuilt, which fails here for want of build inputs
		put('.interp/module', 'stale');
		await expect(restoreInterpreter(dir, lock)).rejects.toMatchObject({
			code: 'NetworkFailure'
		});
	});

	it('keeps a file already at its locked digest without fetching it', async () => {
		const body = new Uint8Array([4, 5]);
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		const dir = checkout();
		mkdirSync(join(dir, '.interp'));
		writeFileSync(join(dir, '.interp/a.mjs'), body);
		await expect(
			restoreInterpreter(dir, lockOf([entry('.interp/a.mjs', body)]))
		).rejects.toMatchObject({ code: 'NetworkFailure' });
		expect(fetch).not.toHaveBeenCalled();
	});

	it('refuses a path that passes through a symbolic link', async () => {
		const fetch = vi.fn(async () => new Response(new Uint8Array([1])));
		vi.stubGlobal('fetch', fetch);
		const dir = checkout();
		symlinkSync(scratch(), join(dir, '.interp'));
		const lock = lockOf([entry('.interp/a.mjs', new Uint8Array([1]))]);
		await expect(restoreInterpreter(dir, lock)).rejects.toMatchObject({
			code: 'NetworkFailure',
			message: expect.stringContaining('symbolic link')
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it('does not write through a dangling link out of the checkout', async () => {
		const body = new Uint8Array([1]);
		vi.stubGlobal('fetch', async () => new Response(body));
		const dir = checkout();
		const outside = join(scratch(), 'planted');
		mkdirSync(join(dir, '.interp'));
		symlinkSync(outside, join(dir, '.interp/a.mjs'));
		await expect(
			restoreInterpreter(dir, lockOf([entry('.interp/a.mjs', body)]))
		).rejects.toMatchObject({ message: expect.stringContaining('symbolic link') });
		expect(existsSync(outside)).toBe(false);
	});

	it('reads the codec list as text and runs nothing in the module', () => {
		const wasm = new Uint8Array(1200);
		wasm.set([0x00, 0x61, 0x73, 0x6d]);
		const text = Buffer.from(wasm).toString('base64');
		const source = `globalThis.__codecRan = true;\nexport const codecBase64 = [\n'${text.slice(0, 800)}',\n'${text.slice(800)}'\n];`;
		expect(Buffer.from(codecBytes(source))).toEqual(Buffer.from(wasm));
		expect((globalThis as Record<string, unknown>).__codecRan).toBeUndefined();
		expect(() => codecBytes('export const other = 1;')).toThrow('did not decode');
	});
});

describe('repinInterpreter', () => {
	it('refuses a tag that would change the url, without fetching', async () => {
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		await expect(repinInterpreter('v1/../../x', scratch())).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it('downloads the files of the release it is given', async () => {
		const fetch = vi.fn(async (_url: string) => new Response('', { status: 404 }));
		vi.stubGlobal('fetch', fetch);
		await expect(repinInterpreter('snapshot-test', scratch())).rejects.toThrow('HTTP 404');
		expect(fetch.mock.calls[0]?.[0]).toBe(ASSET);
	});
});
