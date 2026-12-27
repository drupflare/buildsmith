import { BuildsmithError, type Stage } from '../core/errors';
import { createEventSink, nextTurn, type EventSink } from '../core/events';
import type { BlobStore, Digest, TreeEntry } from '../core/types';
import { assertSafePath } from '../storage/manifest';
import { runResidualPlugins, skipUnrunBuildStart } from './isolate';
import { inlineImports, urlRefs } from './plugins/css';
import { laravelAssetFiles, laravelOutDir } from './plugins/laravel';
import { resolveFile, resolveSpecifier } from './plugins/resolve';
import { TAILWIND_HINT, compileTailwind, type ThemeVars } from './plugins/tailwind';
import { baseOf, extOf, hashedName, joinTree, readText, shortHash } from './plugins/tree';
import { wordpressHandle, wordpressImports, wordpressModule } from './plugins/wordpress';
import { themeJson } from './plugins/wordpress-theme-json';
import type {
	BuildConfig,
	BuildViteOptions,
	BuildViteResult,
	ConfigResidual,
	ViteProject
} from './types';

type Json = Record<string, unknown>;

const TASK = 'vite';

const KNOWN_PLUGIN_NAMES = new Set(['laravel', 'tailwind', 'wordpress', 'wordpress-theme-json']);
const JS_INPUT = /\.(?:[cm]?[jt]sx?)$/;
const CONDITIONS = ['import', 'module', 'browser'];
/**
 * Lightning CSS targets as major << 16. Nesting is lowered below Chrome 112, Firefox 117 and Safari
 * 16.5; oklch is kept from Chrome 111, Firefox 113 and Safari 15.4 on.
 */
const CSS_TARGETS = {
	chrome: 111 << 16,
	edge: 111 << 16,
	firefox: 113 << 16,
	safari: 16 << 16
};
const EMPTY_THEME: ThemeVars = { color: [], font: [], text: [], radius: [] };

/** Thrown before any output is written when the config has something the build cannot run. */
export class ViteBuildRefused extends Error {
	readonly residual: ConfigResidual[];

	constructor(residual: ConfigResidual[]) {
		const list = residual.map((r) => `${r.file}:${r.line} ${r.what}`).join('; ');
		super(`vite build refused: ${list}`);
		this.name = 'ViteBuildRefused';
		this.residual = residual;
	}
}

/**
 * Runs `vite build` for a config that `readViteConfig` read, inside the injected bundler, Tailwind
 * and CSS transformer. Writes the built files and the manifest as tree entries; nothing is
 * written to the tree itself.
 */
export async function buildVite(options: BuildViteOptions): Promise<BuildViteResult> {
	const sink = createEventSink(options.onEvent);
	try {
		const result = await runBuild(options, sink);
		sink.flush();
		return result;
	} catch (error) {
		sink.emit({
			task: TASK,
			stage: error instanceof BuildsmithError && error.stage ? error.stage : 'transform',
			severity: 'error',
			message: error instanceof Error ? error.message : String(error)
		});
		throw error;
	}
}

async function runBuild(options: BuildViteOptions, sink: EventSink): Promise<BuildViteResult> {
	const { config, host, bundler } = options;
	const say = async (stage: Stage, message: string) => {
		sink.emit({ task: TASK, stage, severity: 'info', message });
		if (options.onEvent) await nextTurn();
	};
	const isolated = options.isolate
		? await runResidualPlugins({
				project: options.project,
				config,
				host,
				bundler,
				step: options.isolate,
				onEvent: options.onEvent,
				say
			})
		: { project: options.project, residual: config.residual };
	const project = isolated.project;
	const relaxed = skipUnrunBuildStart(isolated.residual);
	const refused = [...relaxed.residual.filter((r) => r.needed), ...unsupported(config)];
	if (refused.length > 0) throw new ViteBuildRefused(refused);
	for (const path of writtenPaths(config)) assertOutputPath(path);

	const dir = joinTree(project.dir, config.root);
	const warnings: string[] = [];
	for (const skip of relaxed.skipped) {
		const message = `${skip.name} is not run (${skip.reason}); any file it writes has to be in the tree already`;
		warnings.push(message);
		sink.emit({ task: TASK, stage: 'transform', severity: 'warn', message });
	}
	const plugins = new Set(config.plugins.map((p) => p.name));
	const outDir = joinTree(dir, config.outDir);
	const assetsDir = config.assetsDir || 'assets';
	const laravel = config.plugins.find((p) => p.name === 'laravel');
	const themeJsonPlugin = config.plugins.find((p) => p.name === 'wordpress-theme-json');
	const outputs = new Map<string, Uint8Array>();
	const manifest: Record<string, Json> = {};
	const toRoot = (path: string) => path.slice(dir === '' ? 0 : dir.length + 1);
	const entryKey = (chunk: RolldownChunk) => toRoot((chunk.facadeModuleId ?? '').slice(1));
	const fileKeys = new Map<string, string>();

	if (laravel && laravel.name === 'laravel' && config.outDir !== laravelOutDir(laravel)) {
		warnings.push(
			`build.outDir ${config.outDir} overrides laravel's ${laravelOutDir(laravel)}`
		);
	}

	for (const skip of config.skipped) {
		await say(
			'transform',
			`- ${skip.name} is not run; using committed ${skip.files.join(', ')}`
		);
	}

	let themeVars: ThemeVars | null = null;
	const cssInputs = config.input.filter((input) => input.endsWith('.css'));
	const jsInputs = config.input.filter((input) => !input.endsWith('.css'));

	for (const input of cssInputs) {
		const path = joinTree(dir, input);
		await say('transform', `- Building ${input}`);
		const source = await readText(project, path);
		if (source === null) throw new Error(`${input} is not a readable stylesheet`);
		let css: string;
		if (TAILWIND_HINT.test(source)) {
			if (!options.tailwind)
				throw new Error(`${input} uses Tailwind and no compiler was passed`);
			const compiled = await compileTailwind({
				project,
				compiler: options.tailwind,
				file: path,
				css: source,
				outDir
			});
			css = compiled.css;
			themeVars ??= compiled.theme;
		} else {
			css = await inlineImports(project, path, source);
		}
		if (!options.css) throw new Error('no CSS transformer was passed');
		const minified = options.css.transform({
			filename: path,
			code: new TextEncoder().encode(css),
			minify: config.minify,
			targets: cssTargets(config.target)
		});
		let text = new TextDecoder().decode(minified.code);
		for (const ref of urlRefs(project, path, text)) {
			const bytes = (await project.read(ref.path)) as Uint8Array;
			const ext = extOf(ref.path);
			const fileName = `${assetsDir}/${hashedName(baseOf(ref.path, ext), bytes, ext)}`;
			outputs.set(joinTree(outDir, fileName), bytes);
			text = text.split(ref.text).join(`url("${config.base}${fileName}")`);
		}
		const bytes = new TextEncoder().encode(text);
		const name = baseOf(path, '.css');
		const fileName = `${assetsDir}/${name}-${shortHash(bytes)}.css`;
		outputs.set(joinTree(outDir, fileName), bytes);
		const key = toRoot(path);
		manifest[key] = { file: fileName, name, names: [baseOf(path)], src: key, isEntry: true };
	}

	if (jsInputs.length > 0) {
		const entries: Record<string, string> = {};
		for (const input of jsInputs) {
			if (!JS_INPUT.test(input)) throw new Error(`${input} is not a script or stylesheet`);
			const path = joinTree(dir, input);
			const name = baseOf(path, extOf(path));
			if (name in entries) throw new Error(`two entries are named ${name}`);
			entries[name] = `/${path}`;
		}

		await say(
			'transform',
			`- Bundling ${jsInputs.length} script entries: ${jsInputs.join(', ')}`
		);
		const transform: Json = {};
		if (Object.keys(config.define).length > 0) transform.define = config.define;
		if (config.target !== undefined) transform.target = config.target;
		const bundle = await bundler.rolldown({
			input: entries,
			platform: 'browser',
			plugins: [treePlugin(project, dir, config, plugins.has('wordpress'))],
			...(Object.keys(transform).length > 0 ? { transform } : {})
		});
		try {
			const result = await bundle.generate({
				format: 'es',
				entryFileNames: `${assetsDir}/[name]-[hash].js`,
				chunkFileNames: `${assetsDir}/[name]-[hash].js`,
				assetFileNames: `${assetsDir}/[name]-[hash][extname]`,
				minify: config.minify
			});
			const chunks: RolldownChunk[] = [];
			for (const item of result.output as (RolldownChunk | RolldownAsset)[]) {
				if (item.type === 'asset') {
					outputs.set(joinTree(outDir, item.fileName), toBytes(item.source));
					warnings.push(`asset ${item.fileName} is not in the manifest`);
				} else {
					chunks.push(item);
					outputs.set(joinTree(outDir, item.fileName), toBytes(item.code));
				}
			}
			for (const chunk of chunks) {
				if (chunk.isEntry) fileKeys.set(chunk.fileName, entryKey(chunk));
			}
			for (const chunk of chunks) {
				if (!chunk.isEntry) {
					warnings.push(`shared chunk ${chunk.fileName} is not in the manifest`);
					continue;
				}
				const key = entryKey(chunk);
				const imports = chunk.imports
					.map((f) => fileKeys.get(f))
					.filter((k): k is string => Boolean(k));
				manifest[key] = {
					file: chunk.fileName,
					name: chunk.name,
					src: key,
					isEntry: true,
					...(imports.length > 0 ? { imports } : {})
				};
			}
		} finally {
			await bundle.close();
		}
	}

	if (plugins.has('wordpress')) {
		for (const input of jsInputs) {
			const path = joinTree(dir, input);
			const source = (await readText(project, path)) ?? '';
			const handles = wordpressImports(source)
				.map(wordpressHandle)
				.filter((h): h is string => h !== null);
			if (handles.length === 0) continue;
			const name = baseOf(path, extOf(path));
			const content = JSON.stringify(handles, null, 2);
			const fileName = `${assetsDir}/${name}.deps-${shortHash(content)}.json`;
			outputs.set(joinTree(outDir, fileName), new TextEncoder().encode(content));
			manifest[`${name}.deps.json`] = { file: fileName, src: `${name}.deps.json` };
		}
	}

	if (laravel && laravel.name === 'laravel') {
		const assetFiles = laravelAssetFiles(project, dir, laravel.assets);
		if (assetFiles.length > 0)
			await say('transform', `- Copying ${assetFiles.length} laravel assets`);
		for (const path of assetFiles) {
			const bytes = (await project.read(path)) as Uint8Array;
			const ext = extOf(path);
			const fileName = `${assetsDir}/${hashedName(baseOf(path, ext), bytes, ext)}`;
			outputs.set(joinTree(outDir, fileName), bytes);
			const key = toRoot(path);
			manifest[key] = { file: fileName, src: key };
		}
	}

	if (themeJsonPlugin) {
		await say('transform', '- Writing theme.json');
		const text = await readText(project, joinTree(dir, 'theme.json'));
		if (text === null) warnings.push('no theme.json in the Vite root; theme.json has no base');
		if (themeVars === null)
			warnings.push('no Tailwind theme; theme.json has no palette or fonts');
		const base = text === null ? {} : (JSON.parse(text) as Json);
		const json = themeJson(base, themeVars ?? EMPTY_THEME, themeJsonPlugin.options);
		outputs.set(
			joinTree(outDir, assetsDir, 'theme.json'),
			new TextEncoder().encode(JSON.stringify(json, null, 2))
		);
	}

	let written: Json | null = null;
	if (config.manifest !== false) {
		await say('layout', `- Writing ${config.manifest}`);
		const sorted: Record<string, Json> = {};
		for (const key of Object.keys(manifest).sort()) sorted[key] = manifest[key] as Json;
		written = sorted;
		outputs.set(
			joinTree(outDir, config.manifest),
			new TextEncoder().encode(JSON.stringify(sorted, null, 2))
		);
	}

	if (config.publicDir !== false) {
		const publicRoot = joinTree(dir, config.publicDir);
		for (const entry of project.entries) {
			if (!entry.path.startsWith(`${publicRoot}/`)) continue;
			const target = joinTree(outDir, entry.path.slice(publicRoot.length + 1));
			if (outputs.has(target)) continue;
			outputs.set(target, (await project.read(entry.path)) as Uint8Array);
		}
	}

	const files: TreeEntry[] = [];
	const paths = [...outputs.keys()].sort();
	await say('layout', `- Writing ${paths.length} files`);
	for (const [index, path] of paths.entries()) {
		assertOutputPath(path);
		sink.emit({
			task: TASK,
			stage: 'layout',
			severity: 'debug',
			message: `${index} of ${paths.length} files written`,
			sub: {
				key: 'outputs',
				label: 'Writing outputs',
				done: index,
				total: paths.length,
				unit: 'files'
			}
		});
		const bytes = outputs.get(path) as Uint8Array;
		files.push({
			path,
			mode: '100644',
			size: bytes.byteLength,
			digest: await store(host.blobs, bytes)
		});
	}
	return { files, manifest: written, warnings };
}

interface RolldownChunk {
	type: 'chunk';
	code: string;
	name: string;
	fileName: string;
	isEntry: boolean;
	facadeModuleId: string | null;
	imports: string[];
}

interface RolldownAsset {
	type: 'asset';
	fileName: string;
	source: string | Uint8Array;
}

/**
 * Lightning CSS targets from the browser entries of `build.target`, the lowest version of each
 * browser. Without one, the default targets.
 */
function cssTargets(target: string | string[] | undefined): Record<string, number> {
	if (target === undefined) return CSS_TARGETS;
	const found: Record<string, number> = {};
	for (const entry of [target].flat()) {
		const match = /^(chrome|edge|firefox|safari)(\d+)(?:\.(\d+))?$/.exec(entry);
		if (!match) continue;
		const name = match[1] as string;
		const version = (Number(match[2]) << 16) | (Number(match[3] ?? 0) << 8);
		const prior = found[name];
		found[name] = prior === undefined ? version : Math.min(prior, version);
	}
	return Object.keys(found).length > 0 ? found : CSS_TARGETS;
}

function toBytes(source: string | Uint8Array): Uint8Array {
	return typeof source === 'string' ? new TextEncoder().encode(source) : source;
}

/** assertSafePath, and no `.git` segment in any case, so a build never writes repository metadata. */
function assertOutputPath(path: string): void {
	assertSafePath(path);
	if (path.split('/').some((segment) => segment.toLowerCase() === '.git')) {
		throw new BuildsmithError('PolicyDenied', `unsafe path ${JSON.stringify(path)}`, {
			remedy: 'write outside .git'
		});
	}
}

/** Config paths the build writes under or reads the tree from. Each one must stay inside the tree. */
function writtenPaths(config: BuildConfig): string[] {
	const laravel = config.plugins.find((p) => p.name === 'laravel');
	const laravelPaths =
		laravel?.name === 'laravel' ? [laravel.publicDirectory, laravel.buildDirectory] : [];
	const paths = [
		config.outDir,
		config.assetsDir,
		config.manifest,
		config.publicDir,
		...laravelPaths
	];
	return [...(config.root === '' ? [] : [config.root]), ...paths].filter(
		(p): p is string => typeof p === 'string'
	);
}

/** Features of the config the build does not run, as residuals the caller can read. */
function unsupported(config: BuildConfig): ConfigResidual[] {
	const out: ConfigResidual[] = [];
	for (const plugin of config.plugins) {
		if (KNOWN_PLUGIN_NAMES.has(plugin.name)) continue;
		out.push({
			kind: 'plugin',
			what: `plugin ${plugin.name} is not built yet`,
			file: config.file ?? '',
			line: 0,
			needed: true
		});
	}
	return out;
}

async function store(
	blobs: Pick<BlobStore, 'putVerified' | 'putSync'>,
	bytes: Uint8Array
): Promise<Digest> {
	if (blobs.putSync) return blobs.putSync(bytes);
	return blobs.putVerified(
		undefined,
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			}
		})
	);
}

/**
 * Resolves and loads modules from the tree for the bundler. Imports that name a `@wordpress/*`
 * package read the global `wp` object instead of bundling the package.
 */
function treePlugin(project: ViteProject, dir: string, config: BuildConfig, wordpress: boolean) {
	return {
		name: 'buildsmith:tree',
		async resolveId(source: string, importer?: string) {
			if (source.startsWith('\0')) return null;
			const from = importer ? importer.slice(1) : joinTree(dir, '_');
			let spec = source;
			for (const alias of config.alias) {
				if (spec === alias.find || spec.startsWith(`${alias.find}/`)) {
					spec = alias.replacement + spec.slice(alias.find.length);
					break;
				}
			}
			if (wordpress && /^@wordpress\/[a-z0-9-]+$/.test(spec)) {
				return { id: `\0wp:${spec}\0${from}` };
			}
			let path: string | null;
			if (spec.startsWith('/')) {
				path = resolveFile(project, importer ? joinTree(dir, spec) : joinTree(spec));
			} else {
				path = await resolveSpecifier(project, spec, from, CONDITIONS);
			}
			if (path === null)
				throw new Error(`cannot resolve ${source} from ${importer ?? 'entry'}`);
			return { id: `/${path}` };
		},
		async load(id: string) {
			if (id.startsWith('\0wp:')) {
				const [, spec = '', importer = ''] = id.split('\0');
				const text = (await readText(project, importer)) ?? '';
				return { code: wordpressModule(spec.slice(3), text) };
			}
			if (!id.startsWith('/')) return null;
			const path = id.slice(1);
			if (path.endsWith('.css')) {
				throw new Error(`${path} is imported from script; CSS imports are not built yet`);
			}
			const text = await readText(project, path);
			if (text === null) throw new Error(`${path} is not a text module`);
			return { code: text };
		}
	};
}
