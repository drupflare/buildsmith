import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const outDir = join(root, 'scripts/docs/.fences');

interface Fence {
	file: string;
	/** 1-based line of the opening fence */
	line: number;
	flags: string[];
	code: string;
}

/** The `ts` and `typescript` fences of one page. A fence flagged `no-check` is still listed. */
function extractFences(markdown: string, file: string): Fence[] {
	const lines = markdown.split(/\r?\n/);
	const fences: Fence[] = [];
	for (let i = 0; i < lines.length; i++) {
		const open = /^```(\S*)\s*(.*)$/.exec(lines[i] ?? '');
		if (!open) continue;
		const [, language = '', rest = ''] = open;
		const body: string[] = [];
		let j = i + 1;
		for (; j < lines.length && !/^```\s*$/.test(lines[j] ?? ''); j++) body.push(lines[j] ?? '');
		if (language === 'ts' || language === 'typescript') {
			fences.push({
				file,
				line: i + 1,
				flags: rest.split(/\s+/).filter(Boolean),
				code: `${body.join('\n')}\n`
			});
		}
		i = j;
	}
	return fences;
}

/** The published pages, read from the nav so an unlisted page is not checked by accident. */
function navPages(): string[] {
	const manifest = JSON.parse(readFileSync(join(root, 'docs/nav.json'), 'utf8')) as {
		groups: { pages: { path?: string }[]; sections?: { pages: { path?: string }[] }[] }[];
	};
	return manifest.groups
		.flatMap((group) => [group, ...(group.sections ?? [])])
		.flatMap((block) => block.pages.map((page) => page.path ?? ''))
		.filter((path) => path.endsWith('.md'));
}

const fences = navPages().flatMap((page) =>
	extractFences(readFileSync(join(root, page), 'utf8'), page)
);
const checked = fences.filter((fence) => !fence.flags.includes('no-check'));
const planned = checked.map((fence, index) => {
	const slug = fence.file.replace(/\.md$/, '').replaceAll('/', '-');
	return { fence, path: join(outDir, `${slug}-${index + 1}.ts`) };
});

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const { fence, path } of planned) writeFileSync(path, fence.code);

const config = ts.readConfigFile(join(root, 'scripts/docs/tsconfig.fences.json'), ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, join(root, 'scripts/docs'));
const program = ts.createProgram({
	rootNames: planned.map(({ path }) => path),
	options: parsed.options
});
const problems = ts.getPreEmitDiagnostics(program).map((diagnostic) => {
	const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
	const file = diagnostic.file;
	const owner = planned.find(({ path }) => resolve(path) === file?.fileName);
	if (!file || diagnostic.start === undefined || !owner) {
		return `${file?.fileName ?? 'program'} error TS${diagnostic.code}: ${message}`;
	}
	const at = file.getLineAndCharacterOfPosition(diagnostic.start);
	const line = owner.fence.line + at.line + 1;
	return `${owner.fence.file}:${line}:${at.character + 1} error TS${diagnostic.code}: ${message}`;
});

rmSync(outDir, { recursive: true, force: true });
console.log(
	`fences: ${checked.length} compiled in ${new Set(checked.map((f) => f.file)).size} pages, ` +
		`${fences.length - checked.length} no-check`
);
for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exitCode = 1;
