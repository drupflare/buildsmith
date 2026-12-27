import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';
import { compileTailwind } from '../../src/vite/plugins/tailwind';
import type { ViteProject } from '../../src/vite/types';

function projectOf(files: Record<string, string>): ViteProject {
	const bytes = new Map(Object.entries(files).map(([p, t]) => [p, new TextEncoder().encode(t)]));
	return {
		entries: [...bytes].map(([path, b]) => ({ path, mode: '100644', size: b.length })),
		dir: '',
		read: async (path) => bytes.get(path) ?? null
	};
}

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

async function compiledFor(view: string): Promise<string> {
	const css = "@import 'tailwindcss';\n@source '../views/';";
	const project = projectOf({
		...tailwindPackage(),
		'resources/css/app.css': css,
		'resources/views/page.blade.php': view
	});
	const { css: out } = await compileTailwind({
		project,
		compiler: { compile: compile as never },
		file: 'resources/css/app.css',
		css,
		outDir: 'public/build'
	});
	return out;
}

async function compiledWith(
	files: Record<string, string>,
	css = "@import 'tailwindcss';"
): Promise<string> {
	const project = projectOf({ ...tailwindPackage(), 'resources/css/app.css': css, ...files });
	const { css: out } = await compileTailwind({
		project,
		compiler: { compile: compile as never },
		file: 'resources/css/app.css',
		css,
		outDir: 'public/build'
	});
	return out;
}

describe('tailwind gitignore', () => {
	it('skips a file the project .gitignore excludes', async () => {
		const out = await compiledWith({
			'.gitignore': '*.html\n',
			'resources/views/ignored.html': '<p class="text-red-500"></p>',
			'resources/views/page.blade.php': '<p class="underline"></p>'
		});
		expect(out).not.toMatch(/\.text-red-500\s*\{/);
		expect(out).toMatch(/\.underline\s*\{/);
	});

	it('keeps a file that a later negated pattern names', async () => {
		const out = await compiledWith({
			'.gitignore': '*.html\n!keep.html\n',
			'a.html': '<p class="brightness-50"></p>',
			'keep.html': '<p class="contrast-50"></p>'
		});
		expect(out).not.toMatch(/\.brightness-50\s*\{/);
		expect(out).toMatch(/\.contrast-50\s*\{/);
	});

	it('keeps a file inside an excluded directory excluded, even when negated', async () => {
		const out = await compiledWith({
			'.gitignore': 'build/\n!build/keep.html\n',
			'build/keep.html': '<p class="saturate-50"></p>'
		});
		expect(out).not.toMatch(/\.saturate-50\s*\{/);
	});

	it('applies a nested .gitignore to its own directory and overrides the root', async () => {
		const out = await compiledWith({
			'.gitignore': '*.html\n',
			'sub/.gitignore': '!keep.html\n',
			'a.html': '<p class="grayscale"></p>',
			'sub/keep.html': '<p class="invert"></p>',
			'sub/other.html': '<p class="sepia"></p>'
		});
		expect(out).not.toMatch(/\.grayscale\s*\{/);
		expect(out).toMatch(/\.invert\s*\{/);
		expect(out).not.toMatch(/\.sepia\s*\{/);
	});

	it('matches anchored patterns from the .gitignore directory only', async () => {
		const out = await compiledWith({
			'.gitignore': '/root.html\ndocs/*.html\n**/x.html\n',
			'root.html': '<p class="skew-x-6"></p>',
			'sub/root.html': '<p class="skew-y-6"></p>',
			'docs/a.html': '<p class="scale-75"></p>',
			'docs/deep/b.html': '<p class="scale-90"></p>',
			'x.html': '<p class="rotate-6"></p>',
			'sub/deep/x.html': '<p class="rotate-12"></p>'
		});
		expect(out).not.toMatch(/\.skew-x-6\s*\{/);
		expect(out).toMatch(/\.skew-y-6\s*\{/);
		expect(out).not.toMatch(/\.scale-75\s*\{/);
		expect(out).toMatch(/\.scale-90\s*\{/);
		expect(out).not.toMatch(/\.rotate-6\s*\{/);
		expect(out).not.toMatch(/\.rotate-12\s*\{/);
	});

	it('matches a trailing-slash pattern to directories only', async () => {
		const out = await compiledWith({
			'.gitignore': 'out.tmp/\n',
			'out.tmp/z.html': '<p class="blur-sm"></p>',
			'keep/out.tmp': '<p class="blur-md"></p>'
		});
		expect(out).not.toMatch(/\.blur-sm\s*\{/);
		expect(out).toMatch(/\.blur-md\s*\{/);
	});

	it('includes what an explicit @source names, even inside a gitignored directory', async () => {
		const out = await compiledWith(
			{
				'.gitignore': '/vendor\n',
				'vendor/pkg/v.blade.php': '<p class="rotate-45"></p>'
			},
			"@import 'tailwindcss' source(none);\n@source '../../vendor/pkg/';"
		);
		expect(out).toMatch(/\.rotate-45\s*\{/);
	});

	it('applies a nested .gitignore to an explicit @source under its directory', async () => {
		const out = await compiledWith(
			{
				'resources/views/.gitignore': 'x.blade.php\n',
				'resources/views/x.blade.php': '<p class="grayscale-0"></p>',
				'resources/views/y.blade.php': '<p class="invert-0"></p>'
			},
			"@import 'tailwindcss' source(none);\n@source '../views/';"
		);
		expect(out).not.toMatch(/\.grayscale-0\s*\{/);
		expect(out).toMatch(/\.invert-0\s*\{/);
	});
});

describe('tailwind gitignore, explicit extension patterns', () => {
	it('does not apply any .gitignore to an explicit @source whose pattern ends in an extension', async () => {
		const out = await compiledWith(
			{
				'.gitignore': '/vendor\n',
				'resources/views/.gitignore': 'x.blade.php\n',
				'resources/views/x.blade.php': '<p class="grayscale-0"></p>',
				'resources/views/y.blade.php': '<p class="invert-0"></p>',
				'vendor/pkg/v.blade.php': '<p class="rotate-45"></p>'
			},
			"@import 'tailwindcss' source(none);\n@source '../views/*.blade.php';\n@source '../../vendor/**/*.blade.php';"
		);
		expect(out).toMatch(/\.grayscale-0\s*\{/);
		expect(out).toMatch(/\.invert-0\s*\{/);
		expect(out).toMatch(/\.rotate-45\s*\{/);
	});
});

describe('tailwind candidates', () => {
	it('reads the class of a selector in an inline stylesheet, not a dotted name', async () => {
		const out = await compiledFor(
			'<style>.static{position:static}.h-1\\.5{height:6px}.filter{filter:none}.\\!filter{filter:blur(2px)}</style>'
		);
		expect(out).toMatch(/\.static\s*\{/);
		expect(out).toMatch(/\.h-1\s*\{/);
		expect(out).toMatch(/\.filter\s*\{/);
		expect(out).not.toMatch(/\\!filter\s*\{/);
	});

	it('keeps commas inside an arbitrary value', async () => {
		const out = await compiledFor('<p class="shadow-[0px_1px_2px_rgba(0,0,0,0.06)]"></p>');
		expect(out).toContain('rgba(0,0,0,0.06)');
	});

	it('keeps a dot that is followed by a digit inside a class', async () => {
		const out = await compiledFor('<p class="w-1.5 h-14.5"></p>');
		expect(out).toMatch(/\.w-1\\\.5\s*\{/);
		expect(out).toMatch(/\.h-14\\\.5\s*\{/);
	});

	it('keeps a dot inside an arbitrary value', async () => {
		const out = await compiledFor('<p class="bg-[url(/img/a.png)]"></p>');
		expect(out).toContain('url(/img/a.png)');
	});

	it('drops the rest of a class name after an escape', async () => {
		const out = await compiledFor(
			'<style>.lg\\:grow{flex-grow:1}.before\\:top-1\\/2:before{content:""}</style>'
		);
		expect(out).not.toMatch(/\.grow\s*\{/);
		expect(out).not.toMatch(/\.top-1\s*\{/);
	});

	it('does not read a CSS value that ends at a brace or semicolon as a class', async () => {
		const out = await compiledFor('<style>div{display:block}.flex{display:flex}</style>');
		expect(out).not.toMatch(/\.block\s*\{/);
		expect(out).toMatch(/\.flex\s*\{/);
	});

	it('does not turn a domain name into a class', async () => {
		const out = await compiledFor('<a href="https://tailwindcss.com/docs">docs</a>');
		expect(out).not.toMatch(/\.com\s*\{/);
	});
});
