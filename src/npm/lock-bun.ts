import { BuildsmithError } from '../core/errors';
import {
	binMap,
	locationOf,
	lockedPackage,
	markFlags,
	splitLocation,
	stringList,
	stringMap,
	type NpmLockedPackage,
	type NpmWorkspace,
	type ParsedNpmLock,
	type RootEdge
} from './lock';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const TOP_KEYS = new Set([
	'lockfileVersion',
	'configVersion',
	'workspaces',
	'packages',
	'overrides',
	'trustedDependencies',
	'catalog',
	'catalogs'
]);
const META_KEYS = new Set([
	'dependencies',
	'devDependencies',
	'optionalDependencies',
	'peerDependencies',
	'optionalPeers',
	'bin',
	'os',
	'cpu',
	'libc',
	'hasInstallScript',
	'bundled'
]);
const OTHER_SOURCE = /^(github|git|git\+[a-z]+|file|link|folder|tarball|https?|root):/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/;

function mismatch(message: string): BuildsmithError {
	return new BuildsmithError('LockMismatch', message, {
		stage: 'inspect',
		remedy: 'regenerate bun.lock with bun install'
	});
}

function unsupported(message: string): BuildsmithError {
	return new BuildsmithError('UnsupportedFeature', message, {
		stage: 'inspect',
		remedy: 'replay a lock that uses only registry packages and workspaces'
	});
}

/**
 * Turns JSONC into JSON: removes `//` and block comments and the commas Bun writes before a
 * closing `}` or `]`. String contents are never touched.
 */
export function stripJsonc(text: string): string {
	let out = '';
	let i = 0;
	const skipTrivia = (from: number): number => {
		let at = from;
		for (;;) {
			const c = text[at];
			if (c === ' ' || c === '\t' || c === '\n' || c === '\r') at++;
			else if (c === '/' && text[at + 1] === '/') {
				while (at < text.length && text[at] !== '\n') at++;
			} else if (c === '/' && text[at + 1] === '*') {
				const end = text.indexOf('*/', at + 2);
				at = end === -1 ? text.length : end + 2;
			} else return at;
		}
	};
	while (i < text.length) {
		const c = text[i]!;
		if (c === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
			out += text.slice(i, j + 1);
			i = j + 1;
		} else if (c === ',') {
			const next = text[skipTrivia(i + 1)];
			if (next !== '}' && next !== ']') out += c;
			i++;
		} else if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
			i = skipTrivia(i);
		} else {
			out += c;
			i++;
		}
	}
	return out;
}

/** Splits a bun.lock package key into package names: `@s/a/b` is `@s/a` with `b` nested in it. */
function keyNames(key: string): string[] {
	const parts = key.split('/');
	const names: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		if (part.startsWith('@')) names.push(`${part}/${parts[++i] ?? ''}`);
		else names.push(part);
	}
	return names;
}

/**
 * Reads a bun.lock (JSONC text, lockfileVersion 1 or 2) into the shared lock shape.
 *
 * Shape, from the lock files of the Drupflare repositories and Bun 1.4.4 output: `workspaces`
 * maps a path (`""` for the root) to that member's manifest fields, and `packages` maps an install
 * path made of package names (`a`, `@s/n`, `parent/child` for a nested copy) to a tuple. A registry
 * package is `[id, registry, meta, integrity]` where `id` is `name@version`, `registry` is `""`
 * for the default registry, and `meta` holds the dependency maps, `bin`, `os`, `cpu`, `libc`,
 * `hasInstallScript` and `bundled`. A workspace member is the one-element tuple
 * `["name@workspace:path"]`. A key is not the same as the id for an alias.
 *
 * The lock records no `dev` or `optional` flags, so they are computed from the workspaces'
 * dependency kinds. `os`, `cpu` and `libc` are a string or a list; `"none"` stands for a platform
 * Bun does not know and matches nothing.
 *
 * A key that starts with a workspace member's name (`a/is-number`) is a copy nested in that
 * member's own `node_modules` (`packages/a/node_modules/is-number`), as Bun 1.4.5 lays it out.
 *
 * Throws `UnsupportedFeature` for a lockfileVersion other than 1 or 2 and for a top-level key,
 * tuple shape or `meta` field the reader does not know; `LockMismatch` for text that is not JSONC or a malformed entry. A git, file or link source is
 * read as an `unsupported` package, which an install skips with a warning.
 */
export function parseBunLock(input: string | unknown): ParsedNpmLock {
	let doc: unknown = input;
	if (typeof input === 'string') {
		try {
			doc = JSON.parse(stripJsonc(input));
		} catch (cause) {
			throw new BuildsmithError('LockMismatch', 'bun.lock is not valid JSONC', {
				stage: 'inspect',
				remedy: 'regenerate bun.lock with bun install',
				cause
			});
		}
	}
	if (!isObject(doc)) throw mismatch('bun.lock is not an object');
	const version = doc.lockfileVersion;
	if (version !== 1 && version !== 2) {
		throw unsupported(
			`bun.lock lockfileVersion ${String(version)} is not read; only 1 and 2 are`
		);
	}
	for (const key of Object.keys(doc)) {
		if (!TOP_KEYS.has(key))
			throw unsupported(`bun.lock top-level key ${JSON.stringify(key)} is not read`);
	}
	if (!isObject(doc.workspaces) || !isObject(doc.packages)) {
		throw mismatch('bun.lock has no workspaces or packages map');
	}
	const workspaceEntries = doc.workspaces;
	const rootSpec = isObject(workspaceEntries['']) ? workspaceEntries[''] : {};
	const workspaces: NpmWorkspace[] = [];
	for (const [path, raw] of Object.entries(workspaceEntries)) {
		if (path === '' || !isObject(raw)) continue;
		if (typeof raw.name !== 'string') throw mismatch(`workspace ${path} has no name`);
		workspaces.push({
			path,
			name: raw.name,
			dependencies: stringMap(raw.dependencies),
			devDependencies: stringMap(raw.devDependencies),
			optionalDependencies: stringMap(raw.optionalDependencies),
			peerDependencies: stringMap(raw.peerDependencies)
		});
	}
	const memberPaths = new Map(workspaces.map((member) => [member.name, member.path] as const));

	const packages: NpmLockedPackage[] = [];
	for (const [key, tuple] of Object.entries(doc.packages)) {
		const names = keyNames(key);
		// a key under a workspace member's name installs in that member's own node_modules
		const member = names.length > 1 ? memberPaths.get(names[0]!) : undefined;
		const location =
			member === undefined ? locationOf(names) : locationOf(names.slice(1), member);
		if (
			splitLocation(location).names.length !==
			names.length - (member === undefined ? 0 : 1)
		) {
			throw mismatch(`package key ${JSON.stringify(key)} is not a package path`);
		}
		const name = names[names.length - 1]!;
		if (!Array.isArray(tuple) || typeof tuple[0] !== 'string') {
			throw unsupported(`bun.lock package ${key} has a tuple the reader does not know`);
		}
		const id = tuple[0];
		const at = id.lastIndexOf('@');
		if (at <= 0) throw mismatch(`package ${key} has the id ${JSON.stringify(id)}`);
		const packageName = id.slice(0, at);
		const spec = id.slice(at + 1);

		if (spec.startsWith('workspace:')) {
			const path = spec.slice('workspace:'.length);
			const member = workspaceEntries[path];
			if (tuple.length !== 1 || !isObject(member)) {
				throw mismatch(`workspace package ${key} does not match a workspaces entry`);
			}
			packages.push(
				lockedPackage({
					location,
					name,
					packageName,
					version: typeof member.version === 'string' ? member.version : '0.0.0',
					kind: 'link',
					resolved: path,
					bin: binMap(member.bin, packageName)
				})
			);
			continue;
		}
		if (OTHER_SOURCE.test(spec)) {
			packages.push(
				lockedPackage({
					location,
					name,
					packageName,
					version: spec,
					kind: 'unsupported',
					reason: `${spec.split(':')[0]} sources are not installed`
				})
			);
			continue;
		}
		if (!VERSION.test(spec) || tuple.length !== 4 || !isObject(tuple[2])) {
			throw unsupported(
				`bun.lock package ${key} (${id}) has a shape the reader does not know`
			);
		}
		const meta = tuple[2];
		for (const field of Object.keys(meta)) {
			if (!META_KEYS.has(field)) {
				throw unsupported(`bun.lock package ${key} has the field ${JSON.stringify(field)}`);
			}
		}
		const registry = typeof tuple[1] === 'string' && tuple[1] !== '' ? tuple[1] : undefined;
		const integrity = typeof tuple[3] === 'string' && tuple[3] !== '' ? tuple[3] : undefined;
		packages.push(
			lockedPackage({
				location,
				name,
				packageName,
				version: spec,
				kind: 'tarball',
				...(registry ? { registry } : {}),
				...(integrity ? { integrity } : {}),
				bundled: meta.bundled === true,
				os: stringList(meta.os),
				cpu: stringList(meta.cpu),
				libc: stringList(meta.libc),
				bin: binMap(meta.bin, packageName),
				hasInstallScript: meta.hasInstallScript === true,
				dependencies: stringMap(meta.dependencies),
				optionalDependencies: stringMap(meta.optionalDependencies),
				peerDependencies: stringMap(meta.peerDependencies),
				optionalPeers: stringList(meta.optionalPeers)
			})
		);
	}
	packages.sort((a, b) => (a.location < b.location ? -1 : a.location > b.location ? 1 : 0));

	const roots: RootEdge[] = [];
	for (const [path, raw] of Object.entries(workspaceEntries)) {
		if (!isObject(raw)) continue;
		const from = path;
		for (const name of Object.keys(stringMap(raw.dependencies)))
			roots.push({ from, name, kind: 'prod' });
		for (const name of Object.keys(stringMap(raw.peerDependencies)))
			roots.push({ from, name, kind: 'prod' });
		for (const name of Object.keys(stringMap(raw.devDependencies)))
			roots.push({ from, name, kind: 'dev' });
		for (const name of Object.keys(stringMap(raw.optionalDependencies))) {
			roots.push({ from, name, kind: 'optional' });
		}
	}
	for (const member of workspaces) roots.push({ from: '', name: member.name, kind: 'prod' });
	markFlags(packages, roots);

	return {
		format: 'bun.lock',
		lockfileVersion: version,
		root: {
			...(typeof rootSpec.name === 'string' ? { name: rootSpec.name } : {}),
			...(typeof rootSpec.version === 'string' ? { version: rootSpec.version } : {}),
			dependencies: stringMap(rootSpec.dependencies),
			devDependencies: stringMap(rootSpec.devDependencies),
			optionalDependencies: stringMap(rootSpec.optionalDependencies),
			peerDependencies: stringMap(rootSpec.peerDependencies)
		},
		packages,
		workspaces
	};
}
