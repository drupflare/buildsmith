import { transform } from 'lightningcss';
import { rolldown } from 'rolldown';
import { parseAst } from 'rolldown/parseAst';
import { describe, expect, it } from 'vitest';
import type { BuildEvent, TreeEntry } from '../../src/core/types';
import { createMemoryHost } from '../../src/hosts/memory';
import {
	planBuildScript,
	runBuildScript,
	type PlanNode,
	type RunBuildScriptOptions
} from '../../src/npm/build-script';

const encoder = new TextEncoder();

/** Plan leaves in run order. A null op means the item runs when its enclosing script runs. */
function leaves(
	node: PlanNode,
	inherited: string | null = null
): { op: string | null; kind: string; text: string; why?: string }[] {
	const op = node.op ?? inherited;
	if (node.kind === 'script') return node.items.flatMap((item) => leaves(item, op));
	const base = {
		op,
		kind: node.kind === 'task' ? node.command.tool : 'refused',
		text: node.text
	};
	return [node.kind === 'refused' ? { ...base, why: node.why } : base];
}

function shape(scripts: Record<string, string>, name = 'build') {
	return leaves(planBuildScript(scripts, name).root).map((l) => ({
		op: l.op,
		kind: l.kind,
		text: l.text,
		...(l.why ? { why: l.why } : {})
	}));
}

function treeOf(
	files: Record<string, string>,
	dir = ''
): {
	entries: TreeEntry[];
	read: RunBuildScriptOptions['project']['read'];
} {
	const bytes = new Map(
		Object.entries(files).map(([path, text]) => [
			`${dir ? `${dir}/` : ''}${path}`,
			encoder.encode(text)
		])
	);
	const entries: TreeEntry[] = [...bytes].map(([path, b]) => ({
		path,
		mode: '100644',
		size: b.length
	}));
	return { entries, read: async (path) => bytes.get(path) ?? null };
}

function run(
	files: Record<string, string>,
	scripts: Record<string, string>,
	options: Partial<RunBuildScriptOptions> & { dir?: string; name?: string } = {}
) {
	const tree = treeOf(files, options.dir);
	const host = createMemoryHost();
	const events: BuildEvent[] = [];
	return runBuildScript({
		scripts,
		name: options.name ?? 'build',
		project: { ...tree, dir: options.dir ?? '' },
		host,
		bundler: { rolldown: rolldown as never },
		css: { transform: (o) => transform(o as never) as never },
		parse: (source, lang) => parseAst(source, { lang }),
		onEvent: (event) => events.push(event),
		...options
	}).then((result) => ({ result, events }));
}

function paths(entries: readonly TreeEntry[]): string[] {
	return entries.map((e) => e.path).sort();
}

describe('planBuildScript', () => {
	it('plans a plain vite build with its flags', () => {
		expect(
			shape({
				build: 'NODE_ENV=production vite build --config vite.prod.js --mode staging --base=/x/ --outDir out'
			})
		).toEqual([
			{
				op: null,
				kind: 'vite',
				text: 'NODE_ENV=production vite build --config vite.prod.js --mode staging --base=/x/ --outDir out'
			}
		]);
	});

	it('reads cross-env as an environment prefix', () => {
		const [leaf] = leaves(
			planBuildScript({ build: 'cross-env NODE_ENV=production vite build' }).root
		);
		expect(leaf).toMatchObject({ kind: 'vite' });
	});

	it('refuses cross-env flags and vite flags it does not model', () => {
		expect(shape({ build: 'cross-env --foo vite build' })[0]).toMatchObject({
			kind: 'refused'
		});
		expect(shape({ build: 'vite build --watch' })[0]).toMatchObject({
			kind: 'refused',
			why: expect.stringContaining('--watch')
		});
		expect(shape({ build: 'vite' })[0]).toMatchObject({ kind: 'refused' });
	});

	it('wraps pre and post hooks around npm scripts, joined with &&', () => {
		expect(
			shape({ prebuild: 'rm -rf dist', build: 'vite build', postbuild: 'mkdir -p dist/x' })
		).toEqual([
			{ op: null, kind: 'rm', text: 'rm -rf dist' },
			{ op: '&&', kind: 'vite', text: 'vite build' },
			{ op: '&&', kind: 'mkdir', text: 'mkdir -p dist/x' }
		]);
	});

	it('expands npm run references in place and keeps the operator they came with', () => {
		expect(shape({ build: 'npm run clean && vite build', clean: 'rimraf dist' })).toEqual([
			{ op: null, kind: 'rimraf', text: 'rimraf dist' },
			{ op: '&&', kind: 'vite', text: 'vite build' }
		]);
	});

	it('refuses a cycle of script references', () => {
		const plan = shape({ a: 'npm run b', b: 'npm run a' }, 'a');
		expect(plan).toEqual([
			expect.objectContaining({ kind: 'refused', why: expect.stringContaining('cycle') })
		]);
	});

	it('refuses shell syntax it cannot run and keeps the command text', () => {
		const cases: [string, string][] = [
			['vite build | tee log', 'pipe'],
			['vite build > log', 'redirect'],
			['vite build || echo failed', '||'],
			['vite build &', 'background'],
			['echo $HOME', '$'],
			['rm -rf `pwd`', '`']
		];
		for (const [text] of cases) {
			expect(shape({ build: text })[0]).toMatchObject({ kind: 'refused', text });
		}
	});

	it('refuses an unknown tool and a run with arguments', () => {
		expect(shape({ build: 'tsc --noEmit' })[0]).toMatchObject({
			kind: 'refused',
			why: expect.stringContaining('tsc')
		});
		expect(shape({ build: 'npm run build -- --foo' })[0]).toMatchObject({ kind: 'refused' });
	});

	it('does not treat quoted glob characters or quoted operators as syntax', () => {
		const [leaf] = leaves(planBuildScript({ build: 'rm -rf "dist/*.map"' }).root);
		expect(leaf).toMatchObject({ kind: 'rm' });
		expect(shape({ build: `echo "a && b"` })[0]).toMatchObject({ kind: 'refused' });
	});

	it('refuses paths that leave the project or enter .git', () => {
		for (const text of ['rm -rf ../x', 'rm -rf /etc', 'rm -rf .git', 'rm -rf .', 'cp a ../b']) {
			expect(shape({ build: text })[0]).toMatchObject({ kind: 'refused' });
		}
	});

	it('refuses a missing script and a pre hook on a runner that does not model it', () => {
		expect(shape({ build: 'npm run nope' })[0]).toMatchObject({ kind: 'refused' });
		expect(
			shape({ build: 'bun run compile', compile: 'vite build', precompile: 'rm -rf dist' })
		).toEqual([
			expect.objectContaining({ kind: 'refused', why: expect.stringContaining('hook') })
		]);
	});
});

describe('runBuildScript file commands', () => {
	const files = { 'a.txt': 'a', 'src/one.js': '1', 'src/deep/two.js': '2', 'dist/old.js': 'o' };

	it('removes a directory only with -r and reports what changed', async () => {
		const failed = await run(files, { build: 'rm dist' });
		expect(failed.result.status).toBe('failed');
		const { result } = await run(files, { build: 'rm -rf dist' });
		expect(result.status).toBe('ok');
		expect(paths(result.entries)).toEqual(['a.txt', 'src/deep/two.js', 'src/one.js']);
		expect(result.changed.removed).toEqual(['dist/old.js']);
	});

	it('rimraf ignores a missing path and expands globstar', async () => {
		const { result } = await run(files, { build: 'rimraf "nope" src/**/*.js' });
		expect(result.status).toBe('ok');
		expect(paths(result.entries)).toEqual(['a.txt', 'dist/old.js']);
	});

	it('fails rm on a missing path unless -f', async () => {
		expect((await run(files, { build: 'rm missing.txt' })).result.status).toBe('failed');
		expect((await run(files, { build: 'rm -f missing.txt' })).result.status).toBe('ok');
	});

	it('expands a one-segment glob in rm and leaves the hidden and nested files alone', async () => {
		const { result } = await run(files, { build: 'rm src/*.js' });
		expect(paths(result.entries)).toEqual(['a.txt', 'dist/old.js', 'src/deep/two.js']);
	});

	it('copies files into a directory and a tree with -r', async () => {
		const { result } = await run(files, { build: 'cp -r src out && cp a.txt out/' });
		expect(paths(result.entries)).toEqual([
			'a.txt',
			'dist/old.js',
			'out/a.txt',
			'out/deep/two.js',
			'out/one.js',
			'src/deep/two.js',
			'src/one.js'
		]);
	});

	it('refuses to copy a directory without -r or into itself', async () => {
		expect((await run(files, { build: 'cp src out' })).result.status).toBe('failed');
		expect((await run(files, { build: 'cp -r src src/inside' })).result.status).toBe('failed');
	});

	it('moves a file into a directory that mkdir made in the same run', async () => {
		const { result } = await run(files, { build: 'mkdir -p out && mv a.txt out' });
		expect(paths(result.entries)).toContain('out/a.txt');
		expect(paths(result.entries)).not.toContain('a.txt');
	});

	it('mkdir without -p fails on an existing path', async () => {
		expect((await run(files, { build: 'mkdir src' })).result.status).toBe('failed');
		expect((await run(files, { build: 'mkdir -p src' })).result.status).toBe('ok');
	});

	it('refuses to move a link or write beneath one, and changes nothing', async () => {
		const tree = treeOf({ 'a.txt': 'a', 'deep/link': '../a.txt', out: '..' });
		const entries = tree.entries.map((entry) =>
			entry.path === 'a.txt' ? entry : { ...entry, mode: '120000' as const }
		);
		for (const build of ['mv deep/link moved', 'cp -r deep copy', 'cp a.txt out/b.txt']) {
			const result = await runBuildScript({
				scripts: { build },
				project: { ...tree, entries, dir: '' },
				host: createMemoryHost(),
				bundler: { rolldown: rolldown as never },
				parse: (source, lang) => parseAst(source, { lang })
			});
			expect(result.status, build).toBe('failed');
			expect(paths(result.entries), build).toEqual(['a.txt', 'deep/link', 'out']);
		}
	});

	it('cpy keeps the path below the glob base unless --flat', async () => {
		const { result } = await run(files, { build: 'cpy "src/**/*.js" out' });
		expect(paths(result.entries)).toContain('out/one.js');
		expect(paths(result.entries)).toContain('out/deep/two.js');
		const flat = await run(files, { build: 'cpy --flat "src/**/*.js" out' });
		expect(paths(flat.result.entries)).toContain('out/two.js');
	});
});

describe('runBuildScript with the vite task', () => {
	const viteFiles = {
		'vite.config.js': `export default { base: '/t/', build: { outDir: 'dist', manifest: false, rollupOptions: { input: 'src/main.js' } } };`,
		'src/main.js': `export const answer = 42;`,
		'dist/stale.js': 'old'
	};

	it('builds with the config, empties the default outDir and reports the outputs', async () => {
		const { result } = await run(viteFiles, { build: 'vite build' });
		expect(result.status).toBe('ok');
		expect(paths(result.entries).filter((p) => p.startsWith('dist/'))).toEqual(
			expect.arrayContaining([expect.stringMatching(/^dist\/assets\/main-.*\.js$/)])
		);
		expect(paths(result.entries)).not.toContain('dist/stale.js');
		expect(result.changed.added.length).toBeGreaterThan(0);
	});

	it('applies --outDir and --base over the config', async () => {
		const { result } = await run(viteFiles, { build: 'vite build --outDir=out --base /cdn/' });
		expect(paths(result.entries).some((p) => p.startsWith('out/'))).toBe(true);
		expect(paths(result.entries)).toContain('dist/stale.js');
	});

	it('reads the config named by --config', async () => {
		const files = {
			'configs/vite.alt.js': `export default { base: '/alt/', build: { outDir: 'alt', manifest: false, rollupOptions: { input: 'src/main.js' } } };`,
			'src/main.js': `export const answer = 42;`
		};
		const { result } = await run(files, { build: 'vite build --config configs/vite.alt.js' });
		expect(result.status).toBe('ok');
		expect(paths(result.entries).some((p) => p.startsWith('alt/'))).toBe(true);
	});

	it('stops an && chain after a failed command and lists what did not run', async () => {
		const { result } = await run(viteFiles, { build: 'rm missing && vite build' });
		expect(result.status).toBe('failed');
		expect(result.tasks.map((t) => t.status)).toEqual(['failed', 'skipped']);
	});

	it('runs a ; command after an unsupported one and reports the unsupported one', async () => {
		const { result } = await run({ 'a.txt': 'a' }, { build: 'tsc --noEmit; rm a.txt' });
		expect(result.tasks.map((t) => t.status)).toEqual(['unsupported', 'ok']);
		expect(paths(result.entries)).toEqual([]);
		expect(result.status).toBe('ok');
	});
});
