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

/** The one PHP build every consumer runs; `repinInterpreter` is what moves it. */
export const INTERPRETER_LOCK_PATH = join(
	import.meta.dirname,
	'../../../interp/interpreter.lock.json'
);
const CLONES_PATH = join(import.meta.dirname, '../../../interp/unified-clone.json');
/** the file that imports `.interp/`; a checkout without it has no interpreter to restore */
const SEAM = 'src/runtime/php-binary-raw.ts';
const TUNED_GLUE = tunedGlueFor(null);
const FOLIO_CODEC_OUT = '.interp/folio-codec.wasm';

export interface InterpreterFile {
	path: string;
	bytes: number;
	sha256: string;
}

/** `src/interp/interpreter.lock.json`: a phasm release, its two files and what they build. */
export interface InterpreterLock {
	name: 'drupflare-interpreter';
	version: 1;
	repo: string;
	/** a phasm release tag; a pinned release must never be deleted */
	release: string;
	/** the phasm rc name, e.g. `long64` */
	variant: string;
	phpVersion: string;
	/** the release assets, by the path each takes in a checkout */
	files: InterpreterFile[];
	unified: UnifiedLock;
}

/** The lock this package ships. */
export function interpreterLock(): InterpreterLock {
	return JSON.parse(readFileSync(INTERPRETER_LOCK_PATH, 'utf8')) as InterpreterLock;
}

const wasmPath = (lock: InterpreterLock) => `.interp/php${lock.phpVersion}.wasm`;
const gluePath = (lock: InterpreterLock) => `.interp/php${lock.phpVersion}-worker.mjs`;
const tunedPath = (lock: InterpreterLock) => `.interp/php${lock.phpVersion}.tuned.wasm`;

/** phasm mirrors each release here, under its tag; tried when the release cannot be read */
const MIRROR = 'https://cdn.drupflare.com/interp';

/** where the file that lands at `path` is served, the release first */
function assetUrls(lock: InterpreterLock, path: string): string[] {
	const suffix = path.endsWith('.wasm') ? '.wasm' : '';
	const asset = `phasm-${lock.variant}-php${lock.phpVersion}-worker.mjs${suffix}`;
	return [
		`https://github.com/${lock.repo}/releases/download/${lock.release}/${asset}`,
		`${MIRROR}/${lock.release}/${asset}`
	];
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

/** the first copy that answers; the caller checks what came back */
async function download(urls: string[]): Promise<Uint8Array> {
	const failed: string[] = [];
	for (const url of urls) {
		try {
			const res = await fetch(url, { headers: { 'accept-encoding': 'identity' } });
			if (res.ok) return new Uint8Array(await res.arrayBuffer());
			failed.push(`${url}: HTTP ${res.status}`);
		} catch (cause) {
			failed.push(`${url}: ${cause instanceof Error ? cause.message : String(cause)}`);
		}
	}
	throw new Error(failed.join('; '));
}

async function restoreEntry(
	root: string,
	lock: InterpreterLock,
	entry: InterpreterFile
): Promise<void> {
	if (!/^\.interp\/[\w.-]+\.(?:wasm|mjs)$/.test(entry.path)) {
		throw new Error(`the lock has a bad entry for ${entry.path}`);
	}
	assertNoSymlink(root, entry.path);
	if (current(resolve(root, entry.path), entry.sha256, entry.bytes)) return;

	const body = await download(assetUrls(lock, entry.path));
	if (body.length !== entry.bytes) {
		throw new Error(`${entry.path}: got ${body.length} bytes, the lock says ${entry.bytes}`);
	}
	const sha = digest(body);
	if (sha !== entry.sha256) {
		throw new Error(`${entry.path}: sha256 ${sha}, the lock says ${entry.sha256}`);
	}
	writeInside(root, entry.path, body);
}

function emitTunedGlue(root: string, abi: GlueAbi): void {
	const from = glueFor(abi);
	const source = join(root, from);
	if (!existsSync(source)) throw new Error(`no shipping glue at ${from}`);
	writeInside(root, tunedGlueFor(abi), tunedGlueSource(readFileSync(source, 'utf8'), abi));
}

function emitTunedInterpreter(root: string, lock: InterpreterLock): void {
	const source = join(root, wasmPath(lock));
	if (!existsSync(source)) throw new Error(`no interpreter at ${wasmPath(lock)}`);
	writeInside(root, tunedPath(lock), tunedWasm(new Uint8Array(readFileSync(source))));
}

/** builds the unified files and returns the lock they earn; the caller checks or records it */
function emitUnified(root: string, lock: InterpreterLock): UnifiedLock {
	const clonesBytes = readFileSync(CLONES_PATH);
	const names = JSON.parse(clonesBytes.toString('utf8')) as string[];
	const source = new Uint8Array(readFileSync(join(root, tunedPath(lock))));
	const glueSource = readFileSync(join(root, TUNED_GLUE), 'utf8');
	const built = buildUnified(source, glueSource, names);
	const { missing, absent } = missingExports(source, built.wasm);
	if (missing.length > 0 || absent.length > 0) {
		throw new Error(
			`the unified module drops exports (${missing}) or lacks mode globals (${absent})`
		);
	}
	writeInside(root, UNIFIED_OUT.wasm, built.wasm);
	writeInside(root, UNIFIED_OUT.layout, JSON.stringify(built.layout, null, '\t') + '\n');
	writeInside(root, UNIFIED_OUT.glue, built.glue);
	return lockFor({ clones: clonesBytes, names, source, glueSource }, built);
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
function emitFrame(root: string, lock: InterpreterLock): void {
	const raw = readFileSync(join(root, wasmPath(lock)));
	const frame = `${wasmPath(lock)}.br`;
	const out = join(root, frame);
	// quality 11 takes seconds on this binary, so a frame that already holds it is kept
	if (existsSync(out) && holds(out, raw)) return;
	const params = {
		[constants.BROTLI_PARAM_QUALITY]: 11,
		// a wider window saves little and asks the decoder for a 16 MiB ring inside the isolate
		[constants.BROTLI_PARAM_LGWIN]: 22,
		[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_GENERIC
	};
	writeInside(root, frame, brotliCompressSync(raw, { params }));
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

/** Whether every file a restore writes already is what the lock names. */
function restored(root: string, lock: InterpreterLock): boolean {
	const at = (path: string) => join(root, path);
	const frame = `${wasmPath(lock)}.br`;
	if (![FOLIO_MODULE, frame, FOLIO_CODEC_OUT].every((path) => existsSync(at(path)))) {
		return false;
	}
	const { source, glueSource, module, glue, layout } = lock.unified;
	const files = [...lock.files, source, glueSource, module, glue, layout];
	return (
		files.every((file) => current(at(file.path), file.sha256, file.bytes)) &&
		holds(at(frame), readFileSync(at(wasmPath(lock)))) &&
		Buffer.from(codecBytes(readFileSync(at(FOLIO_MODULE), 'utf8'))).equals(
			readFileSync(at(FOLIO_CODEC_OUT))
		)
	);
}

/**
 * Populates the interpreter a checkout needs: downloads the two files of the pinned phasm release,
 * checks each against the lock, and builds the tuned and unified files from them. A checkout that
 * already holds what the lock names is left alone.
 *
 * Set `DRUPFLARE_SKIP_RESTORE` to skip the whole step.
 *
 * @throws {BuildsmithError} `NetworkFailure` when a download, a digest or a build step fails.
 */
export async function restoreInterpreter(
	root: string,
	lock: InterpreterLock = interpreterLock()
): Promise<void> {
	if (process.env.DRUPFLARE_SKIP_RESTORE) return;
	if (!existsSync(join(root, SEAM))) return;
	try {
		if (restored(root, lock)) return;
		await Promise.all(lock.files.map((entry) => restoreEntry(root, lock, entry)));
		emitFrame(root, lock);
		emitTunedGlue(root, null);
		emitTunedInterpreter(root, lock);
		const mismatch = lockMismatch(emitUnified(root, lock), lock.unified);
		if (mismatch) throw new Error(`the build does not reproduce the lock: ${mismatch}`);
		emitFolioCodec(root);
		if (existsSync(join(root, glueFor('wasm64')))) emitTunedGlue(root, 'wasm64');
	} catch (cause) {
		throw new BuildsmithError(
			'NetworkFailure',
			`restore of the interpreter failed: ${cause instanceof Error ? cause.message : String(cause)}`,
			{
				stage: 'fetch',
				remedy: 'check the network and the release, then run the checkout again'
			}
		);
	}
}

/**
 * The lock for another phasm release: downloads its files into `work`, builds the unified module
 * from them and records every digest. It writes no lock; the caller decides where that goes.
 *
 * @throws {Error} when the release lacks the files or the pass cannot clone a named function.
 */
export async function repinInterpreter(
	release: string,
	work: string,
	held: InterpreterLock = interpreterLock()
): Promise<InterpreterLock> {
	// the tag arrives in a webhook payload and becomes part of a url
	if (!/^[\w.-]+$/.test(release)) {
		throw new BuildsmithError('PolicyDenied', `${JSON.stringify(release)} is not a tag`, {
			stage: 'inspect'
		});
	}
	const next: InterpreterLock = { ...held, release, files: [] };
	for (const path of [gluePath(held), wasmPath(held)]) {
		const body = await download(assetUrls(next, path));
		writeInside(work, path, body);
		next.files.push({ path, bytes: body.length, sha256: digest(body) });
	}
	emitTunedGlue(work, null);
	emitTunedInterpreter(work, next);
	next.unified = emitUnified(work, next);
	return next;
}
