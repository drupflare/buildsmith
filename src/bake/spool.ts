import type { FetchLike } from './payload';

/** the worker script spool answers at the site root, which holds no pack */
const SPOOL_SW_PATH = '/spool-sw.js';

/** the spool library's version, which names the directory of its page scripts */
export function spoolVersion(packageJson: string): string {
	return (JSON.parse(packageJson) as { version: string }).version;
}

/** the URL paths of the worker script and the two page scripts of one library version */
export function spoolPaths(version: string): string[] {
	const dir = `/.spool/${encodeURIComponent(version)}`;
	return [SPOOL_SW_PATH, `${dir}/client.js`, `${dir}/navigate.js`];
}

/** the spool files as a running worker answers them, keyed by URL path */
export async function fetchSpool(
	origin: string,
	paths: readonly string[],
	fetcher: FetchLike
): Promise<Map<string, Uint8Array>> {
	const files = new Map<string, Uint8Array>();
	for (const path of paths) {
		const res = await fetcher(`${origin}${path}`);
		if (res.status !== 200) throw new Error(`the worker answered ${path} with ${res.status}`);
		files.set(path, new Uint8Array(await res.arrayBuffer()));
	}
	return files;
}

/** the version directories under `assets/.spool` that a library upgrade leaves behind */
export function staleSpoolVersions(names: readonly string[], keep: string): string[] {
	return names.filter((name) => name !== keep);
}
