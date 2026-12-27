import { entryBytes, isRegularFile } from '../../bake/assets';
import type { BakeInput, BakedFile } from '../../bake/types';
import { BuildsmithError } from '../../core/errors';
import { sha256Hex } from '../../core/hash';

/** Where a loaded site finds the package, relative to the tree root. */
export const ANACHRON_MOUNT = 'vendor/drupflare/anachron';
const SOURCE = /^src\/.*\.(php|yml|twig|json)$/;
const PSR4_PREFIX = 'Drupflare\\Anachron\\';
const SETTINGS_FILE = 'drupflare-settings.php';

/** The package as the worker installed it: its version, its autoload block and its sources under `src/`. */
export interface AnachronPackage {
	version: string;
	autoload: { 'psr-4': Record<string, string>; files: string[] };
	/** Mount-relative paths, sorted. The settings override is not among them. */
	sources: { path: string; source: string }[];
}

/**
 * The settings override that sets anachron's switches. A tree with no Drupal 7 code leaves out
 * the legacy field access switch, so a shipped site runs the same code it would without it.
 */
export function anachronSettings(legacyFields = true): string {
	return [
		'<?php',
		"$GLOBALS['conf']['anachron_ignore_core_requirement'] = true;",
		"$GLOBALS['conf']['anachron_ignore_newer_equivalent_updates'] = true;",
		...(legacyFields ? ["$GLOBALS['conf']['anachron_legacy_field_access'] = true;"] : []),
		''
	].join('\n');
}

/** Reads the installed `@drupflare/anachron` package out of its tree. */
export async function readAnachronPackage(input: BakeInput): Promise<AnachronPackage> {
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const byPath = new Map(
		input.tree.entries.filter(isRegularFile).map((entry) => [entry.path, entry] as const)
	);
	const text = async (path: string) => {
		const entry = byPath.get(path);
		if (!entry) {
			throw new BuildsmithError('Unsatisfiable', `the anachron package has no ${path}`, {
				stage: 'plan',
				remedy: 'pass the tree of an installed @drupflare/anachron'
			});
		}
		return decoder.decode(await entryBytes(input, entry));
	};

	const sources: { path: string; source: string }[] = [];
	for (const path of byPath.keys()) {
		if (SOURCE.test(path)) sources.push({ path, source: await text(path) });
	}
	sources.sort((a, b) => (a.path < b.path ? -1 : 1));
	const { version } = JSON.parse(await text('package.json')) as { version: string };
	const { autoload } = JSON.parse(await text('composer.json')) as {
		autoload: { files: string[] };
	};
	return {
		version,
		autoload: {
			'psr-4': { [PSR4_PREFIX]: 'src/' },
			files: [SETTINGS_FILE, ...autoload.files]
		},
		sources
	};
}

/** The files a site that loads anachron runs from, at their tree paths under the mount. */
export function anachronMount(pkg: AnachronPackage, legacyFields: boolean): BakedFile[] {
	const encoder = new TextEncoder();
	return [{ path: SETTINGS_FILE, source: anachronSettings(legacyFields) }, ...pkg.sources].map(
		({ path, source }) => ({ path: `${ANACHRON_MOUNT}/${path}`, bytes: encoder.encode(source) })
	);
}

/**
 * The PHP that loads the mounted package from a settings file, where `$app_root` and
 * `$class_loader` are in scope. It does what the worker's settings override does for a delivered
 * package: the PSR-4 root, then each autoload file in composer's order.
 */
export function anachronLoadPhp(pkg: AnachronPackage): string {
	const [prefix, dir] = Object.entries(pkg.autoload['psr-4'])[0] ?? [PSR4_PREFIX, 'src/'];
	const files = pkg.autoload.files.map((file) => JSON.stringify(file));
	return [
		`$class_loader->addPsr4(${JSON.stringify(prefix)}, $app_root . ${JSON.stringify(`/${ANACHRON_MOUNT}/${dir}`)});`,
		`foreach ([${files.join(', ')}] as $file) {`,
		`\trequire_once $app_root . ${JSON.stringify(`/${ANACHRON_MOUNT}/`)} . $file;`,
		'}',
		''
	].join('\n');
}

/**
 * Packs anachron's PHP into `anachron.json`, which a site fetches when it first takes legacy code.
 * The input is the `@drupflare/anachron` package as the worker installed it, so its version is the
 * one the worker names.
 */
export async function bakeAnachronAsset(input: BakeInput): Promise<BakedFile> {
	const pkg = await readAnachronPackage(input);
	const encoder = new TextEncoder();
	const files = [{ path: SETTINGS_FILE, source: anachronSettings(true) }, ...pkg.sources]
		.map(({ path, source }) => ({
			path: `${ANACHRON_MOUNT}/${path}`,
			hash: sha256Hex(encoder.encode(source)),
			source
		}))
		.sort((a, b) => (a.path < b.path ? -1 : 1));
	const asset = {
		version: pkg.version,
		mount: ANACHRON_MOUNT,
		autoload: pkg.autoload,
		files
	};
	return { path: 'anachron.json', bytes: encoder.encode(JSON.stringify(asset)) };
}
