import { Marked } from 'marked';
import { gfmHeadingId } from 'marked-gfm-heading-id';
import { statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHighlighter, type BundledLanguage } from 'shiki';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = 'https://github.com/drupflare/buildsmith';
const LANGUAGES: BundledLanguage[] = ['typescript', 'shellscript', 'json'];
const ALIASES: Record<string, BundledLanguage> = {
	sh: 'shellscript',
	bash: 'shellscript',
	ts: 'typescript',
	jsonc: 'json'
};
const PLACEHOLDER = '<!-- readme -->';

export interface SiteOptions {
	readme: string;
	template: string;
	repo: string;
	ref?: string;
	/** The working tree, to tell a directory link from a file link. */
	root?: string;
}

/** Renders the README into the landing page template, with fences highlighted at build time. */
export async function renderSite(options: SiteOptions): Promise<string> {
	const ref = options.ref ?? 'master';
	const highlighter = await createHighlighter({
		themes: ['github-light', 'github-dark'],
		langs: LANGUAGES
	});

	const renderer = new Marked({ async: true, gfm: true });
	renderer.use(gfmHeadingId());
	renderer.use({
		async: true,
		walkTokens(token) {
			if (token.type === 'link' && isRelative(token.href)) {
				token.href = repository(options.repo, ref, token.href, options.root);
			}
			if (token.type === 'code') {
				token.text = highlighter.codeToHtml(token.text, {
					lang: resolve(token.lang),
					themes: { light: 'github-light', dark: 'github-dark' },
					defaultColor: false
				});
				token.escaped = true;
			}
		},
		renderer: {
			code: ({ text }) => text
		}
	});

	const body = await renderer.parse(withoutTitle(options.readme));
	highlighter.dispose();

	if (!options.template.includes(PLACEHOLDER)) {
		throw new Error(`the template has no ${PLACEHOLDER} line to render into`);
	}
	return options.template.replace(PLACEHOLDER, scrollableTables(body).trimEnd());
}

function isRelative(href: string): boolean {
	return !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('#') && !href.startsWith('/');
}

/** A repository URL for a path, with `tree` for a directory and `blob` for a file. */
function repository(repo: string, ref: string, path: string, root?: string): string {
	const relative = path.replace(/^\.\//, '').replace(/\/$/, '');
	const directory =
		root !== undefined &&
		statSync(join(root, relative), { throwIfNoEntry: false })?.isDirectory();
	return `${repo}/${directory ? 'tree' : 'blob'}/${ref}/${relative}`;
}

function scrollableTables(html: string): string {
	return html
		.replaceAll('<table>', '<div class="table"><table>')
		.replaceAll('</table>', '</table></div>');
}

function resolve(lang: string | undefined): BundledLanguage | 'text' {
	if (!lang) return 'text';
	const named = lang.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
	const aliased = ALIASES[named] ?? (named as BundledLanguage);
	return LANGUAGES.includes(aliased) ? aliased : 'text';
}

/** Drops the leading header block or title and tagline, which the template states itself. */
function withoutTitle(readme: string): string {
	return readme
		.replace(/^<div[\s\S]*?\n<\/div>\s*\n+(---\s*\n+)?/, '')
		.replace(/^#[^\n]*\n+(>[^\n]*\n+)?/, '');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const root = join(here, '../..');
	const page = await renderSite({
		readme: await readFile(join(root, 'README.md'), 'utf8'),
		template: await readFile(join(here, 'template.html'), 'utf8'),
		repo: REPO,
		root
	});
	await writeFile(join(root, 'docs/index.html'), page);
	console.log(`docs: wrote ${join(root, 'docs/index.html')}`);
}
