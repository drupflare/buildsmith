import type { PatchSet, PatchSpec } from '../composer/patches';
import { BuildsmithError } from '../core/errors';

/** A patch a lock replay needs. `path` is relative to the package root; the file is read by the caller. */
export interface LocalPatch {
	package: string;
	version: string;
	path: string;
}

/** A yarn berry patch hash. It is not a sha256, so it never sets `PatchSpec.sha256`. */
export interface YarnHash {
	package: string;
	version: string;
	hash: string;
}

export interface PackageManagerResult {
	set: PatchSet;
	local: LocalPatch[];
	yarnHashes: YarnHash[];
}

const PATCH_PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$)).+\.patch$/;

function refuse(
	message: string,
	code: 'UnsupportedFeature' | 'ExecutionRequired'
): BuildsmithError {
	return new BuildsmithError(code, message, {
		stage: 'resolve',
		remedy:
			code === 'ExecutionRequired'
				? 'run the package manager once to write the lock, then replay it'
				: 'use a plain npm package patch'
	});
}

/** Splits `name@version` at the last `@` that is not the first character, so scoped names work. */
function splitSpec(spec: string): { name: string; version: string } | undefined {
	const at = spec.lastIndexOf('@');
	if (at <= 0 || at === spec.length - 1) return undefined;
	return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

function localPatch(
	pkg: string,
	version: string,
	path: string,
	set: PatchSet,
	local: LocalPatch[]
) {
	if (!PATCH_PATH.test(path)) {
		throw refuse(`patch path ${path} must be a relative .patch file`, 'UnsupportedFeature');
	}
	const spec: PatchSpec = {
		description: `${pkg}@${version}`,
		url: `local:${path}`,
		depth: 1,
		source: 'package-manager'
	};
	set.set(pkg, [...(set.get(pkg) ?? []), spec]);
	local.push({ package: pkg, version, path });
}

/**
 * Reads `patchedDependencies` from a package.json, at the top level (Bun) or under `pnpm` (pnpm).
 * Keys are `name@version` and values are relative `.patch` paths. Depth is 1 and no digest is read.
 */
export function patchedDependenciesOf(packageJson: Record<string, unknown>): PackageManagerResult {
	const set: PatchSet = new Map();
	const local: LocalPatch[] = [];
	const pnpm = packageJson.pnpm;
	const pnpmMap =
		typeof pnpm === 'object' && pnpm !== null
			? (pnpm as Record<string, unknown>).patchedDependencies
			: undefined;
	const declared = packageJson.patchedDependencies ?? pnpmMap;
	if (declared === undefined) return { set, local, yarnHashes: [] };
	if (typeof declared !== 'object' || declared === null || Array.isArray(declared)) {
		throw refuse('patchedDependencies must map name@version to a path', 'UnsupportedFeature');
	}
	for (const [key, path] of Object.entries(declared)) {
		const spec = splitSpec(key);
		if (spec === undefined || typeof path !== 'string') {
			throw refuse(
				`patchedDependencies entry ${key} is not name@version`,
				'UnsupportedFeature'
			);
		}
		localPatch(spec.name, spec.version, path, set, local);
	}
	return { set, local, yarnHashes: [] };
}

/**
 * Reads yarn berry `patch:` descriptors, such as
 * `lodash@patch:lodash@npm%3A4.17.21#./.yarn/patches/lodash-npm-4.17.21.patch::version=4.17.21&hash=ab12`.
 * Refuses `builtin<...>` patches, which need yarn to run, and any inner protocol other than `npm:`.
 */
export function yarnPatchesOf(descriptors: readonly string[]): PackageManagerResult {
	const set: PatchSet = new Map();
	const local: LocalPatch[] = [];
	const yarnHashes: YarnHash[] = [];
	for (const descriptor of descriptors) {
		const at = descriptor.indexOf('@patch:');
		if (at <= 0) continue;
		const name = descriptor.slice(0, at);
		const rest = descriptor.slice(at + '@patch:'.length);
		const hashAt = rest.indexOf('#');
		if (hashAt < 0) throw refuse(`${descriptor} has no patch file`, 'UnsupportedFeature');
		const inner = decodeURIComponent(rest.slice(0, hashAt));
		const location = rest.slice(hashAt + 1);
		if (location.includes('builtin<')) {
			throw refuse(`${descriptor} is a yarn builtin patch`, 'ExecutionRequired');
		}
		const innerSpec = splitSpec(inner);
		if (
			innerSpec === undefined ||
			innerSpec.name !== name ||
			!innerSpec.version.startsWith('npm:')
		) {
			throw refuse(`${descriptor} uses a protocol other than npm`, 'UnsupportedFeature');
		}
		const version = innerSpec.version.slice('npm:'.length);
		const [path = '', params = ''] = location.split('::');
		localPatch(name, version, path.replace(/^\.\//, ''), set, local);
		const hash = /(?:^|&)hash=([^&]+)/.exec(params)?.[1];
		if (hash !== undefined) yarnHashes.push({ package: name, version, hash });
	}
	return { set, local, yarnHashes };
}
