// Runs buildVite over a theme tree with the bundler, Tailwind and Lightning CSS of the host.
// The config is read from the tree's vite config, not written by hand. VITE_THEME_SLUG names the
// theme folder the config's base is built from; the tree does not know it.
// Usage: VITE_THEME_SLUG=sage bun scripts/prove-vite.ts <treeDir> <outDir> [--isolate]
// --isolate runs the project plugins the reader cannot clear in a local isolate (needs Node 25 or newer).
import { transform } from 'lightningcss';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { rolldown } from 'rolldown';
import { parseAst } from 'rolldown/parseAst';
import { compile } from 'tailwindcss';
import type { Digest, TreeEntry } from '../src/core/types';
import { createMemoryHost } from '../src/hosts/memory';
import { createLocalLoader } from '../src/hosts/node/local-loader';
import { readBytes } from '../src/storage/cas';
import { assertSafePath } from '../src/storage/manifest';
import type { BuildConfig, ViteProject } from '../src/vite/index';
import { buildVite, readViteConfig } from '../src/vite/index';

const args = process.argv.slice(2);
const [treeDir = '', outDir = ''] = args.filter((arg) => !arg.startsWith('--'));
if (!treeDir || !outDir) throw new Error('usage: prove-vite <treeDir> <outDir> [--isolate]');
const isolate = args.includes('--isolate');

const started = performance.now();
let peakRss = process.memoryUsage().rss;

async function walk(root: string, sub = ''): Promise<TreeEntry[]> {
	const out: TreeEntry[] = [];
	for (const item of await readdir(join(root, sub), { withFileTypes: true })) {
		const path = sub ? `${sub}/${item.name}` : item.name;
		if (path === '.git') continue;
		if (item.isDirectory()) {
			out.push(...(await walk(root, path)));
		} else if (item.isFile()) {
			const info = await stat(join(root, path));
			out.push({ path, mode: '100644', size: info.size });
		}
	}
	return out;
}

const entries = await walk(treeDir);
const listed = new Set(entries.map((entry) => entry.path));
const treeReal = await realpath(treeDir);
const project: ViteProject = {
	entries,
	dir: '',
	read: async (path) => {
		if (!listed.has(path)) return null;
		try {
			const real = await realpath(join(treeDir, path));
			if (real !== treeReal && !real.startsWith(treeReal + sep)) return null;
			return new Uint8Array(await readFile(real));
		} catch {
			return null;
		}
	}
};

const slug = process.env.VITE_THEME_SLUG;
if (!slug) throw new Error('set VITE_THEME_SLUG to the theme folder name');

const config: BuildConfig = await readViteConfig({
	project,
	env: { VITE_THEME_SLUG: slug },
	parse: (source, lang) => parseAst(source, { lang })
});

const { blobs } = createMemoryHost();

const result = await buildVite({
	project,
	config,
	host: { blobs },
	bundler: { rolldown: rolldown as never },
	tailwind: { compile: compile as never },
	css: {
		transform: (options) => transform(options as never) as unknown as { code: Uint8Array }
	},
	...(isolate
		? {
				isolate: {
					loader: createLocalLoader(),
					compatibilityDate: '2026-08-01',
					env: { VITE_THEME_SLUG: slug }
				}
			}
		: {})
});
peakRss = Math.max(peakRss, process.memoryUsage().rss);

await mkdir(outDir, { recursive: true });
const outReal = resolve(outDir);
for (const file of result.files) {
	assertSafePath(file.path);
	if (file.path.split('/').some((segment) => segment.toLowerCase() === '.git')) {
		throw new Error(`${file.path} is inside .git`);
	}
	const bytes = (await readBytes(blobs, file.digest as Digest)) as Uint8Array;
	const target = resolve(outReal, file.path);
	if (!target.startsWith(outReal + sep)) throw new Error(`${file.path} leaves ${outDir}`);
	await mkdir(join(target, '..'), { recursive: true });
	await writeFile(target, bytes);
}

console.log(
	JSON.stringify({
		files: result.files.length,
		base: config.base,
		readerResidual: config.residual.length,
		warnings: result.warnings,
		ms: Math.round(performance.now() - started),
		peakRssMb: Math.round(peakRss / 1024 / 1024),
		outputs: result.files.map((f) => f.path)
	})
);
