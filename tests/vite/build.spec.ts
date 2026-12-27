import { transform } from 'lightningcss';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rolldown } from 'rolldown';
import { compile } from 'tailwindcss';
import { describe, expect, it, vi } from 'vitest';
import { digestOf } from '../../src/core/hash';
import type { BuildEvent, Digest, TreeEntry } from '../../src/core/types';
import { buildVite, ViteBuildRefused } from '../../src/vite/build';
import { inlineImports } from '../../src/vite/plugins/css';
import { resolveSpecifier } from '../../src/vite/plugins/resolve';
import { themeVars } from '../../src/vite/plugins/tailwind';
import { wordpressImports, wordpressModule } from '../../src/vite/plugins/wordpress';
import { themeJson } from '../../src/vite/plugins/wordpress-theme-json';
import type { BuildConfig, ViteProject } from '../../src/vite/types';

function projectOf(files: Record<string, string>): ViteProject {
	const bytes = new Map(Object.entries(files).map(([p, t]) => [p, new TextEncoder().encode(t)]));
	const entries: TreeEntry[] = [...bytes].map(([path, b]) => ({
		path,
		mode: '100644',
		size: b.length
	}));
	return {
		entries,
		dir: '',
		read: async (path) => bytes.get(path) ?? null
	};
}

function configOf(overrides: Partial<BuildConfig> = {}): BuildConfig {
	return {
		file: 'vite.config.js',
		base: '/theme/public/build/',
		outDir: 'public/build',
		assetsDir: 'assets',
		manifest: 'manifest.json',
		input: ['resources/css/app.css', 'resources/js/app.js'],
		root: '',
		publicDir: false,
		alias: [],
		define: {},
		sourcemap: false,
		minify: true,
		plugins: [],
		skipped: [],
		residual: [],
		...overrides
	};
}

function hostOf() {
	const store = new Map<Digest, Uint8Array>();
	return {
		store,
		host: {
			blobs: {
				putSync(bytes: Uint8Array): Digest {
					const digest = digestOf('sha256', bytes);
					store.set(digest, bytes);
					return digest;
				}
			}
		} as never
	};
}

/** The installed tailwindcss stylesheets, placed in the tree where `@import 'tailwindcss'` looks. */
function tailwindPackage(): Record<string, string> {
	const dir = resolve('node_modules/tailwindcss');
	const files: Record<string, string> = {};
	for (const name of [
		'package.json',
		'index.css',
		'theme.css',
		'utilities.css',
		'preflight.css'
	]) {
		files[`node_modules/tailwindcss/${name}`] = readFileSync(`${dir}/${name}`, 'utf8');
	}
	return files;
}

const bundler = { rolldown: rolldown as never };
const css = { transform: (o: Record<string, unknown>) => transform(o as never) as never };

function textOf(files: TreeEntry[], store: Map<Digest, Uint8Array>, path: string): string {
	const entry = files.find((f) => f.path === path);
	return new TextDecoder().decode(store.get(entry?.digest as Digest));
}

describe('buildVite', () => {
	it('refuses a config with a needed residual before bundling', async () => {
		const project = projectOf({ 'resources/js/app.js': 'export {};' });
		const config = configOf({
			residual: [
				{
					kind: 'function',
					what: 'build.rollupOptions.output.manualChunks',
					file: 'vite.config.js',
					line: 9,
					needed: true
				}
			]
		});
		const spy = vi.fn();
		const { host } = hostOf();
		await expect(
			buildVite({ project, config, host, bundler: { rolldown: spy } as never })
		).rejects.toBeInstanceOf(ViteBuildRefused);
		expect(spy).not.toHaveBeenCalled();
	});

	it('refuses a plugin it does not build, by name', async () => {
		const project = projectOf({ 'resources/js/app.js': 'export {};' });
		const config = configOf({ plugins: [{ name: 'vue' }] });
		const { host } = hostOf();
		await expect(buildVite({ project, config, host, bundler, css })).rejects.toThrow(
			/plugin vue/
		);
	});

	it('writes hashed JS and CSS, the manifest, the laravel assets and the wordpress deps file', async () => {
		const project = projectOf({
			'resources/css/app.css': 'body { color: red; }',
			'resources/js/app.js':
				"import domReady from '@wordpress/dom-ready';\ndomReady(() => {});",
			'resources/images/logo.svg': '<svg/>',
			'resources/images/.gitkeep': ''
		});
		const config = configOf({
			plugins: [
				{
					name: 'laravel',
					input: [],
					publicDirectory: 'public',
					buildDirectory: 'build',
					assets: ['resources/images/**']
				},
				{ name: 'wordpress' }
			]
		});
		const { host, store } = hostOf();
		const result = await buildVite({ project, config, host, bundler, css });

		const manifest = result.manifest as Record<string, Record<string, unknown>>;
		expect(Object.keys(manifest).sort()).toEqual([
			'app.deps.json',
			'resources/css/app.css',
			'resources/images/logo.svg',
			'resources/js/app.js'
		]);
		expect(manifest['resources/css/app.css']).toMatchObject({
			file: expect.stringMatching(/^assets\/app-[0-9a-f]{8}\.css$/),
			names: ['app.css'],
			isEntry: true
		});
		expect(manifest['resources/js/app.js']).toMatchObject({ name: 'app', isEntry: true });
		expect(manifest['resources/images/logo.svg']).toMatchObject({
			file: expect.stringMatching(/^assets\/logo-[0-9a-f]{8}\.svg$/)
		});
		expect(manifest['resources/images/.gitkeep']).toBeUndefined();
		expect(manifest['app.deps.json']).toMatchObject({ src: 'app.deps.json' });
		expect(textOf(result.files, store, 'public/build/manifest.json')).toBe(
			JSON.stringify(manifest, null, 2)
		);

		const js = result.files.find((f) => /assets\/app-[\w-]+\.js$/.test(f.path));
		expect(js).toBeDefined();
		expect(textOf(result.files, store, js?.path as string)).toContain('globalThis.wp.domReady');
	});

	it('lowers CSS nesting to the build target', async () => {
		const project = projectOf({ 'resources/css/app.css': '.a { & .b { color: red; } }' });
		const config = configOf({ input: ['resources/css/app.css'], minify: false });
		const { host, store } = hostOf();
		const result = await buildVite({ project, config, host, bundler, css });
		const file = result.files.find((f) => f.path.endsWith('.css'));
		expect(textOf(result.files, store, file?.path as string)).toContain('.a .b');
	});

	it('writes wordpress deps for an entry that imports a @wordpress package', async () => {
		const project = projectOf({
			'resources/js/editor.js':
				"import domReady from '@wordpress/dom-ready';\ndomReady(() => {});"
		});
		const config = configOf({
			input: ['resources/js/editor.js'],
			plugins: [{ name: 'wordpress' }]
		});
		const { host, store } = hostOf();
		const result = await buildVite({ project, config, host, bundler, css });
		const manifest = result.manifest as Record<string, { file: string }>;
		expect(manifest['editor.deps.json']?.file).toMatch(
			/^assets\/editor\.deps-[0-9a-f]{8}\.json$/
		);
		expect(
			JSON.parse(
				textOf(result.files, store, `public/build/${manifest['editor.deps.json']?.file}`)
			)
		).toEqual(['wp-dom-ready']);
	});
});

describe('root, publicDir and target', () => {
	it('builds from the Vite root that config.root names', async () => {
		const project = projectOf({
			'site/resources/js/app.js': 'export const a = 1;'
		});
		const config = configOf({ root: 'site', input: ['resources/js/app.js'] });
		const { host } = hostOf();
		const result = await buildVite({ project, config, host, bundler, css });
		const manifest = result.manifest as Record<string, { file: string }>;
		expect(Object.keys(manifest)).toEqual(['resources/js/app.js']);
		expect(manifest['resources/js/app.js']?.file).toMatch(/^assets\/app-[\w-]+\.js$/);
		expect(result.files.map((f) => f.path)).toContain(
			`site/public/build/${manifest['resources/js/app.js']?.file}`
		);
	});

	it('copies publicDir into the output root unhashed and keeps it out of the manifest', async () => {
		const project = projectOf({
			'static/robots.txt': 'User-agent: *',
			'static/nested/a.txt': 'a',
			'resources/js/app.js': 'export {};'
		});
		const config = configOf({ input: ['resources/js/app.js'], publicDir: 'static' });
		const { host, store } = hostOf();
		const result = await buildVite({ project, config, host, bundler, css });
		expect(textOf(result.files, store, 'public/build/robots.txt')).toBe('User-agent: *');
		expect(textOf(result.files, store, 'public/build/nested/a.txt')).toBe('a');
		expect(Object.keys(result.manifest as object)).toEqual(['resources/js/app.js']);
	});

	it('copies nothing when publicDir is false', async () => {
		const project = projectOf({
			'public/robots.txt': 'User-agent: *',
			'resources/js/app.js': 'export {};'
		});
		const config = configOf({ input: ['resources/js/app.js'], publicDir: false });
		const { host } = hostOf();
		const result = await buildVite({ project, config, host, bundler, css });
		expect(result.files.map((f) => f.path).some((p) => p.endsWith('robots.txt'))).toBe(false);
	});

	it('lowers JS syntax to build.target', async () => {
		const project = projectOf({ 'resources/js/app.js': 'export const a = (b) => b?.c;' });
		const { host, store } = hostOf();
		const lowered = await buildVite({
			project,
			config: configOf({ input: ['resources/js/app.js'], minify: false, target: 'chrome60' }),
			host,
			bundler,
			css
		});
		const js = lowered.files.find((f) => f.path.endsWith('.js'));
		expect(textOf(lowered.files, store, js?.path as string)).not.toContain('?.');
		const plain = await buildVite({
			project,
			config: configOf({ input: ['resources/js/app.js'], minify: false }),
			host,
			bundler,
			css
		});
		const kept = plain.files.find((f) => f.path.endsWith('.js'));
		expect(textOf(plain.files, store, kept?.path as string)).toContain('?.');
	});

	it('takes CSS targets from the browser entries of build.target', async () => {
		const project = projectOf({ 'resources/css/app.css': '.a { color: oklch(60% 0.1 200); }' });
		const { host, store } = hostOf();
		const lowered = await buildVite({
			project,
			config: configOf({
				input: ['resources/css/app.css'],
				minify: false,
				target: ['es2020', 'chrome60']
			}),
			host,
			bundler,
			css
		});
		const file = lowered.files.find((f) => f.path.endsWith('.css'));
		expect(textOf(lowered.files, store, file?.path as string)).not.toContain('oklch');
	});
});

describe('build events', () => {
	it('names each stage, the committed plugin, the output count and a refusal', async () => {
		const project = projectOf({
			'resources/css/app.css': 'body { color: red; }',
			'resources/js/app.js': 'export {};',
			'static/robots.txt': 'User-agent: *',
			'resources/views/blocks/blocks-manifest.php': '<?php'
		});
		const config = configOf({
			input: ['resources/css/app.css', 'resources/js/app.js'],
			publicDir: 'static',
			skipped: [
				{
					name: 'sage-blocks-manifest',
					files: ['resources/views/blocks/blocks-manifest.php']
				}
			]
		});
		const { host } = hostOf();
		const events: BuildEvent[] = [];
		const result = await buildVite({
			project,
			config,
			host,
			bundler,
			css,
			onEvent: (e) => events.push(e)
		});
		const messages = events.map((e) => e.message);
		expect(messages.some((m) => m.includes('resources/css/app.css'))).toBe(true);
		expect(messages.some((m) => m.includes('resources/js/app.js'))).toBe(true);
		expect(
			messages.some(
				(m) => m.includes('sage-blocks-manifest') && m.includes('blocks-manifest.php')
			)
		).toBe(true);
		expect(messages.some((m) => m.includes('manifest.json'))).toBe(true);
		const outputs = events.find((e) => e.sub?.key === 'outputs');
		expect(outputs?.sub?.total).toBe(result.files.length);
		expect(events.every((e, i) => e.seq === i + 1)).toBe(true);

		const refused: BuildEvent[] = [];
		await expect(
			buildVite({
				project,
				config: configOf({ input: ['resources/js/app.js'], plugins: [{ name: 'vue' }] }),
				host,
				bundler,
				css,
				onEvent: (e) => refused.push(e)
			})
		).rejects.toThrow(/plugin vue/);
		const last = refused.at(-1);
		expect(last?.severity).toBe('error');
		expect(last?.message).toContain('plugin vue');
	});
});

describe('output paths', () => {
	it.each([
		['outDir', { outDir: '../dist' }],
		['outDir as an absolute path', { outDir: '/etc/dist' }],
		['assetsDir', { assetsDir: '../assets' }],
		['manifest', { manifest: '../manifest.json' }],
		['publicDir', { publicDir: '../static' }],
		['root', { root: '../site' }]
	])('refuses an unsafe %s before it writes anything', async (_name, overrides) => {
		const project = projectOf({ 'resources/js/app.js': 'export {};' });
		const config = configOf({ input: ['resources/js/app.js'], ...overrides });
		const spy = vi.fn();
		const { host } = hostOf();
		await expect(
			buildVite({ project, config, host, bundler: { rolldown: spy } as never })
		).rejects.toThrow(/unsafe path/);
		expect(spy).not.toHaveBeenCalled();
	});

	it('refuses an outDir inside .git', async () => {
		const project = projectOf({ 'resources/js/app.js': 'export {};' });
		const config = configOf({ input: ['resources/js/app.js'], outDir: '.git/hooks' });
		const { host } = hostOf();
		await expect(buildVite({ project, config, host, bundler, css })).rejects.toThrow(
			/unsafe path/
		);
	});

	it('refuses a publicDir file that lands inside .git', async () => {
		const project = projectOf({
			'static/.git/config': '[core]',
			'resources/js/app.js': 'export {};'
		});
		const config = configOf({ input: ['resources/js/app.js'], publicDir: 'static' });
		const { host } = hostOf();
		await expect(buildVite({ project, config, host, bundler, css })).rejects.toThrow(
			/unsafe path/
		);
	});

	it('refuses a laravel directory that leaves the tree', async () => {
		const project = projectOf({ 'resources/js/app.js': 'export {};' });
		const config = configOf({
			input: ['resources/js/app.js'],
			plugins: [
				{
					name: 'laravel',
					input: [],
					publicDirectory: '../public',
					buildDirectory: 'build',
					assets: []
				}
			]
		});
		const { host } = hostOf();
		await expect(buildVite({ project, config, host, bundler, css })).rejects.toThrow(
			/unsafe path/
		);
	});
});

describe('tailwind', () => {
	it('compiles the classes of views under @source and skips @source not', async () => {
		const project = projectOf({
			...tailwindPackage(),
			'resources/css/app.css':
				"@import 'tailwindcss';\n@source '../views/';\n@source not '../views/draft.blade.php';",
			'resources/views/page.blade.php': '<p class="text-red-500 underline"></p>',
			'resources/views/draft.blade.php': '<p class="rotate-45"></p>'
		});
		const { host, store } = hostOf();
		const config = configOf({
			input: ['resources/css/app.css'],
			plugins: [{ name: 'tailwind' }]
		});
		const result = await buildVite({
			project,
			config,
			host,
			bundler,
			css,
			tailwind: { compile: compile as never }
		});
		const cssFile = result.files.find((f) => /assets\/app-[0-9a-f]{8}\.css$/.test(f.path));
		const text = textOf(result.files, store, cssFile?.path as string);
		expect(text).toContain('.text-red-500');
		expect(text).toContain('.underline');
		expect(text).not.toContain('rotate-45');
	});
});

describe('resolveSpecifier', () => {
	it('follows package exports with the conditions in order and subpath patterns', async () => {
		const project = projectOf({
			'node_modules/pkg/package.json': JSON.stringify({
				exports: {
					'.': { import: './esm.js', require: './cjs.js' },
					'./feature/*': { style: './css/*.css', default: './dist/*.js' }
				}
			}),
			'node_modules/pkg/esm.js': '',
			'node_modules/pkg/css/a.css': '',
			'node_modules/pkg/dist/a.js': ''
		});
		expect(await resolveSpecifier(project, 'pkg', 'src/app.js', ['import'])).toBe(
			'node_modules/pkg/esm.js'
		);
		expect(await resolveSpecifier(project, 'pkg/feature/a', 'src/app.js', ['style'])).toBe(
			'node_modules/pkg/css/a.css'
		);
		expect(await resolveSpecifier(project, 'pkg/feature/a', 'src/app.js', ['import'])).toBe(
			'node_modules/pkg/dist/a.js'
		);
	});
});

describe('browser field', () => {
	it('maps a file of a package and a bare name through the package browser object', async () => {
		const project = projectOf({
			'node_modules/pkg/package.json': JSON.stringify({
				main: './index.js',
				browser: { './lib/node.js': './lib/browser.js', 'fs-like': './lib/null.js' }
			}),
			'node_modules/pkg/index.js': "import './lib/node.js';",
			'node_modules/pkg/lib/node.js': '',
			'node_modules/pkg/lib/browser.js': '',
			'node_modules/pkg/lib/null.js': ''
		});
		expect(
			await resolveSpecifier(project, './lib/node.js', 'node_modules/pkg/index.js', [
				'import'
			])
		).toBe('node_modules/pkg/lib/browser.js');
		expect(
			await resolveSpecifier(project, 'fs-like', 'node_modules/pkg/index.js', ['import'])
		).toBe('node_modules/pkg/lib/null.js');
	});

	it('maps a package entry that the browser object names', async () => {
		const project = projectOf({
			'node_modules/pkg/package.json': JSON.stringify({
				main: './index.js',
				browser: { './index.js': './browser.js' }
			}),
			'node_modules/pkg/index.js': '',
			'node_modules/pkg/browser.js': ''
		});
		expect(await resolveSpecifier(project, 'pkg', 'src/app.js', ['import'])).toBe(
			'node_modules/pkg/browser.js'
		);
	});
});

describe('css imports', () => {
	it('wraps an inlined import in the layer it names', async () => {
		const project = projectOf({
			'resources/css/app.css': "@import './vendor/base.css' layer(components);",
			'resources/css/vendor/base.css': '.a { color: red; }'
		});
		const out = await inlineImports(
			project,
			'resources/css/app.css',
			await readText(project, 'resources/css/app.css')
		);
		expect(out).toBe('@layer components {.a { color: red; }}');
	});
});

async function readText(project: ViteProject, path: string): Promise<string> {
	return new TextDecoder().decode((await project.read(path)) ?? new Uint8Array());
}

describe('wordpress and theme.json', () => {
	it('reads named imports into the global wp object', () => {
		const importer = "import { select as pick } from '@wordpress/data';";
		const code = wordpressModule('@wordpress/data', importer);
		expect(code).toContain('export const pick = m.select;');
		expect(wordpressImports(importer)).toEqual(['@wordpress/data']);
	});

	it('takes palette, font sizes and radii from the Tailwind theme, without weights or shadows', () => {
		const vars = themeVars(
			':root{--color-primary-50: oklch(97% .014 254.604);--color-black: #000;' +
				'--font-weight-bold: 700;--font-sans: "Segoe UI", sans-serif;' +
				'--text-base: 1rem;--text-small: 0.875rem;--text-xs: 0.75rem;--text-shadow-sm: 0 1px red;' +
				'--radius-md: 0.375rem;}'
		);
		const json = themeJson({ $schema: 'x', version: 3, settings: {} }, vars) as {
			settings: {
				color: { palette: { slug: string; name: string }[] };
				typography: Record<string, { slug: string; size?: string }[]>;
			};
		};
		expect(json.settings.color.palette.map((p) => [p.slug, p.name])).toEqual([
			['primary-50', 'Primary (50)'],
			['black', 'Black']
		]);
		expect(json.settings.typography.fontSizes?.map((s) => s.slug)).toEqual([
			'xs',
			'small',
			'base'
		]);
		expect(json.settings.typography.fontFamilies?.map((f) => f.slug)).toEqual(['sans']);
	});

	it('adds to the theme own entries and leaves a disabled group as written', () => {
		const vars = themeVars(':root{--color-black: #000;--text-base: 1rem;--radius-md: 4px;}');
		const base = {
			settings: {
				color: { palette: [{ slug: 'brand', name: 'Brand', color: '#111' }] },
				typography: {
					customFontSize: true,
					fontSizes: [{ slug: 'huge', name: 'huge', size: '64px' }]
				}
			}
		};
		const merged = themeJson(base, vars) as any;
		expect(merged.settings.color.palette.map((p: any) => p.slug)).toEqual(['brand', 'black']);
		expect(merged.settings.typography.fontSizes.map((f: any) => f.slug)).toEqual([
			'base',
			'huge'
		]);
		expect(merged.settings.typography.customFontSize).toBe(true);
		expect(merged.settings.typography.defaultFontSizes).toBe(false);

		const off = themeJson(base, vars, {
			disableTailwindColors: true,
			disableTailwindFontSizes: true,
			disableTailwindBorderRadius: true
		}) as any;
		expect(off.settings.color).toEqual(base.settings.color);
		expect(off.settings.typography.fontSizes).toEqual(base.settings.typography.fontSizes);
		expect(off.settings.border).toBeUndefined();
	});
});
