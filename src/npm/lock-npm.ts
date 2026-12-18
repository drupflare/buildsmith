import { BuildsmithError } from '../core/errors';
import {
	binMap,
	lockedPackage,
	splitLocation,
	stringList,
	stringMap,
	type NpmLockedPackage,
	type NpmWorkspace,
	type ParsedNpmLock
} from './lock';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

function mismatch(message: string): BuildsmithError {
	return new BuildsmithError('LockMismatch', message, {
		stage: 'inspect',
		remedy: 'regenerate package-lock.json with npm install --package-lock-only'
	});
}

/**
 * Reads a package-lock.json of lockfileVersion 2 or 3 into the shared lock shape. The `packages`
 * map is the only source; the version 2 `dependencies` tree is ignored. A package under a
 * workspace directory keeps its full location, and a `link: true` entry becomes a `link` package
 * that takes its `bin` from the workspace entry it points at. An entry with no `node_modules`
 * segment is a workspace source and is listed in `workspaces`, not installed.
 *
 * Throws `UnsupportedFeature` for lockfileVersion 1 or an unknown version, and `LockMismatch` for
 * text that is not JSON, a missing `packages` map or an entry without a version.
 */
export function parsePackageLock(input: string | unknown): ParsedNpmLock {
	let doc: unknown = input;
	if (typeof input === 'string') {
		try {
			doc = JSON.parse(input);
		} catch (cause) {
			throw new BuildsmithError('LockMismatch', 'package-lock.json is not valid JSON', {
				stage: 'inspect',
				remedy: 'regenerate package-lock.json',
				cause
			});
		}
	}
	if (!isObject(doc)) throw mismatch('package-lock.json is not a JSON object');
	const version = doc.lockfileVersion;
	if (version !== 2 && version !== 3) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			`package-lock.json lockfileVersion ${String(version)} is not read; only 2 and 3 are`,
			{
				stage: 'inspect',
				remedy: 'run npm install with npm 7 or newer to upgrade the lock to version 3'
			}
		);
	}
	if (!isObject(doc.packages)) throw mismatch('package-lock.json has no packages map');
	const entries = doc.packages;
	const rootEntry = isObject(entries['']) ? entries[''] : {};

	const packages: NpmLockedPackage[] = [];
	const workspaces: NpmWorkspace[] = [];
	for (const location of Object.keys(entries).sort()) {
		if (location === '') continue;
		const raw = entries[location];
		if (!isObject(raw)) throw mismatch(`entry ${JSON.stringify(location)} is not an object`);
		const { names } = splitLocation(location);
		if (names.length === 0) {
			const name =
				typeof raw.name === 'string' ? raw.name : (location.split('/').pop() ?? '');
			workspaces.push({
				path: location,
				name,
				dependencies: stringMap(raw.dependencies),
				devDependencies: stringMap(raw.devDependencies),
				optionalDependencies: stringMap(raw.optionalDependencies),
				peerDependencies: stringMap(raw.peerDependencies)
			});
			continue;
		}
		const name = names[names.length - 1]!;
		const resolved = typeof raw.resolved === 'string' ? raw.resolved : undefined;
		const entryVersion = typeof raw.version === 'string' ? raw.version : undefined;
		const shared: Partial<NpmLockedPackage> = {
			packageName: typeof raw.name === 'string' ? raw.name : name,
			bundled: raw.inBundle === true,
			dev: raw.dev === true,
			optional: raw.optional === true,
			peer: raw.peer === true,
			devOptional: raw.devOptional === true,
			os: stringList(raw.os),
			cpu: stringList(raw.cpu),
			libc: stringList(raw.libc),
			hasInstallScript: raw.hasInstallScript === true,
			dependencies: stringMap(raw.dependencies),
			optionalDependencies: stringMap(raw.optionalDependencies),
			peerDependencies: stringMap(raw.peerDependencies),
			optionalPeers: optionalPeers(raw.peerDependenciesMeta)
		};
		if (raw.link === true) {
			if (resolved === undefined) throw mismatch(`link ${location} has no resolved target`);
			const target = isObject(entries[resolved]) ? entries[resolved] : {};
			packages.push(
				lockedPackage({
					...shared,
					location,
					name,
					version:
						entryVersion ??
						(typeof target.version === 'string' ? target.version : '0.0.0'),
					kind: 'link',
					resolved,
					bin: binMap(target.bin, name)
				})
			);
			continue;
		}
		if (entryVersion === undefined) throw mismatch(`entry ${location} has no version`);
		const integrity = typeof raw.integrity === 'string' ? raw.integrity : undefined;
		const tarball = resolved === undefined || /^https?:\/\//.test(resolved);
		packages.push(
			lockedPackage({
				...shared,
				location,
				name,
				version: entryVersion,
				kind: tarball ? 'tarball' : 'unsupported',
				...(resolved !== undefined ? { resolved } : {}),
				...(integrity !== undefined ? { integrity } : {}),
				...(tarball ? {} : { reason: `${schemeOf(resolved)} sources are not installed` }),
				bin: binMap(raw.bin, typeof raw.name === 'string' ? raw.name : name)
			})
		);
	}

	return {
		format: 'package-lock',
		lockfileVersion: version,
		root: {
			...(typeof rootEntry.name === 'string' ? { name: rootEntry.name } : {}),
			...(typeof rootEntry.version === 'string' ? { version: rootEntry.version } : {}),
			dependencies: stringMap(rootEntry.dependencies),
			devDependencies: stringMap(rootEntry.devDependencies),
			optionalDependencies: stringMap(rootEntry.optionalDependencies),
			peerDependencies: stringMap(rootEntry.peerDependencies)
		},
		packages,
		workspaces
	};
}

function optionalPeers(meta: unknown): string[] {
	if (!isObject(meta)) return [];
	return Object.entries(meta)
		.filter(([, value]) => isObject(value) && value.optional === true)
		.map(([name]) => name);
}

function schemeOf(resolved: string): string {
	const match = /^([a-z][a-z0-9+.-]*):/i.exec(resolved);
	return match ? `${match[1]}:` : 'non-registry';
}
