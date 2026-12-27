import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { BuildsmithError } from '../../../core/errors';
import { glueFor, tunedGlueFor, tunedGlueSource, type GlueAbi } from '../../../interp/glue';
import {
	buildUnified,
	lockFor,
	lockMismatch,
	missingExports,
	UNIFIED_OUT,
	type UnifiedLock
} from '../../../interp/unified';
import { tunedWasm } from '../../../interp/wasm-memory';

/** The bucket under each origin that serves it, tried in order. Nothing else is fetched. */
const ORIGINS = [
	'https://cdn.drupflare.com',
	'https://cdn.drupflare.app',
	'https://drupflare-cdn.gmitch215.dev',
	'https://drupflare-cdn.gmitch215.xyz'
];

/** The interpreter lock: size and digest of each file the checkout runs. */
const PIN_PATH = 'interp.lock.json';
const CLONES_PATH = 'config/unified-clone.json';
const LOCK_PATH = 'config/unified.lock.json';
const PRISTINE_WASM = '.interp/php8.5.wasm';
const FRAME = `${PRISTINE_WASM}.br`;
const TUNED_WASM = '.interp/php8.5.tuned.wasm';
const TUNED_GLUE = tunedGlueFor(null);
const FOLIO_CODEC_OUT = '.interp/folio-codec.wasm';

interface Pin {
	path: string;
	bytes: number;
	sha256: string;
}

/** The pinned files with the bucket key of each, which the variant and file name fix. */
function pinned(lockText: string): (Pin & { key: string })[] {
	const lock = JSON.parse(lockText) as { variant?: unknown; files?: Pin[] };
	const variant = String(lock.variant ?? '');
	if (!/^[a-z0-9]+$/.test(variant) || !Array.isArray(lock.files) || lock.files.length === 0) {
		throw new Error(`${PIN_PATH} names no variant and files`);
	}
	return lock.files.map(({ path, bytes, sha256 }) => {
		const name = /^\.interp\/([\w.-]+\.(?:wasm|mjs))$/.exec(String(path))?.[1];
		if (!name || !Number.isInteger(bytes) || !/^[0-9a-f]{64}$/.test(String(sha256))) {
			throw new Error(`${PIN_PATH} has a bad entry for ${String(path)}`);
		}
		// the binary is published beside its glue, under the glue's name
		const file = name.replace(/\.wasm$/, '-worker.mjs.wasm');
		return { path, bytes, sha256, key: `vendor/static-${variant}/${file}` };
	});
}

/** Refuses a path whose existing parts, from the root down, include a symbolic link. */
function assertNoSymlink(root: string, relPath: string): void {
	let at = root;
	for (const part of relPath.split('/')) {
		at = join(at, part);
		// lstat, not exists: a dangling link does not exist and a write would still follow it
		if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new Error(`${relPath} passes through a symbolic link at ${part}`);
		}
	}
}

function digest(body: Uint8Array): string {
	return createHash('sha256').update(body).digest('hex');
}

/** Writes under the checkout, never through a link that leads out of it. */
function writeInside(root: string, relPath: string, body: string | Uint8Array): void {
	assertNoSymlink(root, relPath);
	const target = join(root, relPath);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, body);
}

/** Whether the file at `path` already has this size and digest; the local file is the cache. */
function current(path: string, sha256: string, bytes: number): boolean {
	if (!existsSync(path)) return false;
	const body = readFileSync(path);
	return body.length === bytes && digest(body) === sha256;
}

/** Fetches one key from the first origin that answers. Redirects are refused. */
async function fetchFromCdn(key: string): Promise<Response> {
	let last: unknown;
	for (const origin of ORIGINS) {
		try {
			return await fetch(`${origin}/${key}`, {
				headers: { 'accept-encoding': 'identity' },
				redirect: 'error'
			});
		} catch (cause) {
			last = cause;
		}
	}
	throw new Error(
		`no CDN origin answered for ${key}: ${last instanceof Error ? last.message : String(last)}`
	);
}

async function restoreEntry(root: string, entry: Pin & { key: string }): Promise<void> {
	assertNoSymlink(root, entry.path);
	const target = resolve(root, entry.path);
	if (current(target, entry.sha256, entry.bytes)) return;

	const res = await fetchFromCdn(entry.key);
	if (!res.ok) throw new Error(`${entry.key}: HTTP ${res.status}`);
	const body = new Uint8Array(await res.arrayBuffer());
	if (body.length !== entry.bytes) {
		throw new Error(`${entry.key}: got ${body.length} bytes, the lock says ${entry.bytes}`);
	}
	const sha = digest(body);
	if (sha !== entry.sha256) {
		throw new Error(`${entry.key}: sha256 ${sha}, the lock says ${entry.sha256}`);
	}
	writeInside(root, entry.path, body);
}

function emitTunedGlue(root: string, abi: GlueAbi): void {
	const from = glueFor(abi);
	const source = join(root, from);
	if (!existsSync(source)) throw new Error(`no shipping glue at ${from}`);
	writeInside(root, tunedGlueFor(abi), tunedGlueSource(readFileSync(source, 'utf8'), abi));
}

function emitTunedInterpreter(root: string): void {
	const source = join(root, PRISTINE_WASM);
	if (!existsSync(source)) throw new Error(`no interpreter at ${PRISTINE_WASM}`);
	writeInside(root, TUNED_WASM, tunedWasm(new Uint8Array(readFileSync(source))));
}

function emitUnified(root: string): void {
	const clonesBytes = readFileSync(join(root, CLONES_PATH));
	const names = JSON.parse(clonesBytes.toString('utf8')) as string[];
	const source = new Uint8Array(readFileSync(join(root, TUNED_WASM)));
	const glueSource = readFileSync(join(root, TUNED_GLUE), 'utf8');
	const built = buildUnified(source, glueSource, names);
	const { missing, absent } = missingExports(source, built.wasm);
	if (missing.length > 0 || absent.length > 0) {
		throw new Error(
			`the unified module drops exports (${missing}) or lacks mode globals (${absent})`
		);
	}
	const lockFile = join(root, LOCK_PATH);
	if (!existsSync(lockFile)) throw new Error(`${LOCK_PATH} is missing from the checkout`);
	const earned = lockFor({ clones: clonesBytes, names, source, glueSource }, built);
	const mismatch = lockMismatch(
		earned,
		JSON.parse(readFileSync(lockFile, 'utf8')) as UnifiedLock
	);
	if (mismatch) throw new Error(`the build does not reproduce ${LOCK_PATH}: ${mismatch}`);
	writeInside(root, UNIFIED_OUT.wasm, built.wasm);
	writeInside(root, UNIFIED_OUT.layout, JSON.stringify(built.layout, null, '\t') + '\n');
	writeInside(root, UNIFIED_OUT.glue, built.glue);
}

/**
 * The bytes of the `codecBase64` list in folio's generated module, read as text: the module is
 * never run.
 *
 * @internal
 */
export function codecBytes(source: string): Uint8Array {
	const list = /\bcodecBase64\s*=\s*\[([^\]]*)\]/.exec(source)?.[1] ?? '';
	const chunks = [...list.matchAll(/['"]([A-Za-z0-9+/=]*)['"]/g)].map((match) => match[1]);
	const bytes = Buffer.from(chunks.join(''), 'base64');
	if (bytes.length < 1000 || bytes.readUInt32BE(0) !== 0x0061736d) {
		throw new Error('the folio codec did not decode to a wasm module');
	}
	return bytes;
}

/** The brotli frame the Worker's bundle imports and inflates at module scope. */
function emitFrame(root: string): void {
	const raw = readFileSync(join(root, PRISTINE_WASM));
	const out = join(root, FRAME);
	// quality 11 takes seconds on this binary, so a frame that already holds it is kept
	if (existsSync(out) && holds(out, raw)) return;
	const params = {
		[constants.BROTLI_PARAM_QUALITY]: 11,
		// a wider window saves little and asks the decoder for a 16 MiB ring inside the isolate
		[constants.BROTLI_PARAM_LGWIN]: 22,
		[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_GENERIC
	};
	writeInside(root, FRAME, brotliCompressSync(raw, { params }));
}

function holds(frame: string, raw: Buffer): boolean {
	try {
		return brotliDecompressSync(readFileSync(frame)).equals(raw);
	} catch {
		return false;
	}
}

// the package exports map hides this file, so it is read by path
const FOLIO_MODULE = 'node_modules/@gmitch215/folio/dist/derived/codec-module.js';

/** The page codec folio embeds as base64, written out as a wasm module the Worker bundles. */
function emitFolioCodec(root: string): void {
	writeInside(root, FOLIO_CODEC_OUT, codecBytes(readFileSync(join(root, FOLIO_MODULE), 'utf8')));
}

/** Whether every file a restore writes already is what the checkout's locks name. */
function restored(root: string): boolean {
	const at = (path: string) => join(root, path);
	if (![LOCK_PATH, FOLIO_MODULE, FRAME, FOLIO_CODEC_OUT].every((path) => existsSync(at(path)))) {
		return false;
	}
	const lock = JSON.parse(readFileSync(at(LOCK_PATH), 'utf8')) as UnifiedLock;
	const files = [
		...pinned(readFileSync(at(PIN_PATH), 'utf8')),
		lock.source,
		lock.glueSource,
		lock.module,
		lock.glue,
		lock.layout
	];
	return (
		files.every((file) => current(at(file.path), file.sha256, file.bytes)) &&
		holds(at(FRAME), readFileSync(at(PRISTINE_WASM))) &&
		Buffer.from(codecBytes(readFileSync(at(FOLIO_MODULE), 'utf8'))).equals(
			readFileSync(at(FOLIO_CODEC_OUT))
		)
	);
}

/**
 * Populates the interpreter a checkout needs: downloads the pinned PHP binary and its glue from the
 * CDN, checks each against `interp.lock.json`, and builds the tuned and unified files from them.
 * A checkout that already holds what its locks name is left alone.
 *
 * Set `DRUPFLARE_SKIP_RESTORE` to skip the whole step.
 *
 * @throws {BuildsmithError} `NetworkFailure` when a download, a digest or a build step fails.
 */
export async function restoreInterpreter(root: string): Promise<void> {
	if (process.env.DRUPFLARE_SKIP_RESTORE) return;
	// a checkout without the lock has no interpreter to restore
	if (!existsSync(join(root, PIN_PATH))) return;
	try {
		if (restored(root)) return;
		const entries = pinned(readFileSync(join(root, PIN_PATH), 'utf8'));
		await Promise.all(entries.map((entry) => restoreEntry(root, entry)));
		if (existsSync(join(root, PRISTINE_WASM))) emitFrame(root);
		emitTunedGlue(root, null);
		emitTunedInterpreter(root);
		emitUnified(root);
		emitFolioCodec(root);
		if (existsSync(join(root, glueFor('wasm64')))) emitTunedGlue(root, 'wasm64');
	} catch (cause) {
		throw new BuildsmithError(
			'NetworkFailure',
			`restore of the interpreter failed: ${cause instanceof Error ? cause.message : String(cause)}`,
			{
				stage: 'fetch',
				remedy: 'check the network and the CDN, then run the checkout again'
			}
		);
	}
}
