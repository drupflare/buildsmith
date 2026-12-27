import { tarStream, type TarWriteEntry } from '@drupflare/untarl';
import { zipSync } from 'fflate';
import { gzip } from '../../../src/archive/gzip';
import { prepareWordPress, wordpressArchiveUrl } from '../../../src/cms/wordpress';
import type { Digest } from '../../../src/core/hash';
import { digestOf } from '../../../src/core/hash';
import { createMemoryBlobStore, readBytes } from '../../../src/storage/cas';

export const enc = (text: string) => new TextEncoder().encode(text);
export const dec = (bytes: Uint8Array | null) =>
	new TextDecoder().decode(bytes ?? new Uint8Array());

export const zipOf = (files: Record<string, string>) =>
	zipSync(Object.fromEntries(Object.entries(files).map(([p, t]) => [p, enc(t)])));

export const CORE_VERSION = '6.9';
export const ORIGIN = 'https://example.test';

/** A plugin main file with the given header lines (each ends in a newline). */
export const header = (name: string, extra = '') =>
	`<?php\n/**\n * Plugin Name: ${name}\n * Version: 1.0.0\n${extra} */\n`;

/** A core source tarball, gzipped, with its one top folder as GitHub writes it. */
export async function coreTarball(version: string): Promise<Uint8Array> {
	const files: Record<string, string> = {
		'WordPress-x/wp-load.php': '<?php // load',
		'WordPress-x/wp-settings.php': '<?php // settings',
		'WordPress-x/wp-includes/version.php': `<?php\n$wp_version = '${version}';\n`,
		'WordPress-x/wp-content/index.php': '<?php // silence',
		'WordPress-x/wp-content/themes/twentytwentyfive/style.css': '/*\nTheme Name: Twenty\n*/',
		'WordPress-x/wp-content/themes/twentytwentyfive/index.php': '<?php // theme'
	};
	const entries: TarWriteEntry[] = Object.entries(files).map(([path, text]) => {
		const body = enc(text);
		return { path, mode: 0o644, size: body.byteLength, body };
	});
	return new Uint8Array(await new Response(gzip(tarStream(entries))).arrayBuffer());
}
export const CORE = await coreTarball(CORE_VERSION);
export const CORE_TARBALL = 'https://codeload.github.com/WordPress/WordPress/tar.gz/core-test';
export const CORE_PIN = {
	version: CORE_VERSION,
	tarball: CORE_TARBALL,
	digest: digestOf('sha256', CORE)
} as const;

/** The driver map the bake packs: the bridge drop-in, a must-use plugin and a shim. */
export const DRIVER: Record<string, string> = {
	'wp-content/db.php': "<?php // bridge drop-in\nrequire_once 'Bridge.php';\n",
	'wp-content/Bridge.php': '<?php // bridge',
	'wp-content/mu-plugins/drupflare.php': '<?php // must-use'
};

export const ALPHA = zipOf({
	'alpha/alpha.php': header(
		'Alpha',
		' * Requires PHP: 7.4\n * Requires at least: 6.0\n * Requires Plugins: beta\n'
	),
	'alpha/includes/run.php': '<?php // run'
});
export const ALPHA_URL = wordpressArchiveUrl('plugin', 'alpha', '1.0.0');
export const BETA = zipOf({ 'beta/beta.php': header('Beta') });
export const BETA_URL = wordpressArchiveUrl('plugin', 'beta', '1.0.0');
export const NEW = zipOf({
	'newer/newer.php': header('Newer', ' * Requires PHP: 8.9\n * Requires at least: 7.0\n')
});
export const NEW_URL = wordpressArchiveUrl('plugin', 'newer', '1.0.0');

/** A fake network that serves bodies by URL and answers 404 for the rest. */
export function fakeWeb(served: Record<string, Uint8Array | string>) {
	const hits: string[] = [];
	const fetch = async (input: string | URL | Request) => {
		const url = String(input);
		hits.push(url);
		const body = served[url];
		if (body === undefined) return new Response('missing', { status: 404 });
		return new Response(body as BodyInit, { status: 200 });
	};
	return { fetch: fetch as unknown as typeof fetch, hits };
}

export function hostOver(served: Record<string, Uint8Array | string>) {
	const web = fakeWeb({ [CORE_TARBALL]: CORE, ...served });
	const blobs = createMemoryBlobStore();
	return {
		host: {
			fetch: web.fetch,
			blobs,
			credentials: { lease: async () => null }
		} as never as Parameters<typeof prepareWordPress>[0]['host'],
		blobs,
		hits: web.hits
	};
}

export const bytesOf = (
	prepared: { entries: { path: string; digest?: Digest }[] },
	blobs: ReturnType<typeof createMemoryBlobStore>,
	path: string
) => readBytes(blobs, prepared.entries.find((e) => e.path === path)!.digest!);

/** The core as wordpress.org ships it: a zip whose one top folder is `wordpress/`. */
export const CORE_ZIP_URL = 'https://downloads.w.org/release/wordpress-6.9.zip';
export const CORE_ZIP = zipOf({
	'wordpress/wp-load.php': '<?php // load',
	'wordpress/wp-includes/version.php': `<?php\n$wp_version = '${CORE_VERSION}';\n`,
	'wordpress/wp-content/index.php': '<?php // silence'
});
