import { Interp } from './config-eval';
import { normalizePosix } from './config-natives';
import { readAssetNames, readPluginEntry, type PluginReading } from './config-plugins';
import {
	Closure,
	lineStartsOf,
	Obj,
	TREE_ROOT,
	Unknown,
	type Mod,
	type Node,
	type Site,
	type Value
} from './config-value';
import { laravelBase, laravelOutDir } from './plugins/laravel';
import type {
	AssetNames,
	BuildConfig,
	ConfigResidual,
	KnownPlugin,
	ReadViteConfigOptions,
	ViteProject
} from './types';

/** Vite's own search order for the config file. */
const CONFIG_NAMES = [
	'vite.config.js',
	'vite.config.mjs',
	'vite.config.ts',
	'vite.config.cts',
	'vite.config.mts'
];

/** Top-level keys the reader models. Everything else that is set becomes a residual. */
const MODELED = new Set(['base', 'root', 'publicDir', 'build', 'resolve', 'define', 'plugins']);

/** Top-level keys that only change the dev server or logging; `vite build` does not read them. */
const DEV_ONLY = new Set([
	'mode',
	'command',
	'server',
	'preview',
	'optimizeDeps',
	'dev',
	'devtools',
	'clearScreen',
	'logLevel',
	'customLogger',
	'cacheDir',
	'test'
]);

/** `build` keys that change nothing in the output. */
const BUILD_IGNORED = new Set([
	'emptyOutDir',
	'write',
	'reportCompressedSize',
	'chunkSizeWarningLimit'
]);

/** Vite writes its manifest to `.vite/manifest.json` when `build.manifest` is true (Vite 5 and later). */
const MANIFEST_TRUE = '.vite/manifest.json';
/** The manifest laravel-vite-plugin writes, inside its output directory. */
const LARAVEL_MANIFEST = 'manifest.json';

/**
 * Reads the Vite config of the project without running it, and returns what `vite build` needs.
 *
 * The reader evaluates the config's ESTree. Anything it cannot know (a value from code it does not
 * run, a function it does not recognize, a plugin it does not know) becomes a residual with the file
 * and line. `needed` residuals are the ones the build depends on; the caller refuses the build when
 * one is present. Where the config leaves base, outDir or manifest out, the reader applies the defaults
 * laravel-vite-plugin's config hook would set, with ASSET_URL from `options.env`.
 */
export async function readViteConfig(options: ReadViteConfigOptions): Promise<BuildConfig> {
	const { project } = options;
	const dir = project.dir;
	const at = (rel: string) => (dir ? `${dir}/${rel}` : rel);
	const treePaths = project.entries.map((entry) => entry.path);
	const tree = new Set(treePaths);
	const residual: ConfigResidual[] = [];
	const name = options.file ?? CONFIG_NAMES.find((candidate) => tree.has(at(candidate)));
	const plugins: PluginReading = { plugins: [], skipped: [], residual: [] };

	const config = defaults();
	config.file = name ?? null;
	if (!name) {
		return finish(config, tree, residual, plugins, at);
	}

	const treePath = at(name);
	const bytes = await project.read(treePath);
	if (!bytes) {
		residual.push({
			kind: 'expression',
			what: 'config file is listed but not readable',
			file: name,
			line: 1,
			needed: true
		});
		return finish(config, tree, residual, plugins, at);
	}
	const text = new TextDecoder().decode(bytes);
	const mod: Mod = {
		file: name,
		abs: `${TREE_ROOT}/${treePath}`,
		text,
		lineStarts: lineStartsOf(text)
	};
	const program = options.parse(text, /\.[cm]?ts$/.test(name) ? 'ts' : 'js') as Node;

	const interp = new Interp(options.env ?? {}, options.mode ?? 'production', treePaths);
	await loadImports(project, tree, options.parse, mod, program, interp);

	const dirAbs = normalizePosix(`${mod.abs}/..`);
	const scope = interp.runModule(mod, program, { __dirname: dirAbs, __filename: mod.abs });
	let exported: Value = scope.vars.get('default')?.value;
	if (!scope.vars.has('default')) {
		residual.push({
			kind: 'expression',
			what: 'config has no default export',
			file: name,
			line: 1,
			needed: true
		});
	}
	if (exported instanceof Closure) {
		exported = interp.callClosure(exported, [buildContext(options.mode ?? 'production')]);
	}
	for (const effect of interp.effects) {
		residual.push({
			kind: 'function',
			what: 'config-time file write (not run)',
			file: effect.file,
			line: effect.line,
			needed: true
		});
	}

	if (exported instanceof Unknown) {
		residual.push(fromUnknown(exported));
		return finish(config, tree, residual, plugins, at);
	}
	if (!(exported instanceof Obj)) {
		if (exported !== undefined) {
			residual.push({
				kind: 'expression',
				what: 'config is not an object',
				file: name,
				line: 1,
				needed: true
			});
		}
		return finish(config, tree, residual, plugins, at);
	}

	interp.cur = mod;
	readTop(exported, config, residual, interp, tree, plugins, at);
	applyLaravelDefaults(exported, config, plugins, options.env ?? {});
	return finish(config, tree, residual, plugins, at);
}

/**
 * Reads the JSON and project modules the config imports, and the ones they import, so the reader can
 * run them. A module that is not in the tree stays a package reference.
 */
async function loadImports(
	project: ViteProject,
	tree: ReadonlySet<string>,
	parse: ReadViteConfigOptions['parse'],
	entry: Mod,
	entryProgram: Node,
	interp: Interp
): Promise<void> {
	const queue: { mod: Mod; program: Node }[] = [{ mod: entry, program: entryProgram }];
	const seen = new Set<string>([entry.abs]);
	for (let next = queue.shift(); next; next = queue.shift()) {
		for (const stmt of next.program.body as Node[]) {
			if (stmt.type !== 'ImportDeclaration') continue;
			const source = stmt.source.value as string;
			if (!source.startsWith('.')) continue;
			const abs = normalizePosix(`${next.mod.abs}/../${source}`);
			if (seen.has(abs)) continue;
			seen.add(abs);
			if (!abs.startsWith(`${TREE_ROOT}/`)) continue;
			const treePath = abs.slice(TREE_ROOT.length + 1);
			if (source.endsWith('.json')) {
				const jsonBytes = tree.has(treePath) ? await project.read(treePath) : null;
				if (jsonBytes)
					interp.json.set(abs, fromJson(JSON.parse(new TextDecoder().decode(jsonBytes))));
				continue;
			}
			const found = [treePath, `${treePath}.js`, `${treePath}.mjs`, `${treePath}.ts`].find(
				(path) => tree.has(path)
			);
			const bytes = found === undefined ? null : await project.read(found);
			if (found === undefined || !bytes) continue;
			const text = new TextDecoder().decode(bytes);
			let program: Node;
			try {
				program = parse(text, /\.[cm]?ts$/.test(found) ? 'ts' : 'js') as Node;
			} catch {
				continue;
			}
			const file =
				project.dir && found.startsWith(`${project.dir}/`)
					? found.slice(project.dir.length + 1)
					: found;
			const mod: Mod = {
				file,
				abs: `${TREE_ROOT}/${found}`,
				text,
				lineStarts: lineStartsOf(text)
			};
			interp.modules.set(abs, { mod, program });
			queue.push({ mod, program });
		}
	}
}

function defaults(): BuildConfig {
	return {
		file: null,
		base: '/',
		outDir: 'dist',
		assetsDir: 'assets',
		manifest: false,
		input: [],
		root: '',
		publicDir: 'public',
		alias: [],
		define: {},
		sourcemap: false,
		minify: true,
		plugins: [],
		skipped: [],
		residual: []
	};
}

function buildContext(mode: string): Obj {
	const ctx = new Obj();
	ctx.props.set('mode', mode);
	ctx.props.set('command', 'build');
	ctx.props.set('isSsrBuild', false);
	ctx.props.set('isPreview', false);
	return ctx;
}

/**
 * The keys laravel-vite-plugin's config hook sets when the config leaves them out: the base, the input,
 * the output directory and the manifest. A key the config sets wins, as it does in the hook.
 */
function applyLaravelDefaults(
	cfg: Obj,
	config: BuildConfig,
	plugins: PluginReading,
	env: Record<string, string>
): void {
	const laravel = plugins.plugins.find(
		(p): p is Extract<KnownPlugin, { name: 'laravel' }> => p.name === 'laravel'
	);
	if (!laravel) return;
	const build = cfg.props.get('build');
	const buildKeys = build instanceof Obj ? build.props : new Map<string, Value>();
	if (cfg.props.get('base') === undefined)
		config.base = laravelBase(laravel, env.ASSET_URL ?? '');
	if (config.input.length === 0) config.input = [...laravel.input];
	if (!buildKeys.has('outDir')) config.outDir = laravelOutDir(laravel);
	if (!buildKeys.has('manifest')) config.manifest = LARAVEL_MANIFEST;
}

/** Adds the plugin list, the default input and the public-dir copy, then the residuals and reading state. */
function finish(
	config: BuildConfig,
	tree: ReadonlySet<string>,
	residual: ConfigResidual[],
	plugins: PluginReading,
	at: (rel: string) => string
): BuildConfig {
	config.plugins = plugins.plugins;
	config.skipped = plugins.skipped;
	const laravel = plugins.plugins.some((p) => p.name === 'laravel');
	const index = [config.root, 'index.html'].filter(Boolean).join('/');
	if (config.input.length === 0 && !laravel && tree.has(at(index))) {
		config.input = ['index.html'];
	}
	config.residual = [...residual, ...plugins.residual];
	return config;
}

/** Reads the top-level object into `config`, recording a residual for each thing it cannot model. */
function readTop(
	cfg: Obj,
	config: BuildConfig,
	residual: ConfigResidual[],
	interp: Interp,
	tree: ReadonlySet<string>,
	plugins: PluginReading,
	at: (rel: string) => string
): void {
	const site = (key: string): Site => cfg.sites.get(key) ?? { file: interp.cur.file, line: 1 };
	const flag = (key: string, what: string) =>
		residual.push({ kind: 'expression', what, ...site(key), needed: true });

	if (cfg.opaque) flag('', 'config object has spreads');
	for (const [key, value] of cfg.props) {
		if (DEV_ONLY.has(key) || value === undefined) continue;
		if (!MODELED.has(key)) {
			flag(key, `${key} is not modeled`);
		}
	}

	const base = cfg.props.get('base');
	if (base !== undefined) {
		if (typeof base === 'string') config.base = base;
		else if (base instanceof Unknown) residual.push(fromUnknown(base));
		else flag('base', 'base is not a string');
	}

	const define = cfg.props.get('define');
	if (define !== undefined) {
		if (define instanceof Obj && !define.opaque) readDefine(define, config, residual, interp);
		else flag('define', 'define is not a literal object');
	}

	const resolve = cfg.props.get('resolve');
	if (resolve !== undefined) readResolve(resolve, cfg, config, residual, interp, at);

	const build = cfg.props.get('build');
	if (build !== undefined) {
		if (build instanceof Obj && !build.opaque) readBuild(build, config, residual, interp, at);
		else flag('build', 'build is not a literal object');
	}

	const pluginValue = cfg.props.get('plugins');
	readPluginEntry(pluginValue, interp, tree, plugins);

	const root = cfg.props.get('root');
	if (root !== undefined) {
		const rel = typeof root === 'string' ? viteRelative(root, at) : undefined;
		if (rel === undefined) flag('root', 'root is not a literal path inside the project');
		else config.root = rel === '.' ? '' : rel;
	}

	const publicDir = cfg.props.get('publicDir');
	if (publicDir === undefined) {
		// laravel-vite-plugin 3.2.1 sets publicDir to false when the config leaves it unset.
		const laravel = plugins.plugins.some((p) => p.name === 'laravel');
		config.publicDir = laravel ? false : 'public';
	} else if (publicDir === false) {
		config.publicDir = false;
	} else {
		const rel =
			typeof publicDir === 'string' && publicDir !== ''
				? viteRelative(publicDir, at)
				: undefined;
		if (rel === undefined)
			flag('publicDir', 'publicDir is not a literal path inside the Vite root');
		else config.publicDir = rel === '.' ? '' : rel;
	}
}

function readDefine(
	define: Obj,
	config: BuildConfig,
	residual: ConfigResidual[],
	interp: Interp
): void {
	for (const [key, value] of define.props) {
		const code = defineCode(value);
		if (code === undefined) {
			residual.push({
				kind: 'expression',
				what: `define.${key}`,
				file: define.sites.get(key)?.file ?? interp.cur.file,
				line: define.sites.get(key)?.line ?? 1,
				needed: true
			});
		} else {
			config.define[key] = code;
		}
	}
}

/** Vite inserts a string define as code and JSON-encodes any other plain value. */
function defineCode(value: Value): string | undefined {
	if (typeof value === 'string') return value;
	if (value === null || typeof value === 'number' || typeof value === 'boolean')
		return String(value);
	if (value === undefined) return 'undefined';
	return undefined;
}

function readResolve(
	resolve: Value,
	cfg: Obj,
	config: BuildConfig,
	residual: ConfigResidual[],
	interp: Interp,
	at: (rel: string) => string
): void {
	const replacementOf = (value: string): string => {
		if (!value.startsWith(TREE_ROOT)) return value;
		const rel = viteRelative(value, at);
		return rel === undefined ? value : `/${rel}`;
	};
	if (!(resolve instanceof Obj) || resolve.opaque) {
		residual.push(siteResidual(cfg, 'resolve', 'resolve is not a literal object', interp));
		return;
	}
	for (const key of resolve.props.keys()) {
		if (key !== 'alias')
			residual.push(siteResidual(resolve, key, `resolve.${key} is not modeled`, interp));
	}
	const alias = resolve.props.get('alias');
	if (alias === undefined) return;
	if (alias instanceof Obj && !alias.opaque) {
		for (const [find, replacement] of alias.props) {
			if (typeof replacement !== 'string') {
				residual.push(
					siteResidual(alias, find, `resolve.alias.${find} is not a string`, interp)
				);
				continue;
			}
			config.alias.push({ find, replacement: replacementOf(replacement) });
		}
		return;
	}
	if (Array.isArray(alias)) {
		for (const entry of alias) {
			if (!(entry instanceof Obj) || entry.opaque) {
				residual.push(
					siteResidual(resolve, 'alias', 'resolve.alias entry is not a literal', interp)
				);
				continue;
			}
			const find = entry.props.get('find');
			const replacement = entry.props.get('replacement');
			if (typeof find !== 'string' || typeof replacement !== 'string') {
				residual.push(
					siteResidual(
						entry,
						'find',
						'resolve.alias find is not a string (a RegExp is not modeled)',
						interp
					)
				);
				continue;
			}
			config.alias.push({ find, replacement: replacementOf(replacement) });
		}
		return;
	}
	residual.push(siteResidual(resolve, 'alias', 'resolve.alias is not a literal', interp));
}

function readBuild(
	build: Obj,
	config: BuildConfig,
	residual: ConfigResidual[],
	interp: Interp,
	at: (rel: string) => string
): void {
	const bad = (key: string, what: string) =>
		residual.push(siteResidual(build, key, what, interp));
	for (const [key, value] of build.props) {
		if (value === undefined || BUILD_IGNORED.has(key)) continue;
		if (value instanceof Unknown) {
			residual.push(fromUnknown(value));
			continue;
		}
		switch (key) {
			case 'outDir': {
				const rel = typeof value === 'string' ? viteRelative(value, at) : undefined;
				if (rel === undefined) bad(key, 'build.outDir is not a path inside the Vite root');
				else config.outDir = rel;
				break;
			}
			case 'assetsDir':
				if (typeof value === 'string' && outputPath(value)) config.assetsDir = value;
				else bad(key, 'build.assetsDir is not a path inside the output directory');
				break;
			case 'sourcemap':
				if (typeof value === 'boolean') config.sourcemap = value;
				else bad(key, 'build.sourcemap is not a boolean');
				break;
			case 'target':
				if (typeof value === 'string') config.target = value;
				else if (Array.isArray(value) && value.every((v) => typeof v === 'string'))
					config.target = value as string[];
				else bad(key, 'build.target is not a string or a list of strings');
				break;
			case 'minify':
				if (typeof value === 'boolean') config.minify = value;
				else bad(key, 'build.minify is not a boolean');
				break;
			case 'manifest':
				if (value === true) config.manifest = MANIFEST_TRUE;
				else if (value === false) config.manifest = false;
				else if (typeof value === 'string' && outputPath(value)) config.manifest = value;
				else bad(key, 'build.manifest is not a literal path inside the output directory');
				break;
			case 'rollupOptions':
			case 'rolldownOptions':
				if (value instanceof Obj && !value.opaque)
					readRollup(value, config, residual, interp, key);
				else bad(key, `build.${key} is not a literal object`);
				break;
			default:
				bad(key, `build.${key} is not modeled`);
		}
	}
}

function readRollup(
	rollup: Obj,
	config: BuildConfig,
	residual: ConfigResidual[],
	interp: Interp,
	parent: string
): void {
	const bad = (key: string, what: string) =>
		residual.push(siteResidual(rollup, key, `${parent}.${what}`, interp));
	for (const [key, value] of rollup.props) {
		if (value === undefined) continue;
		if (key === 'input') {
			if (typeof value === 'string') config.input = [value];
			else if (Array.isArray(value) && value.every((v) => typeof v === 'string'))
				config.input = value as string[];
			else bad(key, 'input is not a list of paths');
		} else if (key === 'output') {
			if (value instanceof Obj && !value.opaque)
				readOutput(value, config, residual, interp, parent);
			else bad(key, 'output is not a literal object');
		} else {
			bad(key, `${key} is not modeled`);
		}
	}
}

function readOutput(
	output: Obj,
	config: BuildConfig,
	residual: ConfigResidual[],
	interp: Interp,
	parent: string
): void {
	const bad = (key: string, what: string) =>
		residual.push(siteResidual(output, key, `${parent}.output.${what}`, interp));
	for (const [key, value] of output.props) {
		if (value === undefined) continue;
		if (key === 'assetFileNames') {
			const names =
				typeof value === 'string'
					? ({ default: value, byExtension: {} } satisfies AssetNames)
					: value instanceof Closure
						? readAssetNames(value)
						: undefined;
			if (names && assetNamesInOutput(names)) config.assetFileNames = names;
			else if (names) bad(key, 'assetFileNames is not a path inside the output directory');
			else bad(key, 'assetFileNames is a function this reader does not recognize');
		} else if (key === 'entryFileNames' || key === 'chunkFileNames') {
			if (typeof value === 'string' && outputPath(value)) config[key] = value;
			else bad(key, `${key} is not a path inside the output directory`);
		} else {
			bad(key, `${key} is not modeled`);
		}
	}
}

/** A relative path the build writes under its output directory and that does not leave it. */
function outputPath(value: string): boolean {
	if (value.startsWith('/')) return false;
	const rel = normalizePosix(value);
	return rel !== '..' && !rel.startsWith('../');
}

function assetNamesInOutput(names: AssetNames): boolean {
	return [names.default, ...Object.values(names.byExtension)].every(outputPath);
}

/** A Vite-root-relative path for an absolute path under the Vite root, or for a relative one that stays inside it. */
function viteRelative(value: string, at: (rel: string) => string): string | undefined {
	const root = at('');
	const rootAbs = root ? `${TREE_ROOT}/${root.replace(/\/$/, '')}` : TREE_ROOT;
	if (value.startsWith('/')) {
		const abs = normalizePosix(value);
		if (abs === rootAbs) return '';
		return abs.startsWith(`${rootAbs}/`) ? abs.slice(rootAbs.length + 1) : undefined;
	}
	const rel = normalizePosix(value);
	return rel === '..' || rel.startsWith('../') || rel.startsWith('/') ? undefined : rel;
}

function siteResidual(obj: Obj, key: string, what: string, interp: Interp): ConfigResidual {
	const at = obj.sites.get(key) ?? { file: interp.cur.file, line: 1 };
	return { kind: 'expression', what, file: at.file, line: at.line, needed: true };
}

function fromUnknown(u: Unknown): ConfigResidual {
	return { kind: u.kind, what: u.what, file: u.site.file, line: u.site.line, needed: true };
}

/** A parsed JSON value as the evaluator reads it. */
function fromJson(json: unknown): Value {
	if (Array.isArray(json)) return json.map(fromJson);
	if (json && typeof json === 'object') {
		const obj = new Obj();
		for (const [key, value] of Object.entries(json)) obj.props.set(key, fromJson(value));
		return obj;
	}
	return json as Value;
}
