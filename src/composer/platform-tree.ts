import { overlayFiles } from '../bake/overlay';
import type { Digest } from '../core/hash';
import type { Host, TreeHandle } from '../core/types';
import { readBytes } from '../storage/cas';
import { generatePlatformCheck, type PlatformLinks, type PlatformPackage } from './platform-check';

/**
 * The tree with its platform_check.php rewritten to check php alone, the way the worker's shipped
 * tree does. The wasm build stands in for extensions it lacks, such as curl and iconv, with
 * userland code that `extension_loaded` does not see, so the full check refuses a site the worker
 * serves. Returns the same handle when there is nothing to rewrite.
 */
export async function phpOnlyTree(
	tree: TreeHandle,
	host: Pick<Host, 'blobs' | 'trees'>
): Promise<TreeHandle> {
	const manifest = await host.trees.get(tree.digest);
	if (manifest === null) throw new Error(`the tree ${tree.digest} is not in the store`);
	const read = async (path: string) => {
		const digest = manifest.entries.find((e) => e.path === path)?.digest;
		return digest === undefined ? undefined : storedText(host.blobs, digest);
	};
	const root = JSON.parse((await read('composer.json')) ?? '{}') as PlatformLinks;
	const installed = JSON.parse((await read('vendor/composer/installed.json')) ?? '{}') as {
		packages?: PlatformPackage[];
		'dev-package-names'?: string[];
	};
	const check = generatePlatformCheck({
		packages: [
			{
				name: '__root__',
				require: root.require,
				replace: root.replace,
				provide: root.provide
			},
			...(installed.packages ?? [])
		],
		devPackageNames: installed['dev-package-names'],
		checkPlatform: 'php-only'
	});
	if (check === null) return tree;
	const next = await overlayFiles({ tree: manifest, blobs: host.blobs }, [
		{ path: 'vendor/composer/platform_check.php', bytes: new TextEncoder().encode(check) }
	]);
	return host.trees.put(next.tree.entries);
}

async function storedText(blobs: Host['blobs'], digest: Digest): Promise<string> {
	const bytes = await readBytes(blobs, digest);
	if (bytes === null) throw new Error(`the blob ${digest} is not in the store`);
	return new TextDecoder().decode(bytes);
}
