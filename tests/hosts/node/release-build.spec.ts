import { untarStream } from '@drupflare/untarl';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gunzip } from '../../../src/archive/gzip';
import { payloadPlanFor } from '../../../src/bake/payload';
import { RELEASE_LIMITS } from '../../../src/bake/release';
import { BuildsmithError } from '../../../src/core/errors';
import {
	assertPlanMatchesAssetsIgnore,
	assetProblems,
	boxProblems,
	buildBoxArchive,
	importsOf,
	interpreterFiles,
	readBoxModules,
	unifiedFiles
} from '../../../src/hosts/node/release-build';

const enc = new TextEncoder();
let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'release-build-spec-'));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function write(path: string, body: string | Uint8Array) {
	const abs = join(root, path);
	mkdirSync(abs.slice(0, abs.lastIndexOf('/')), { recursive: true });
	writeFileSync(abs, body);
}

async function untar(bytes: Uint8Array): Promise<Map<string, string>> {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
	const out = new Map<string, string>();
	const members = untarStream(gunzip(stream, { maxBytes: 1 << 24 }), {
		links: 'refuse',
		maxEntries: 100,
		maxEntryBytes: 1 << 24,
		maxTotalBytes: 1 << 24,
		maxPathBytes: 1024
	});
	for await (const entry of members) {
		if (entry.type !== 'file') continue;
		out.set(entry.path, new TextDecoder().decode(await new Response(entry.body).arrayBuffer()));
	}
	return out;
}

describe('box modules', () => {
	it('reads the top level and skips the README and source maps', () => {
		write('out/index.js', 'export default {};');
		write('out/index.js.map', '{}');
		write('out/README.md', 'x');
		write('out/wasm.wasm', new Uint8Array([0, 97, 115, 109]));
		const modules = readBoxModules(join(root, 'out'));
		expect([...modules.keys()].sort()).toEqual(['index.js', 'wasm.wasm']);
	});

	it('refuses a nested folder and an ending the box does not load', () => {
		write('nested/a/b.js', '');
		expect(() => readBoxModules(join(root, 'nested'))).toThrow('a/ is nested');
		write('ending/index.js', '');
		write('ending/notes.ts', '');
		expect(() => readBoxModules(join(root, 'ending'))).toThrow('notes.ts');
	});

	it('finds the relative modules a script imports and nothing else', () => {
		const source = `import a from './a.js';\nimport "./b.wasm";\nimport x from 'pkg';\nexport * from '../up.js';`;
		expect(importsOf(source)).toEqual(['../up.js', './a.js', './b.wasm']);
	});

	it('passes a bundle whose entry and imports resolve, and names each defect', () => {
		const ok = new Map([
			['index.js', enc.encode(`import a from './a.js';`)],
			['a.js', enc.encode('export {};')]
		]);
		expect(boxProblems(ok, 'index.js')).toEqual([]);

		const broken = new Map([['index.js', enc.encode(`import b from './missing.js';`)]]);
		expect(boxProblems(broken, 'index.js')).toEqual([
			'index.js imports ./missing.js and the bundle has no such module'
		]);

		const odd = new Map([['entry.js', enc.encode('')]]);
		expect(boxProblems(odd, 'entry.js')).toEqual([
			'entry.js is not a name the box infers, so a site would have to name it'
		]);
	});
});

describe('box archive', () => {
	it('carries the modules at the root, the assets beside them, and the manifest and vars', async () => {
		const built = await buildBoxArchive({
			release: '1.1.0',
			entry: 'index.js',
			modules: new Map([['index.js', enc.encode('export {};')]]),
			assets: [
				{ path: 'assets/core/a.js', bytes: enc.encode('a') },
				{ path: 'assets/robots.txt', bytes: enc.encode('User-agent: *') }
			],
			vars: { CACHE_API: 'on', LIMIT: 3 }
		});
		const entries = await untar(built.archive);
		expect([...entries.keys()].sort()).toEqual([
			'assets.manifest',
			'assets/core/a.js',
			'assets/robots.txt',
			'box.vars',
			'index.js'
		]);
		expect(JSON.parse(entries.get('box.vars')!)).toEqual({ CACHE_API: 'on', LIMIT: 3 });
		expect(built.manifest.totals).toEqual({ files: 2, bytes: 1 + 13 });
		expect(JSON.parse(entries.get('assets.manifest')!).release).toBe('1.1.0');
	});

	it('refuses a bundle the box cannot run before it packs anything', async () => {
		await expect(
			buildBoxArchive({
				release: '1.1.0',
				entry: 'index.js',
				modules: new Map([['index.js', enc.encode(`import './gone.js';`)]]),
				assets: [],
				vars: {}
			})
		).rejects.toBeInstanceOf(BuildsmithError);
	});
});

describe('payload inputs read from a checkout', () => {
	it('derives the interpreter from the php-binary alias and refuses a vendor import', () => {
		write(
			'wrangler.jsonc',
			'{\n// the seam\n"alias": { "./runtime/php-binary.js": "./runtime/php-binary.ts" }\n}'
		);
		write(
			'runtime/php-binary.ts',
			"import a from '../.interp/x.wasm';\nimport b from './local.ts';"
		);
		expect(interpreterFiles(root)).toEqual(['.interp/x.wasm']);

		write('runtime/php-binary.ts', "import a from '../vendor/x.wasm';");
		expect(() => interpreterFiles(root)).toThrow('vendor/');
	});

	it('reads the unified module, glue and layout from its lock', () => {
		write(
			'config/unified.lock.json',
			JSON.stringify({
				module: { path: '.interp/m.wasm' },
				glue: { path: '.interp/g.mjs' },
				layout: { path: '.interp/l.json' }
			})
		);
		expect(unifiedFiles(root)).toEqual(['.interp/m.wasm', '.interp/g.mjs', '.interp/l.json']);
	});

	it('accepts a plan that matches the ignore file and names a served path it lacks', () => {
		const planned = payloadPlanFor(['drupal', 'wordpress', 'joomla'])
			.map((e) => e.path)
			.filter(
				(p) =>
					p.startsWith('assets/') &&
					![
						'assets/drupal/twig-bake.json',
						'assets/wordpress-site',
						'assets/joomla-site'
					].includes(p)
			);
		const lines = planned.map((p) => `!/${p.slice('assets/'.length)}`);
		const cms = ['drupal', 'wordpress', 'joomla'] as const;
		write('assets/.assetsignore', ['*', ...lines].join('\n') + '\n');
		expect(() => assertPlanMatchesAssetsIgnore(root, cms)).not.toThrow();

		write('assets/.assetsignore', ['*', ...lines, '!/extra.txt'].join('\n') + '\n');
		expect(() => assertPlanMatchesAssetsIgnore(root, cms)).toThrow(
			'assets/extra.txt is served'
		);
	});

	it('refuses a served asset over the per-file limit', () => {
		write('assets/.assetsignore', '*\n!/big.bin\n');
		write('assets/big.bin', '');
		truncateSync(join(root, 'assets/big.bin'), RELEASE_LIMITS.maxAssetBytes + 1);
		expect(assetProblems(root, ['assets/big.bin'])).toEqual([
			`assets/big.bin is ${RELEASE_LIMITS.maxAssetBytes + 1} bytes, over the ${RELEASE_LIMITS.maxAssetBytes} per-file limit`
		]);
	});
});
