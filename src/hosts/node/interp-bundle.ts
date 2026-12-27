import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { BuildsmithError } from '../../core/errors';
import type { Host } from '../../core/types';
import { checkoutSource, hydrateWorker } from './resolve-source';
import { createNodeHost } from './store';

/** Options for {@link writeEngineInterpreter}. */
export interface EngineInterpreterOptions {
	/** A hydrated worker checkout. Left out, the tip of `drupflare/worker` is fetched into `cache`. */
	worker?: string;
	/** A `drupflare/rom` checkout. Left out, the one beside `worker`, else the tip of its master. */
	rom?: string;
	/** Where fetched checkouts land. Default `bake-cache`. */
	cache?: string;
	host?: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	log?: (line: string) => void;
}

/** What {@link writeEngineInterpreter} wrote and read. */
export interface EngineInterpreter {
	/** The generated module, to alias into the Worker's bundle. */
	entry: string;
	worker: string;
	rom: string;
}

const GLUE = '.interp/php8.5-worker.unified.mjs';
const WASM = '.interp/php8.5.unified.wasm';

// the worker's stand-ins in the order its boot runs them
const SHIMS: [file: string, name: string][] = [
	['extensions-fix.ts', 'EXTENSIONS_FIX'],
	['mb-fix.ts', 'MB_FIX'],
	['iconv-fix.ts', 'ICONV_FIX'],
	['zlib-fix.ts', 'ZLIB_FIX'],
	['brotli-fix.ts', 'BROTLI_FIX'],
	['zstd-fix.ts', 'ZSTD_FIX'],
	['curl-fix.ts', 'CURL_FIX'],
	['openssl-fix.ts', 'OPENSSL_FIX'],
	['argon2-fix.ts', 'ARGON2_FIX'],
	['sodium/fix.ts', 'SODIUM_FIX'],
	['xmlwriter-fix.ts', 'XMLWRITER_FIX'],
	['standin-fix.ts', 'STANDIN_FIX'],
	['mysqli-fix.ts', 'MYSQLI_FIX'],
	// defines the class ported core uses in place of Fiber, so it must load with every script
	['fiber-shim.ts', 'FIBER_SHIM']
];

/**
 * Writes `interp.ts` into `outDir`: the module a Worker imports to run Drupal on php-wasm. It exports
 * `factory`, `wasm`, `shims` (whole PHP files, in boot order), `disabled`, `opcacheIni`, `romFiles`
 * and `SiteDurableObject`. Its imports are absolute paths into the worker checkout, so write it on
 * the machine that bundles the Worker, before bundling.
 *
 * @example
 * ```ts
 * const { entry } = await writeEngineInterpreter('.engine');
 * // wrangler config: { "alias": { "engine-interp": entry } }
 * ```
 */
export async function writeEngineInterpreter(
	outDir: string,
	options: EngineInterpreterOptions = {}
): Promise<EngineInterpreter> {
	const log = options.log ?? (() => {});
	const cache = resolve(options.cache ?? 'bake-cache');
	const host = options.host ?? createNodeHost({ root: join(cache, 'store') });
	const worker = options.worker
		? resolve(options.worker)
		: (
				await checkoutSource('drupflare/worker#master', {
					cache,
					host,
					input: 'worker',
					hydrate: (dir) => hydrateWorker(dir, { host, log }),
					log
				})
			).dir;
	const beside = join(dirname(worker), 'rom');
	const rom = options.rom
		? resolve(options.rom)
		: existsSync(beside)
			? beside
			: (await checkoutSource('drupflare/rom#master', { cache, host, input: 'rom', log }))
					.dir;

	for (const path of [GLUE, WASM]) {
		if (existsSync(join(worker, path))) continue;
		throw new BuildsmithError('Unsatisfiable', `${worker} has no ${path}`, {
			stage: 'inspect',
			remedy: 'hydrate the worker checkout, or leave worker out to fetch one'
		});
	}
	const romFiles = Object.fromEntries(
		[
			'cfw_do_sqlite.info.yml',
			...readdirSync(join(rom, 'src'), { recursive: true, withFileTypes: true })
				.filter((item) => item.isFile())
				.map((item) => join(item.parentPath, item.name).slice(rom.length + 1))
				.sort()
		].map((path) => [path, readFileSync(join(rom, path), 'utf8')])
	);

	const from = (path: string) => JSON.stringify(join(worker, path));
	const names = SHIMS.map(([, name]) => name);
	names.splice(1, 0, 'PHP_CODEC');
	mkdirSync(outDir, { recursive: true });
	const entry = resolve(outDir, 'interp.ts');
	writeFileSync(
		entry,
		[
			`import factory from ${from(GLUE)};`,
			`import wasm from ${from(WASM)};`,
			`import { PHP_CODEC } from ${from('node_modules/@drupflare/durabledb/src/codec.ts')};`,
			...SHIMS.map(
				([file, name]) => `import { ${name} } from ${from(`src/site/shims/${file}`)};`
			),
			`export { DISABLED as disabled } from ${from('src/site/shims/standin-fix.ts')};`,
			`export { SiteDurableObject } from ${from('node_modules/@drupflare/durabledb/src/do-sqlite.ts')};`,
			`export { opcacheIni } from ${from('src/runtime/opcache.ts')};`,
			`export { factory, wasm };`,
			`export const shims = [${names.join(', ')}].filter((s) => s !== '').map((s) => '<?php\\n' + s);`,
			`export const romFiles: Record<string, string> = ${JSON.stringify(romFiles)};`,
			''
		].join('\n')
	);
	return { entry, worker, rom };
}
