import { parseUnifiedDiff } from '../archive/patch';
import type { PatchSet, PatchSpec } from '../composer/patches';
import { BuildsmithError } from '../core/errors';

/** A patch file from the project's `patches/` folder, with its text read by the caller. */
export interface PatchPackageFile {
	/** The file name, such as `react-native+0.72.0+002+fix-touchable-opacity.patch`. */
	fileName: string;
	text: string;
}

export interface PatchPackageResult {
	set: PatchSet;
	/** The local patch files a replay needs, keyed by their `patches/` path. */
	local: { package: string; version: string; path: string; text: string }[];
}

/**
 * Reads `patches/<name>+<version>.patch` files, with an optional `+NNN+label` sequence, as
 * patch-package writes them. A scoped name keeps its scope separator as `+` (`@types+node+14.0.0.patch`
 * patches `@types/node`), and `++` separates a nested dependency from its parent (`a++b+1.0.0.patch`
 * patches `b` under `a`). The set is keyed by the package path (`@types/node`, `a/b`). Patches are
 * depth 1 and have no digest. `installed` maps a package path to its locked version; a patch for
 * another version is refused. A `.dev` patch or a name that does not parse throws
 * `UnsupportedFeature`.
 */
export function patchPackageSet(
	files: readonly PatchPackageFile[],
	installed: Readonly<Record<string, string>> = {}
): PatchPackageResult {
	const ordered: {
		package: string;
		version: string;
		sequence: number;
		file: PatchPackageFile;
	}[] = [];
	for (const file of files) {
		const parsedName = parseFileName(file.fileName);
		if (!parsedName) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`${file.fileName} is not a patch-package name`,
				{
					stage: 'resolve',
					remedy: 'rename the patch to name+version.patch; dev patches are not read'
				}
			);
		}
		const { name, version, sequence } = parsedName;
		const locked = installed[name];
		if (locked !== undefined && locked !== version) {
			throw new BuildsmithError(
				'Unsatisfiable',
				`${file.fileName} patches ${name} ${version}, but ${locked} is installed`,
				{ stage: 'resolve', remedy: 'regenerate the patch for the installed version' }
			);
		}
		const parsed = parseUnifiedDiff(file.text);
		if (!parsed.ok) {
			throw new BuildsmithError('Unsatisfiable', `${file.fileName}: ${parsed.reason}`, {
				stage: 'resolve',
				remedy: 'regenerate the patch as a git-style unified diff'
			});
		}
		ordered.push({
			package: name,
			version,
			sequence,
			file
		});
	}
	ordered.sort(
		(a, b) =>
			a.package.localeCompare(b.package) ||
			a.sequence - b.sequence ||
			a.file.fileName.localeCompare(b.file.fileName)
	);
	const set: PatchSet = new Map();
	const local: PatchPackageResult['local'] = [];
	for (const { package: name, version, file } of ordered) {
		const list = set.get(name) ?? [];
		const path = `patches/${file.fileName}`;
		const spec: PatchSpec = {
			description: file.fileName,
			url: `local:${path}`,
			depth: 1,
			source: 'patch-package'
		};
		list.push(spec);
		set.set(name, list);
		local.push({ package: name, version, path, text: file.text });
	}
	return { set, local };
}

const SCOPED = /^@([^+@/]+)\+([^+@/]+)$/;
const PLAIN = /^[^+@/]+$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.-]*$/;

function parseFileName(
	fileName: string
): { name: string; version: string; sequence: number } | undefined {
	if (!fileName.endsWith('.patch')) return undefined;
	let stem = fileName.slice(0, -'.patch'.length);
	let sequence = 0;
	const sequenced = /^(.*?)\+(\d{3})\+[A-Za-z0-9._-]+$/.exec(stem);
	if (sequenced) {
		stem = sequenced[1] as string;
		sequence = Number(sequenced[2]);
	}
	const at = stem.lastIndexOf('+');
	if (at <= 0) return undefined;
	const version = stem.slice(at + 1);
	if (!VERSION.test(version) || version.endsWith('.dev')) return undefined;
	const names: string[] = [];
	for (const part of stem.slice(0, at).split('++')) {
		const scoped = SCOPED.exec(part);
		if (scoped) names.push(`@${scoped[1]}/${scoped[2]}`);
		else if (PLAIN.test(part)) names.push(part);
		else return undefined;
	}
	return { name: names.join('/'), version, sequence };
}
