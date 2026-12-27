import type { BlobStore, TreeEntry } from '../../core/types';
import { readBytes } from '../../storage/cas';
import type { Bundler } from '../../vite/types';

/** The virtual module the bundle starts from; it calls the entry and reports what it wrote. */
export const WRAPPER_ID = '\0buildsmith-entry';
/** Directory of the bundle's own modules in the isolate's module map. */
export const BUNDLE_DIR = '__buildsmith';
export const MAIN_MODULE = `${BUNDLE_DIR}/buildsmith-entry.js`;
/** Where the tree reads back inside the isolate, and where the job writes its files. */
export const ISOLATE_ROOT = '/bundle';
export const ISOLATE_OUT = '/tmp/out';
/** The writable copy of the tree the export runs on; `/bundle` is read-only in a Worker. */
export const ISOLATE_WORK = '/tmp/work';

const META = /import\.meta\.(url|dirname|filename)\b/;
const META_ALL = /import\.meta\.(url|dirname|filename)\b/g;
const EXTENSIONS = ['', '.js', '.mjs', '.cjs', '.json'];
const INDEXES = ['/index.js', '/index.mjs', '/index.json'];

/**
 * Bundles the entry module with the tree's own imports. Absolute ids (`/a/b.js`) are tree paths,
 * so the entry and the wrapper share one resolver. `import.meta.url` becomes the file's path under
 * `ISOLATE_WORK`, the writable copy the export runs on, so a script that finds its tree through the
 * URL writes into the copy.
 */
export async function bundleEntry(options: {
	bundler: Bundler;
	blobs: BlobStore;
	files: ReadonlyMap<string, TreeEntry>;
	entry: string;
	/** The export the wrapper calls; a JavaScript identifier, `default` by default. */
	exportName: string;
}): Promise<Record<string, string>> {
	const { bundler, blobs, files, entry, exportName } = options;
	const bytesOf = async (id: string) => {
		const digest = files.get(id.slice(1))?.digest;
		return digest === undefined ? null : readBytes(blobs, digest);
	};
	const hasFile = (path: string) => files.has(path);

	const resolveFile = (base: string): string | null => {
		for (const ext of EXTENSIONS) if (hasFile(base.slice(1) + ext)) return base + ext;
		for (const index of INDEXES) if (hasFile(base.slice(1) + index)) return base + index;
		return null;
	};

	const resolvePackage = async (name: string, importer: string): Promise<string | null> => {
		const parts = name.split('/');
		const pkgName = name.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? '');
		const sub = parts.slice(pkgName.split('/').length).join('/');
		for (let dir = dirOf(importer); ; dir = dirOf(dir)) {
			const pkgDir = join(dir, 'node_modules/' + pkgName);
			const pkgJson = files.has(pkgDir.slice(1) + '/package.json')
				? await readJson(await bytesOf(pkgDir + '/package.json'))
				: null;
			if (pkgJson !== null || files.has(pkgDir.slice(1) + '/index.js')) {
				const target = pkgJson === null ? null : exportTarget(pkgJson, sub);
				if (target !== null) {
					const hit = resolveFile(join(pkgDir, target));
					if (hit !== null) return hit;
				}
				if (sub === '') {
					const main =
						typeof pkgJson?.module === 'string' ? pkgJson.module : pkgJson?.main;
					const hit =
						(typeof main === 'string' ? resolveFile(join(pkgDir, main)) : null) ??
						resolveFile(pkgDir + '/index');
					if (hit !== null) return hit;
				} else {
					const hit = resolveFile(join(pkgDir, sub));
					if (hit !== null) return hit;
				}
			}
			if (dir === '/') return null;
		}
	};

	const treePlugin = {
		name: 'buildsmith-tree',
		// a null here would let rolldown resolve against the real disk, so a miss throws
		async resolveId(id: string, importer?: string) {
			if (id === WRAPPER_ID) return WRAPPER_ID;
			if (id.startsWith('node:')) return { id, external: true };
			const found = id.startsWith('/')
				? resolveFile(normalize(id))
				: id.startsWith('.')
					? resolveFile(join(importer === undefined ? '/' : dirOf(importer), id))
					: await resolvePackage(id, importer ?? '/');
			if (found === null)
				throw new Error(`cannot resolve ${id} from ${importer ?? entry} in the tree`);
			return found;
		},
		async load(id: string) {
			if (id === WRAPPER_ID) return { code: wrapperSource(entry, exportName) };
			const bytes = await bytesOf(id);
			if (bytes === null) throw new Error(`${id} is not in the tree`);
			const code = new TextDecoder().decode(bytes);
			return { code, moduleType: id.endsWith('.json') ? 'json' : 'js' };
		},
		// rolldown 1.5 ignores resolveImportMeta and keeps import.meta.url for the runtime, so the
		// text is replaced per module; a string that spells import.meta.url changes too
		transform(code: string, id: string) {
			if (!id.startsWith('/') || !META.test(code)) return null;
			const path = ISOLATE_WORK + id;
			const values: Record<string, string> = {
				url: JSON.stringify('file://' + path),
				dirname: JSON.stringify(ISOLATE_WORK + dirOf(id)),
				filename: JSON.stringify(path)
			};
			return { code: code.replace(META_ALL, (_, name: string) => values[name] ?? _) };
		}
	};

	const build = await bundler.rolldown({
		input: { 'buildsmith-entry': WRAPPER_ID },
		plugins: [treePlugin],
		logLevel: 'silent'
	});
	try {
		const { output } = await build.generate({
			format: 'esm',
			entryFileNames: `${BUNDLE_DIR}/[name].js`,
			chunkFileNames: `${BUNDLE_DIR}/[name]-[hash].js`
		});
		const chunks: Record<string, string> = {};
		for (const item of output as { type: string; fileName: string; code?: string }[]) {
			if (item.type === 'chunk' && typeof item.code === 'string') {
				chunks[item.fileName] = item.code;
			}
		}
		if (!(MAIN_MODULE in chunks)) throw new Error(`the bundle has no ${MAIN_MODULE} chunk`);
		return chunks;
	} finally {
		await build.close();
	}
}

/**
 * The isolate's first module. It copies the tree into the writable work directory, runs the entry
 * on that copy, and returns the files it wrote under `out`, the copy files it changed or added, and
 * the tree files it removed. File contents are base64 encoded.
 */
function wrapperSource(entry: string, exportName: string): string {
	return `import * as job from ${JSON.stringify('/' + entry)};
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

export default {
	async fetch(request) {
		const { root, work, out, env } = await request.json();
		const original = regularFiles(root, true);
		mkdirSync(work, { recursive: true });
		for (const [rel, bytes] of original) place(work, rel, bytes);
		let exitCode = 0;
		let error = null;
		try {
			const call = job[${JSON.stringify(exportName)}];
			if (typeof call !== 'function') {
				throw new Error(${JSON.stringify(`the entry has no ${exportName} export function`)});
			}
			process.chdir(work);
			await call({ root: work, out, env });
		} catch (caught) {
			exitCode = 1;
			error = String(caught && caught.stack ? caught.stack : caught);
		}
		const after = regularFiles(work, false);
		const changed = {};
		for (const [rel, bytes] of after) {
			const before = original.get(rel);
			if (before === undefined || !same(before, bytes)) changed[rel] = toBase64(bytes);
		}
		const removed = [...original.keys()].filter((rel) => !after.has(rel));
		return Response.json({ exitCode, error, files: collect(out + '/'), changed, removed });
	}
};

// a symlink is neither a file nor a directory here, so it is never followed
function regularFiles(base, skipEsm) {
	const found = new Map();
	const walk = (rel) => {
		let items;
		try {
			items = readdirSync(base + '/' + rel, { withFileTypes: true });
		} catch (error) {
			// a missing root is no files
			if (rel === '' && error.code === 'ENOENT') return;
			throw error;
		}
		for (const item of items) {
			const next = rel + item.name;
			if (skipEsm && rel === '' && item.name === '__buildsmith') continue;
			if (item.isDirectory()) walk(next + '/');
			else if (item.isFile()) found.set(next, readFileSync(base + '/' + next));
		}
	};
	walk('');
	return found;
}

function place(base, rel, bytes) {
	const at = rel.lastIndexOf('/');
	if (at > 0) mkdirSync(base + '/' + rel.slice(0, at), { recursive: true });
	writeFileSync(base + '/' + rel, bytes);
}

function same(a, b) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function collect(base) {
	const files = {};
	const walk = (rel) => {
		let items;
		try {
			items = readdirSync(base + rel, { withFileTypes: true });
		} catch (error) {
			// the entry may write nothing, so a missing output directory is no files
			if (rel === '' && error.code === 'ENOENT') return;
			throw error;
		}
		for (const item of items) {
			const next = rel + item.name;
			if (item.isDirectory()) walk(next + '/');
			else if (item.isFile()) files[next] = toBase64(readFileSync(base + next));
		}
	};
	walk('');
	return files;
}

function toBase64(bytes) {
	let text = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(text);
}
`;
}

async function readJson(bytes: Uint8Array | null): Promise<Record<string, unknown> | null> {
	if (bytes === null) return null;
	return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

/** The file a package's `exports` names for `sub` (`''` for the package root), or null. */
function exportTarget(pkg: Record<string, unknown>, sub: string): string | null {
	const exp = pkg.exports;
	if (exp === undefined) return null;
	const key = sub === '' ? '.' : './' + sub;
	const isSubpathMap =
		typeof exp === 'object' &&
		exp !== null &&
		!Array.isArray(exp) &&
		Object.keys(exp).some((k) => k.startsWith('.'));
	const target = isSubpathMap
		? (exp as Record<string, unknown>)[key]
		: sub === ''
			? exp
			: undefined;
	return condition(target);
}

function condition(value: unknown): string | null {
	if (typeof value === 'string') return value.replace(/^\.\//, '');
	if (typeof value !== 'object' || value === null) return null;
	for (const name of ['import', 'module', 'default', 'require']) {
		const hit = condition((value as Record<string, unknown>)[name]);
		if (hit !== null) return hit;
	}
	return null;
}

function dirOf(path: string): string {
	const at = path.lastIndexOf('/');
	return at <= 0 ? '/' : path.slice(0, at);
}

/** Joins a tree directory and a relative or absolute path, and normalises `.` and `..`. */
function join(base: string, rel: string): string {
	return normalize(rel.startsWith('/') ? rel : base + '/' + rel);
}

function normalize(path: string): string {
	const out: string[] = [];
	for (const part of path.split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') out.pop();
		else out.push(part);
	}
	return '/' + out.join('/');
}
