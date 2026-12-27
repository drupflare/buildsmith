import { parseAst } from 'rolldown/parseAst';
import { describe, expect, it, vi } from 'vitest';
import { readViteConfig } from '../../src/vite/config';
import type { BuildConfig, ConfigResidual } from '../../src/vite/types';

const encoder = new TextEncoder();

function parse(source: string, lang: 'js' | 'ts' | 'jsx' | 'tsx'): unknown {
	return parseAst(source, { lang }, `config.${lang}`);
}

/** Reads a config from in-memory files; `dir` is the Vite root inside the tree. */
function run(
	files: Record<string, string>,
	options: { dir?: string; env?: Record<string, string>; mode?: string } = {}
) {
	return readViteConfig({
		project: {
			dir: options.dir ?? '',
			entries: Object.keys(files).map((path) => ({
				path,
				mode: '100644' as const,
				size: files[path]?.length ?? 0
			})),
			read: async (path) => (path in files ? encoder.encode(files[path]) : null)
		},
		env: options.env,
		mode: options.mode,
		parse
	});
}

const needed = (residual: ConfigResidual[]) => residual.filter((r) => r.needed);

describe('readViteConfig', () => {
	it('reads a literal object config', async () => {
		const config = await run({
			'vite.config.js': `export default {
	base: '/wp/',
	build: { outDir: 'dist/out', sourcemap: true, manifest: true },
	define: { __X__: '"y"', __N__: 3 },
};`
		});
		expect(config).toMatchObject({
			file: 'vite.config.js',
			base: '/wp/',
			outDir: 'dist/out',
			sourcemap: true,
			manifest: '.vite/manifest.json',
			define: { __X__: '"y"', __N__: '3' },
			residual: []
		});
	});

	it('returns defaults and the index.html input when there is no config', async () => {
		const config = await run({ 'index.html': '<!doctype html>' });
		expect(config).toMatchObject({
			file: null,
			base: '/',
			outDir: 'dist',
			input: ['index.html']
		});
		expect(config.residual).toEqual([]);
	});

	it('resolves __dirname, import.meta.url and env fallbacks against the tree', async () => {
		const source = `import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
const here = path.dirname(fileURLToPath(import.meta.url));
const slug = process.env.THEME || path.basename(here);
export default defineConfig(({ mode }) => ({
	base: mode === 'production' ? \`/themes/\${slug}/build/\` : '/',
	build: { outDir: path.resolve(here, 'public/build') },
}));`;
		const files = { 'web/themes/sage/vite.config.js': source };
		const sage = await run(files, { dir: 'web/themes/sage' });
		expect(sage).toMatchObject({
			file: 'vite.config.js',
			base: '/themes/sage/build/',
			outDir: 'public/build',
			residual: []
		});

		const fromEnv = await run(files, { dir: 'web/themes/sage', env: { THEME: 'other' } });
		expect(fromEnv.base).toBe('/themes/other/build/');

		const dev = await run(files, { dir: 'web/themes/sage', mode: 'development' });
		expect(dev.base).toBe('/');
	});

	it('keeps an output directory outside the Vite root as a residual', async () => {
		const config = await run({
			'vite.config.js': `export default { build: { outDir: '../../dist' } };`
		});
		expect(config.outDir).toBe('dist');
		expect(needed(config.residual).map((r) => r.what)).toEqual([
			'build.outDir is not a path inside the Vite root'
		]);
	});

	it('does not guess a value that depends on an unrun module', async () => {
		const config = await run({
			'vite.config.js': `import { loadEnv } from 'vite';
const env = loadEnv('production', '.', ['X']);
export default { base: env.BASE_PATH ?? '/' };`
		});
		expect(config.base).toBe('/');
		expect(needed(config.residual)).toEqual([
			expect.objectContaining({ kind: 'expression', file: 'vite.config.js', line: 2 })
		]);
	});

	it('turns a branch on an unknown value into an unknown assignment', async () => {
		const config = await run({
			'vite.config.js': `import { pick } from 'some-lib';
let base = '/a/';
if (pick()) base = '/b/';
export default { base };`
		});
		expect(config.base).toBe('/');
		expect(needed(config.residual)).toHaveLength(1);
		expect(needed(config.residual)[0]?.kind).toBe('import');
	});

	it('takes a known branch without a residual', async () => {
		const config = await run({
			'vite.config.js': `let base = '/a/';
if (process.env.FLAG) base = '/b/';
export default { base };`
		});
		expect(config).toMatchObject({ base: '/a/', residual: [] });
	});

	it('reads the known plugins and their options', async () => {
		const config = await run({
			'resources/css/app.css': '',
			'resources/js/app.js': '',
			'vite.config.js': `import laravel from 'laravel-vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import { wordpressPlugin, wordpressThemeJson } from '@roots/vite-plugin';
export default {
	plugins: [
		laravel({ input: ['resources/css/app.css', 'resources/js/app.js'], refresh: true, assets: ['resources/images/**'] }),
		tailwindcss(),
		wordpressPlugin(),
		wordpressThemeJson({ disableTailwindColors: false }),
	],
};`
		});
		expect(config.plugins).toEqual([
			{
				name: 'laravel',
				input: ['resources/css/app.css', 'resources/js/app.js'],
				publicDirectory: 'public',
				buildDirectory: 'build',
				assets: ['resources/images/**']
			},
			{ name: 'tailwind' },
			{ name: 'wordpress' },
			{ name: 'wordpress-theme-json', options: { disableTailwindColors: false } }
		]);
		expect(config.input).toEqual(['resources/css/app.css', 'resources/js/app.js']);
		expect(config.outDir).toBe('public/build');
		expect(config.manifest).toBe('manifest.json');
		expect(config.residual).toEqual([]);
	});

	it('records a plugin the reader does not know as needed, at its line', async () => {
		const config = await run({
			'vite.config.js': `import reload from 'vite-plugin-live-reload';
export default {
	plugins: [reload({ paths: ['x.php'] })],
};`
		});
		expect(config.plugins).toEqual([]);
		expect(needed(config.residual)).toEqual([
			expect.objectContaining({ kind: 'plugin', line: 3, needed: true })
		]);
		expect(needed(config.residual)[0]?.what).toContain('vite-plugin-live-reload');
	});

	it('ignores dev server settings and records unmodeled build settings', async () => {
		const config = await run({
			'vite.config.js': `export default {
	server: { port: 5173 },
	build: { cssCodeSplit: false },
};`
		});
		expect(config.residual).toEqual([
			expect.objectContaining({
				kind: 'expression',
				what: 'build.cssCodeSplit is not modeled',
				line: 3,
				needed: true
			})
		]);
	});

	it('reads assetFileNames in the extension-routing shape and refuses any other body', async () => {
		const routed = await run({
			'vite.config.js': `export default { build: { rollupOptions: { output: { assetFileNames: (assetInfo) => {
	if (/\\.(jpe?g)$/.test(assetInfo.name ?? '')) return 'img/[name][extname]';
	if (assetInfo.name && assetInfo.name.endsWith('.css')) return 'css/[name][extname]';
	return 'assets/[name]-[hash][extname]';
} } } } };`
		});
		expect(routed.assetFileNames).toEqual({
			default: 'assets/[name]-[hash][extname]',
			byExtension: {
				jpeg: 'img/[name][extname]',
				jpg: 'img/[name][extname]',
				css: 'css/[name][extname]'
			}
		});
		expect(routed.residual).toEqual([]);

		const other = await run({
			'vite.config.js': `export default { build: { rollupOptions: { output: { assetFileNames: (assetInfo) => assetInfo.names?.[0] } } } };`
		});
		expect(other.assetFileNames).toBeUndefined();
		expect(needed(other.residual)).toEqual([expect.objectContaining({ kind: 'expression' })]);
	});

	it('lists input with globSync over the tree, relative to the given cwd', async () => {
		const config = await run(
			{
				'web/pages/a.js': '',
				'web/pages/b.js': '',
				'web/pages/c.css': '',
				'web/blocks/x/view.js': '',
				'web/blocks/x/other.js': '',
				'vite.config.js': ''
			},
			{ dir: 'web' }
		);
		expect(config.file).toBe(null);

		const globbed = await run(
			{
				'web/pages/a.js': '',
				'web/pages/b.js': '',
				'web/pages/c.css': '',
				'web/blocks/x/view.js': '',
				'web/blocks/x/other.js': '',
				'web/vite.config.js': `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const pages = fs.globSync(['pages/*.js', 'blocks/*/view.js'], { cwd: here }).sort();
export default { build: { rollupOptions: { input: pages } } };`
			},
			{ dir: 'web' }
		);
		expect(globbed.input).toEqual(['blocks/x/view.js', 'pages/a.js', 'pages/b.js']);
		expect(globbed.residual).toEqual([]);
	});

	it('reads define values built with JSON.stringify from the caller env', async () => {
		const config = await run(
			{
				'vite.config.js': `export default { define: { 'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV) } };`
			},
			{ env: { NODE_ENV: 'production' } }
		);
		expect(config.define).toEqual({ 'process.env.NODE_ENV': '"production"' });
		expect(config.residual).toEqual([]);
	});

	it('parses a TypeScript config as TypeScript', async () => {
		const config = await run({
			'vite.config.ts': `import type { UserConfig } from 'vite';
const base: string = '/ts/';
export default { base } satisfies UserConfig;`
		});
		expect(config).toMatchObject({ file: 'vite.config.ts', base: '/ts/', residual: [] });
	});

	it('reads JSON the config imports from the tree', async () => {
		const config = await run({
			'package.json': '{"homepage": "/pkg/"}',
			'vite.config.js': `import pkg from './package.json';
export default { base: pkg.homepage };`
		});
		expect(config.base).toBe('/pkg/');
	});

	it('skips a project plugin whose only writes are files already in the tree', async () => {
		const config = await run({
			'resources/views/blocks.php': '<?php',
			'vite.config.js': `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = () => ({
	name: 'manifest',
	buildStart() {
		fs.writeFileSync(path.join(here, 'resources/views/blocks.php'), console.log('x') ?? '');
	},
	configureServer() {
		console.log('dev');
	},
});
export default { plugins: [manifest()] };`
		});
		expect(config.skipped).toEqual([
			{ name: 'manifest', files: ['resources/views/blocks.php'] }
		]);
		expect(config.residual).toEqual([]);
	});

	it('keeps a project plugin as a residual when its write is not in the tree, or it calls code', async () => {
		const missing = await run({
			'vite.config.js': `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = () => ({ name: 'manifest', buildStart() { fs.writeFileSync(path.join(here, 'missing.php'), ''); } });
export default { plugins: [manifest()] };`
		});
		expect(missing.skipped).toEqual([]);
		expect(needed(missing.residual)).toEqual([
			expect.objectContaining({ kind: 'plugin', needed: true })
		]);

		const helper = await run({
			'vite.config.js': `import { write } from './scripts/write.js';
const manifest = () => ({ name: 'manifest', buildStart() { write(); } });
export default { plugins: [manifest()] };`
		});
		expect(helper.skipped).toEqual([]);
		expect(needed(helper.residual)).toEqual([expect.objectContaining({ kind: 'plugin' })]);
	});

	it('keeps a transform hook as needed and a dev-only plugin as not needed', async () => {
		const config = await run({
			'vite.config.js': `const rewrite = { name: 'rewrite', transform(code) { return code.replace('a', 'b'); } };
const dev = { name: 'dev', apply: 'serve', transform() {} };
export default { plugins: [rewrite, dev] };`
		});
		const [transform, devOnly] = config.residual;
		expect(transform).toMatchObject({ kind: 'plugin', needed: true });
		expect(devOnly).toMatchObject({ kind: 'plugin', needed: false });
	});

	it('records a config-time file write as a residual and does not run it', async () => {
		const config = await run({
			'vite.config.js': `import fs from 'node:fs';
fs.writeFileSync('x.php', 'y');
export default {};`
		});
		expect(config.residual).toEqual([
			expect.objectContaining({ kind: 'function', line: 2, needed: true })
		]);
	});

	it('reads a function-valued mode check from the mode the caller passes', async () => {
		const source = `export default ({ mode }) => ({ base: mode === 'development' ? '/dev/' : '/prod/' });`;
		expect((await run({ 'vite.config.js': source })).base).toBe('/prod/');
		expect((await run({ 'vite.config.js': source }, { mode: 'development' })).base).toBe(
			'/dev/'
		);
	});

	it('matches a regex the reader cannot expand exactly by leaving it a residual', async () => {
		const config = await run({
			'vite.config.js': `export default { build: { rollupOptions: { output: { assetFileNames: (assetInfo) => {
	if (/png|jpe?g/i.test(assetInfo.name)) return 'img/[name][extname]';
	return 'assets/[name][extname]';
} } } } };`
		});
		expect(config.assetFileNames).toBeUndefined();
		expect(needed(config.residual)).toHaveLength(1);
	});

	it('reads the extension-routing shape with a template return and optional chaining', async () => {
		const config = await run({
			'vite.config.js': `export default { build: { rollupOptions: { output: { assetFileNames: (assetInfo) => {
		if (assetInfo.name?.match(/\\.(woff2?|ttf)$/)) return \`fonts/[name][extname]\`;
		return \`assets/[name]-[hash][extname]\`;
	} } } } };`
		});
		expect(config.assetFileNames).toEqual({
			default: 'assets/[name]-[hash][extname]',
			byExtension: {
				woff: 'fonts/[name][extname]',
				woff2: 'fonts/[name][extname]',
				ttf: 'fonts/[name][extname]'
			}
		});
		expect(config.residual).toEqual([]);
	});

	it('reads root, target and publicDir, and leaves public/ to laravel when laravel is present', async () => {
		const set = await run({
			'public/robots.txt': '',
			'vite.config.js': `export default { root: 'app', publicDir: 'static', build: { target: 'es2020' } };`
		});
		expect(set.root).toBe('app');
		expect(set.publicDir).toBe('static');
		expect(set.target).toBe('es2020');
		expect(set.residual).toEqual([]);

		const defaulted = await run({
			'public/robots.txt': '',
			'vite.config.js': `export default {};`
		});
		expect(defaulted.publicDir).toBe('public');
		expect(defaulted.residual).toEqual([]);

		const laravel = await run({
			'public/robots.txt': '',
			'vite.config.js': `import laravel from 'laravel-vite-plugin';
export default { plugins: [laravel({ input: ['resources/js/app.js'], ssr: ['resources/js/ssr.js'] })] };`
		});
		expect(laravel.publicDir).toBe(false);
		expect(laravel.plugins).toEqual([
			expect.objectContaining({ name: 'laravel', ssr: ['resources/js/ssr.js'] })
		]);
		expect(laravel.residual).toEqual([]);
	});

	it('ignores the vitest test block, which vite build does not read', async () => {
		const config = await run({
			'vite.config.js': `export default { test: { environment: 'node' } };`
		});
		expect(config.residual).toEqual([]);
	});

	it('follows a relative helper import to the files it writes, and skips the plugin', async () => {
		const config = await run({
			'resources/views/blocks/blocks-manifest.php': '<?php',
			'resources/scripts/blocks-manifest.js': `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const themeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const manifestPath = path.join(themeDir, 'resources/views/blocks/blocks-manifest.php');
export function buildManifest() {
	return ['<?php'].map((line) => line.trim()).join('\\n');
}
export function writeManifest(output = manifestPath) {
	const source = buildManifest();
	fs.writeFileSync(output, source);
}`,
			'vite.config.js': `import { writeManifest } from './resources/scripts/blocks-manifest.js';
const manifest = () => ({ name: 'manifest', buildStart() { writeManifest(); } });
export default { plugins: [manifest()] };`
		});
		expect(config.skipped).toEqual([
			{ name: 'manifest', files: ['resources/views/blocks/blocks-manifest.php'] }
		]);
		expect(config.residual).toEqual([]);
	});

	it('binds the named keys of an object parameter that also has a rest element', async () => {
		const config = await run({
			'resources/icons/phosphor.php': '<?php',
			'resources/scripts/icons.js': `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const themeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifestPath = path.join(themeDir, 'resources/icons/phosphor.php');
export function writeIcons({ output = manifestPath, ...options } = {}) {
	fs.writeFileSync(output, JSON.stringify(options));
}`,
			'vite.config.js': `import { writeIcons } from './resources/scripts/icons.js';
const icons = () => ({ name: 'icons', buildStart() { writeIcons(); } });
export default { plugins: [icons()] };`
		});
		expect(config.skipped).toEqual([
			{ name: 'icons', files: ['resources/icons/phosphor.php'] }
		]);
		expect(config.residual).toEqual([]);
	});

	it('reads the config against the env it was given after a helper runs a script guard', async () => {
		const config = await run({
			'resources/scripts/guard.js': `import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const dir = path.dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && process.argv[1].endsWith('guard.js')) {
	console.log(dir);
}`,
			'vite.config.js': `import { dir } from './resources/scripts/guard.js';
import path from 'node:path';
const slug = process.env.THEME_SLUG || path.basename(dir);
export default { base: \`/themes/\${slug}/\` };`
		});
		expect(config.base).toBe('/themes/scripts/');
		expect(config.residual).toEqual([]);
	});

	it('keeps a helper as a residual when a file it writes is not in the tree', async () => {
		const config = await run({
			'resources/scripts/write.js': `import fs from 'node:fs';
export function write() { fs.writeFileSync('/bundle/missing.php', ''); }`,
			'vite.config.js': `import { write } from './resources/scripts/write.js';
const manifest = () => ({ name: 'manifest', buildStart() { write(); } });
export default { plugins: [manifest()] };`
		});
		expect(config.skipped).toEqual([]);
		expect(needed(config.residual)).toEqual([expect.objectContaining({ kind: 'plugin' })]);
	});

	it('does not read a method on a package import as a built-in method', async () => {
		const config = await run({
			'vite.config.js': `import { thing } from 'some-package';
const plugin = () => ({ name: 'p', buildStart() { thing.replace('a', 'b'); } });
export default { plugins: [plugin()] };`
		});
		expect(config.skipped).toEqual([]);
		expect(needed(config.residual)).toEqual([expect.objectContaining({ kind: 'plugin' })]);
	});

	it('does not take a method on an unknown value as a built-in method', async () => {
		const config = await run({
			'vite.config.js': `import { loadEnv } from 'vite';
const text = loadEnv('production', '.', ['X']);
export default { plugins: [{ name: 'p', buildStart() { text.replace('a', 'b'); } }] };`
		});
		expect(needed(config.residual)).toEqual([expect.objectContaining({ kind: 'plugin' })]);
	});
});

/** The read gives the exact value, or it reports a needed residual. A stale value with no residual fails. */
function exactOrResidual(config: BuildConfig, exact: unknown) {
	const found = needed(config.residual);
	if (found.length === 0) expect(config.base).toBe(exact);
	else expect(found.length).toBeGreaterThan(0);
}

const staleCases: [string, string, string][] = [
	[
		'forEach callback writes a let',
		`let b = '/a/';\n['/b/'].forEach((x) => { b = x; });\nexport default { base: b };`,
		'/b/'
	],
	[
		'array destructuring assigns a let',
		`let b = '/a/';\n[b] = ['/b/'];\nexport default { base: b };`,
		'/b/'
	],
	[
		'object destructuring assigns a let',
		`let b = '/a/';\n({ p: b } = { p: '/b/' });\nexport default { base: b };`,
		'/b/'
	],
	[
		'nested destructuring takes a default',
		`let b = '/a/';\n({ o: [b = '/b/'] } = { o: [] });\nexport default { base: b };`,
		'/b/'
	],
	[
		'rest element after a destructured element',
		`let b = '/a/';\n[b, ...rest] = ['/b/', 'x'];\nexport default { base: b };`,
		'/b/'
	],
	[
		'Object.assign writes a property',
		`const o = { b: '/a/' };\nObject.assign(o, { b: '/b/' });\nexport default { base: o.b };`,
		'/b/'
	],
	[
		'Object.defineProperty writes a property',
		`const o = { b: '/a/' };\nObject.defineProperty(o, 'b', { value: '/b/' });\nexport default { base: o.b };`,
		'/b/'
	],
	[
		'map callback writes a let',
		`let b = '/a/';\n[1].map(() => { b = '/b/'; });\nexport default { base: b };`,
		'/b/'
	],
	[
		'filter callback writes a let',
		`let b = '/a/';\n['x'].filter(() => { b = '/b/'; return true; });\nexport default { base: b };`,
		'/b/'
	],
	[
		'reduce callback writes a let',
		`let b = '/a/';\n['x'].reduce(() => { b = '/b/'; return 0; }, 0);\nexport default { base: b };`,
		'/b/'
	],
	[
		'replace with a function writes a let',
		`let b = '/a/';\n'x'.replace('x', () => { b = '/b/'; return 'y'; });\nexport default { base: b };`,
		'/b/'
	],
	[
		'sort with a comparator writes a let',
		`let b = '/a/';\n['x', 'y'].sort(() => { b = '/b/'; return 0; });\nexport default { base: b };`,
		'/b/'
	],
	[
		'splice replaces an element',
		`const a = ['/a/'];\na.splice(0, 1, '/b/');\nexport default { base: a[0] };`,
		'/b/'
	],
	[
		'shift and unshift move elements',
		`const a = ['/a/', 'x'];\na.shift();\na.unshift('/b/');\nexport default { base: a[0] };`,
		'/b/'
	],
	[
		'reverse reorders elements',
		`const a = ['/b/', '/a/'];\na.reverse();\nexport default { base: a[0] };`,
		'/a/'
	],
	[
		'sort with a comparator orders elements',
		`const a = ['/a/', '/b/'];\na.sort((x, y) => (x < y ? 1 : -1));\nexport default { base: a[0] };`,
		'/b/'
	],
	[
		'delete removes a property',
		`const o = { b: '/a/' };\ndelete o.b;\nexport default { base: o.b ?? '/b/' };`,
		'/b/'
	],
	[
		'indexed assignment on an array',
		`const a = ['/a/'];\na[0] = '/b/';\nexport default { base: a[0] };`,
		'/b/'
	],
	[
		'setter writes a let',
		`let b = '/a/';\nconst o = { set x(v) { b = v; } };\no.x = '/b/';\nexport default { base: b };`,
		'/b/'
	],
	[
		'getter writes a let when read',
		`let b = '/a/';\nconst o = { get x() { b = '/b/'; return 'y'; } };\nconst t = o.x;\nexport default { base: b };`,
		'/b/'
	],
	[
		'generator body does not run until iterated',
		`let b = '/a/';\nfunction* g() { b = '/b/'; yield 1; }\ng();\nexport default { base: b };`,
		'/a/'
	],
	[
		'this writes a property of its receiver',
		`const o = { b: '/a/', set(v) { this.b = v; } };\no.set('/b/');\nexport default { base: o.b };`,
		'/b/'
	],
	[
		'spread of an unknown iterable into a call',
		`const o = { b: '/a/' };\nconst s = new Set([o]);\nObject.assign(...s, { b: '/b/' });\nexport default { base: o.b };`,
		'/b/'
	],
	[
		'class expression method writes a let',
		`let b = '/a/';\nconst K = class { static m() { b = '/b/'; } };\nK.m();\nexport default { base: b };`,
		'/b/'
	],
	[
		'tagged template writes a let',
		"let b = '/a/';\nconst r = ((s, v) => s)`${(b = '/b/')}`;\nexport default { base: b };",
		'/b/'
	],
	[
		'var in a block redeclares the outer var',
		`var b = '/a/';\nif (1) { var b = '/b/'; }\nexport default { base: b };`,
		'/b/'
	],
	[
		'stored closure called by unknown code',
		`let b = '/a/';\nconst cb = () => { b = '/b/'; };\n[cb].forEach((f) => f());\nexport default { base: b };`,
		'/b/'
	],
	[
		'closure handed to an imported function',
		`import { mystery } from 'lib';\nlet b = '/a/';\nconst cb = () => { b = '/b/'; };\nmystery(cb);\nexport default { base: b };`,
		'/b/'
	]
];

describe('a value the reader cannot know is never a stale value', () => {
	it.each(staleCases)('%s', async (_name, source, exact) => {
		const config = await run({ 'vite.config.js': source });
		exactOrResidual(config, exact);
	});

	it('keeps the right operand of an unknown logical expression as a residual', async () => {
		const config = await run({
			'vite.config.js': `let b = '/a/';\nconst u = Math.random() || (b = '/b/');\nexport default { base: b };`
		});
		expect(needed(config.residual).length).toBeGreaterThan(0);
	});

	it('keeps both branches of a conditional on an unknown test as residuals', async () => {
		const config = await run({
			'vite.config.js': `let b = '/a/';\nconst u = Math.random();\nconst x = u ? (b = '/b/') : 0;\nexport default { base: b };`
		});
		expect(needed(config.residual).length).toBeGreaterThan(0);
	});
	it('keeps an imported host module readable after code the reader does not run', async () => {
		const config = await run({
			'vite.config.js': `import path from 'node:path';
import { mystery } from 'lib';
const o = { b: '/a/' };
mystery(o);
export default { base: path.join('/', 'b') };`
		});
		expect(config).toMatchObject({ base: '/b', residual: [] });
	});

	it('reads the keys an object rest element copies from a known object', async () => {
		const config = await run({
			'vite.config.js': `const o = { a: '/a/', b: '/b' };
const { a, ...rest } = o;
export default { base: rest.b };`
		});
		expect(config).toMatchObject({ base: '/b', residual: [] });
	});

	it('scans a call inside the receiver of a hook method chain', async () => {
		const config = await run({
			'vite.config.js': `import fs from 'node:fs';
export default { plugins: [{ name: 'p', buildStart() { ['x'].map(() => fs.writeFileSync('/bundle/out.js', '')).sort(); } }] };`
		});
		expect(needed(config.residual)).toEqual([expect.objectContaining({ kind: 'plugin' })]);
	});
});

describe('paths a config writes or reads stay inside the tree and the output', () => {
	it('reads only tree files that a relative import names', async () => {
		const files: Record<string, string> = {
			'web/vite.config.js': `import data from '../../../../secret.json';\nexport default { base: data.base ?? '/' };`
		};
		const read = vi.fn(async (path: string) =>
			path in files ? encoder.encode(files[path]) : null
		);
		await readViteConfig({
			project: {
				dir: 'web',
				entries: Object.keys(files).map((path) => ({
					path,
					mode: '100644' as const,
					size: files[path]?.length ?? 0
				})),
				read
			},
			parse
		});
		for (const [path] of read.mock.calls) expect(Object.keys(files)).toContain(path);
	});

	it.each([
		['publicDir', `export default { publicDir: '../escape' };`],
		['build.assetsDir', `export default { build: { assetsDir: '../escape' } };`],
		['build.assetsDir absolute', `export default { build: { assetsDir: '/etc' } };`],
		['build.manifest', `export default { build: { manifest: '../escape.json' } };`],
		[
			'output.entryFileNames',
			`export default { build: { rollupOptions: { output: { entryFileNames: '../[name].js' } } } };`
		],
		[
			'output.chunkFileNames',
			`export default { build: { rollupOptions: { output: { chunkFileNames: '../[name].js' } } } };`
		],
		[
			'output.assetFileNames',
			`export default { build: { rollupOptions: { output: { assetFileNames: '../[name][extname]' } } } };`
		]
	])('keeps %s outside the project as a needed residual', async (_key, source) => {
		const config = await run({ 'vite.config.js': source });
		expect(needed(config.residual).length).toBeGreaterThan(0);
	});
});

describe('laravel base', () => {
	const laravelConfig = (options = `input: ['resources/js/app.js']`, extra = '') => ({
		'vite.config.js': `import laravel from 'laravel-vite-plugin';
export default { ${extra}plugins: [laravel({ ${options} })] };`
	});

	it('defaults base to the build directory when ASSET_URL is unset', async () => {
		expect((await run(laravelConfig())).base).toBe('/build/');
	});

	it('takes the base from ASSET_URL, with or without a trailing slash', async () => {
		const bare = await run(laravelConfig(), { env: { ASSET_URL: 'https://cdn.example.com' } });
		expect(bare.base).toBe('https://cdn.example.com/build/');
		const slash = await run(laravelConfig(), {
			env: { ASSET_URL: 'https://cdn.example.com/' }
		});
		expect(slash.base).toBe('https://cdn.example.com/build/');
	});

	it('builds the default base from the plugin buildDirectory', async () => {
		const config = await run(
			laravelConfig(`input: ['resources/js/app.js'], buildDirectory: 'assets'`)
		);
		expect(config.base).toBe('/assets/');
	});

	it('keeps a base the config sets, ASSET_URL or not', async () => {
		const config = await run(laravelConfig(undefined, `base: '/wp/', `), {
			env: { ASSET_URL: 'https://cdn.example.com' }
		});
		expect(config).toMatchObject({ base: '/wp/', residual: [] });
	});

	it('does not replace a base the reader could not read', async () => {
		const config = await run({
			'vite.config.js': `import laravel from 'laravel-vite-plugin';
let base = '/a/';
if (Math.random()) base = '/b/';
export default { base, plugins: [laravel({ input: ['resources/js/app.js'] })] };`
		});
		expect(config.base).not.toBe('/build/');
		expect(needed(config.residual).length).toBeGreaterThan(0);
	});
});

describe('plugin hooks the reader scans', () => {
	/** One project plugin whose hook body is `body`; `here` is the config directory. */
	const plugin = (body: string, before = '') => ({
		'resources/views/blocks.php': '<?php',
		'vite.config.js': `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
${before}
const manifest = () => ({ name: 'manifest', ${body} });
export default { plugins: [manifest()] };`
	});

	it('prunes a branch whose typeof test cannot hold for the value it tests', async () => {
		const config = await run(
			plugin(
				`buildStart() { if (typeof flag === 'number') fs.writeFileSync(path.join(here, 'missing.php'), ''); }`,
				`const flag = 'on';`
			)
		);
		expect(config).toMatchObject({ skipped: [], residual: [] });
	});

	it('prunes the else branch of Array.isArray over a known array', async () => {
		const config = await run(
			plugin(
				`buildStart() { if (Array.isArray(list)) {} else { fs.writeFileSync(path.join(here, 'missing.php'), ''); } }`,
				`const list = ['a'];`
			)
		);
		expect(config).toMatchObject({ skipped: [], residual: [] });
	});

	it('keeps a live branch of a typeof test as a residual', async () => {
		const config = await run(
			plugin(
				`buildStart() { if (typeof flag === 'string') fs.writeFileSync(path.join(here, 'missing.php'), ''); }`,
				`const flag = 'on';`
			)
		);
		expect(needed(config.residual)).toEqual([
			expect.objectContaining({ kind: 'plugin', plugin: 'manifest', buildStartOnly: true })
		]);
	});

	it('accepts the modeled globals a hook may call, and skips its committed write', async () => {
		const config = await run(
			plugin(`buildStart() {
	const n = Math.floor(Math.random() * 2);
	const text = JSON.stringify(Object.entries({ n, ok: Number.isInteger(n) }));
	console.log(String(n));
	fs.writeFileSync(path.join(here, 'resources/views/blocks.php'), text);
}`)
		);
		expect(config.skipped).toEqual([
			{ name: 'manifest', files: ['resources/views/blocks.php'] }
		]);
		expect(config.residual).toEqual([]);
	});

	it('refuses a hook that constructs a global the reader does not model', async () => {
		const config = await run(
			plugin(
				`buildStart() { new Date(); fs.writeFileSync(path.join(here, 'resources/views/blocks.php'), ''); }`
			)
		);
		expect(needed(config.residual)).toEqual([
			expect.objectContaining({ what: expect.stringContaining('constructs Date') })
		]);
	});

	it('skips committed writes from config and buildStart, and keeps a write made while the bundle runs', async () => {
		const pre = await run(
			plugin(`config() { fs.writeFileSync(path.join(here, 'resources/views/blocks.php'), ''); },
buildStart() { fs.writeFileSync(path.join(here, 'resources/views/blocks.php'), ''); }`)
		);
		expect(pre.skipped).toEqual([{ name: 'manifest', files: ['resources/views/blocks.php'] }]);
		expect(pre.residual).toEqual([]);

		const late = await run(
			plugin(
				`generateBundle() { fs.writeFileSync(path.join(here, 'resources/views/blocks.php'), ''); }`
			)
		);
		expect(late.skipped).toEqual([]);
		expect(needed(late.residual)).toEqual([
			expect.objectContaining({ what: expect.stringContaining('while the bundle runs') })
		]);
	});
});
