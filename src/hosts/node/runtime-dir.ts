import { execFileSync } from 'node:child_process';
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	rmdirSync,
	writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import type { BakedFile } from '../../bake/types';
import { BuildsmithError } from '../../core/errors';
import { sha256Hex } from '../../core/hash';

/** a path a payload owns: one file, or a directory the payload replaces as a whole */
export interface OwnedPath {
	path: string;
	dir?: boolean;
}

export interface RuntimeWriteOptions {
	owned: readonly OwnedPath[];
	/** the checkout's tracked files, relative to root; defaults to what git lists */
	tracked?: ReadonlySet<string>;
	/** paths or directories left as they are: nothing under them is written or removed */
	keep?: readonly string[];
}

export interface RuntimeWriteReport {
	written: string[];
	removed: string[];
	/** tracked files the payload carries that already exist; they are left as they are */
	kept: string[];
	/** kept files whose bytes differ from the payload's copy */
	drifted: string[];
	/** payload files that the `keep` option left as they are */
	held: string[];
}

const STAGE_PREFIX = '.runtime-stage-';

/**
 * Writes a payload into a checkout. Owned directories are replaced as a whole, so a file the payload
 * dropped does not survive; tracked files are never removed, and a tracked file the payload carries
 * keeps its local bytes. Every new byte is staged before the tree changes, and a failed move undoes
 * the moves already made.
 *
 * @throws {BuildsmithError} Conflict for a path outside the owned set, a link on the way to a file,
 *   a file where a directory is needed, or a move that fails (the tree is then as it was).
 */
export function writeRuntime(
	root: string,
	files: readonly BakedFile[],
	options: RuntimeWriteOptions
): RuntimeWriteReport {
	const tracked = options.tracked ?? gitTrackedFiles(root);
	const owned = options.owned;
	const keep = options.keep ?? [];
	for (const o of owned) {
		if (!safeRelative(o.path)) throw conflict(`owned path ${o.path} is not a relative path`);
	}
	for (const k of keep) {
		if (!safeRelative(k)) throw conflict(`keep path ${k} is not a relative path`);
	}
	const held = (rel: string) => keep.some((k) => rel === k || rel.startsWith(`${k}/`));

	const carried = new Map<string, BakedFile>();
	for (const file of files) {
		if (!safeRelative(file.path))
			throw conflict(`payload file ${file.path} is not a relative path`);
		if (carried.has(file.path)) throw conflict(`the payload lists ${file.path} twice`);
		if (!owned.some((o) => ownsPath(o, file.path))) {
			throw conflict(`payload file ${file.path} is outside the paths the payload owns`);
		}
		carried.set(file.path, file);
	}

	const removals = new Set<string>();
	for (const o of owned) {
		assertNoLinks(root, o.path);
		const candidates = o.dir ? listFiles(root, o.path) : [o.path];
		for (const rel of candidates) {
			const kind = entryKind(join(root, rel));
			if (kind === 'missing' || kind === 'dir') continue;
			if (!tracked.has(rel) && !carried.has(rel) && !held(rel)) removals.add(rel);
		}
	}

	const writes: BakedFile[] = [];
	const kept: string[] = [];
	const drifted: string[] = [];
	const heldFiles: string[] = [];
	for (const file of [...carried.values()].sort((a, b) => byPath(a.path, b.path))) {
		if (held(file.path)) {
			heldFiles.push(file.path);
			continue;
		}
		assertNoLinks(root, file.path);
		const abs = join(root, file.path);
		const kind = entryKind(abs);
		if (kind === 'dir') throw conflict(`${file.path} is a directory; the payload needs a file`);
		if (kind === 'file' && tracked.has(file.path)) {
			kept.push(file.path);
			if (sha256Hex(readFileSync(abs)) !== sha256Hex(file.bytes)) drifted.push(file.path);
			continue;
		}
		writes.push(file);
	}

	const stage = mkdtempSync(join(root, STAGE_PREFIX));
	try {
		writes.forEach((file, i) => writeFileSync(join(stage, String(i)), file.bytes));
		mkdirSync(join(stage, 'trash'));
	} catch (cause) {
		rmSync(stage, { recursive: true, force: true });
		throw new BuildsmithError(
			'Conflict',
			`staging the payload failed: ${(cause as Error).message}`,
			{
				stage: 'layout',
				cause
			}
		);
	}

	const removed = [...removals].sort(byPath);
	commit(root, stage, writes, removed);
	for (const o of owned) if (o.dir) pruneEmpty(root, o.path, held);

	return {
		written: writes.map((f) => f.path),
		removed,
		kept,
		drifted,
		held: heldFiles
	};
}

/**
 * The tracked files of a checkout, relative to it. A directory outside git has none; a git checkout
 * whose listing fails throws, because guessing which files are tracked could remove one.
 */
export function gitTrackedFiles(root: string): Set<string> {
	try {
		execFileSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], {
			stdio: 'ignore'
		});
	} catch {
		return new Set();
	}
	const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], {
		encoding: 'utf8',
		maxBuffer: 1 << 26
	});
	return new Set(out.split('\0').filter(Boolean));
}

/** the branch a checkout is on, which `DRUPFLARE_DEV_BRANCH` overrides; master when git cannot say */
export function checkoutBranch(
	root: string,
	env: Record<string, string | undefined> = process.env
): string {
	const named = env.DRUPFLARE_DEV_BRANCH?.trim();
	if (named) return named;
	try {
		return execFileSync('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore']
		}).trim();
	} catch {
		return 'master';
	}
}

/** moves every removal and every replaced file into the stage, then the staged files into place */
function commit(root: string, stage: string, writes: BakedFile[], removals: string[]): void {
	const trash = join(stage, 'trash');
	const undo: (() => void)[] = [];
	let trashed = 0;
	const moveToTrash = (abs: string) => {
		const to = join(trash, String(trashed++));
		renameSync(abs, to);
		undo.push(() => renameSync(to, abs));
	};
	try {
		for (const rel of removals) moveToTrash(join(root, rel));
		writes.forEach((file, i) => {
			const abs = join(root, file.path);
			for (const dir of missingDirs(root, file.path)) {
				mkdirSync(dir);
				undo.push(() => rmdirSync(dir));
			}
			if (entryKind(abs) !== 'missing') moveToTrash(abs);
			renameSync(join(stage, String(i)), abs);
			undo.push(() => rmSync(abs, { force: true }));
		});
	} catch (cause) {
		const stuck: string[] = [];
		for (const step of undo.reverse()) {
			try {
				step();
			} catch (e) {
				stuck.push((e as Error).message);
			}
		}
		if (stuck.length) {
			throw new BuildsmithError(
				'Conflict',
				`writing the payload failed and ${stuck.length} file(s) could not be put back; ` +
					`the old files are in ${trash}`,
				{ stage: 'layout', cause, detail: { stuck } }
			);
		}
		rmSync(stage, { recursive: true, force: true });
		throw new BuildsmithError(
			'Conflict',
			`writing the payload failed and the tree is as it was: ${(cause as Error).message}`,
			{ stage: 'layout', cause, retrySafe: true }
		);
	}
	rmSync(stage, { recursive: true, force: true });
}

type Kind = 'missing' | 'dir' | 'file' | 'link';

function entryKind(abs: string): Kind {
	const st = lstatSync(abs, { throwIfNoEntry: false });
	if (st === undefined) return 'missing';
	if (st.isSymbolicLink()) return 'link';
	return st.isDirectory() ? 'dir' : 'file';
}

/** refuses when any component from root down to rel is a link, or a non-directory above the leaf */
function assertNoLinks(root: string, rel: string): void {
	const parts = rel.split('/');
	let at = root;
	for (let i = 0; i < parts.length; i++) {
		at = join(at, parts[i]!);
		const kind = entryKind(at);
		if (kind === 'missing') return;
		const seen = parts.slice(0, i + 1).join('/');
		if (kind === 'link') {
			throw conflict(`${seen} is a link; the payload does not write through links`);
		}
		if (i < parts.length - 1 && kind !== 'dir') throw conflict(`${seen} is not a directory`);
	}
}

/** every file and link under rel, sorted, which an owned directory may hold */
function listFiles(root: string, rel: string): string[] {
	const abs = join(root, rel);
	if (entryKind(abs) !== 'dir') return [];
	const out: string[] = [];
	const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
		byPath(a.name, b.name)
	);
	for (const entry of entries) {
		const child = `${rel}/${entry.name}`;
		if (entry.isDirectory()) out.push(...listFiles(root, child));
		else out.push(child);
	}
	return out;
}

/** the directories between root and a file that do not exist yet, outermost first */
function missingDirs(root: string, rel: string): string[] {
	const out: string[] = [];
	for (const dir of ancestors(rel)) {
		if (entryKind(join(root, dir)) === 'missing') out.push(join(root, dir));
	}
	return out;
}

/** removes the directories under rel that are empty once the payload is in place */
function pruneEmpty(root: string, rel: string, held: (rel: string) => boolean): void {
	const abs = join(root, rel);
	if (entryKind(abs) !== 'dir' || held(rel)) return;
	for (const entry of readdirSync(abs, { withFileTypes: true })) {
		if (entry.isDirectory()) pruneEmpty(root, `${rel}/${entry.name}`, held);
	}
	if (readdirSync(abs).length === 0) rmdirSync(abs);
}

function ownsPath(owned: OwnedPath, rel: string): boolean {
	return rel === owned.path || (owned.dir === true && rel.startsWith(`${owned.path}/`));
}

function ancestors(rel: string): string[] {
	const parts = rel.split('/');
	const out: string[] = [];
	for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
	return out;
}

function safeRelative(path: string): boolean {
	if (path === '' || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
		return false;
	}
	return path.split('/').every((p) => p !== '' && p !== '.' && p !== '..');
}

function byPath(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function conflict(message: string): BuildsmithError {
	return new BuildsmithError('Conflict', message, { stage: 'layout' });
}
