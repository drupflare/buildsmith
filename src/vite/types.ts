import type { BuildEvent, Host, TreeEntry } from '../core/types';

/** Reads one file of the project tree; null when the tree does not hold it. */
export type ReadFile = (path: string) => Promise<Uint8Array | null>;

/** A project tree as the reader and the build see it. `dir` is the Vite root inside it. */
export interface ViteProject {
	entries: readonly TreeEntry[];
	read: ReadFile;
	/** Tree directory of the Vite root, `''` for the tree root. */
	dir: string;
}

/** A plugin Buildsmith builds itself, with the options the config states. */
export type KnownPlugin =
	| {
			name: 'laravel';
			input: string[];
			/** Relative to the Vite root. Default `public`. */
			publicDirectory: string;
			/** Relative to `publicDirectory`. Default `build`. */
			buildDirectory: string;
			/** Globs of static files copied into the manifest. */
			assets: string[];
			/** Server-rendering entries; a client build does not use them. */
			ssr?: string[];
	  }
	| { name: 'tailwind'; options?: Record<string, unknown> }
	| { name: 'wordpress' }
	| { name: 'wordpress-theme-json'; options: Record<string, unknown> }
	| { name: 'vue'; options?: Record<string, unknown> }
	| { name: 'react'; options?: Record<string, unknown> };

/** `[name]`-style templates, chosen by extension for `assetFileNames`. */
export interface AssetNames {
	default: string;
	byExtension: Record<string, string>;
}

/** Something in the config that could not be read without running it. */
export interface ConfigResidual {
	kind: 'function' | 'plugin' | 'expression' | 'import';
	/** What it is, such as `build.rollupOptions.output.manualChunks` or a plugin's name. */
	what: string;
	/** Where it is, relative to the Vite root. */
	file: string;
	line: number;
	/** True when the build output depends on it; a dev server setting does not. */
	needed: boolean;
	/** The project plugin the residual is about, when one is. */
	plugin?: string;
	/** True when the plugin's hooks are all ones the isolate can call (buildStart, config, configResolved). */
	runnable?: boolean;
	/** True when buildStart is the plugin's only build hook; without a run it can be skipped, with its files as committed. */
	buildStartOnly?: boolean;
}

/** What `vite build` needs, read from the config without running it. */
export interface BuildConfig {
	/** The config file read, relative to the Vite root; null when the project has none. */
	file: string | null;
	base: string;
	/** Output directory relative to the Vite root. */
	outDir: string;
	assetsDir: string;
	/** Manifest path inside `outDir`; false writes none. */
	manifest: string | false;
	/** Entry files relative to the Vite root. */
	input: string[];
	/** The config's own `root`, relative to the project dir; `''` when it sets none. */
	root: string;
	/** Directory copied as it is, relative to the root; false copies none. */
	publicDir: string | false;
	/** `build.target`; absent means Vite's default. */
	target?: string | string[];
	/** `css.preprocessorOptions` and the rest of `css` that is plain data. */
	css?: Record<string, unknown>;
	/** JSX settings from `esbuild` or `oxc`. */
	jsx?: Record<string, unknown>;
	alias: { find: string; replacement: string }[];
	define: Record<string, string>;
	sourcemap: boolean;
	minify: boolean;
	assetFileNames?: AssetNames;
	entryFileNames?: string;
	chunkFileNames?: string;
	plugins: KnownPlugin[];
	/** Project plugins left out because what they generate is already committed in the tree. */
	skipped: { name: string; files: string[] }[];
	residual: ConfigResidual[];
}

export interface ReadViteConfigOptions {
	project: ViteProject;
	/** Config file relative to the project directory, as `vite build --config` names it. Default Vite's own search. */
	file?: string;
	/** Values `process.env` and `loadEnv` answer with. Nothing else of the environment is read. */
	env?: Record<string, string>;
	/** `production` unless said otherwise. */
	mode?: string;
	/** Parses one JavaScript or TypeScript source to an ESTree program; rolldown's `parseAst`. */
	parse(source: string, lang: 'js' | 'ts' | 'jsx' | 'tsx'): unknown;
}

/** The bundler, rolldown's own shape: `rolldown` on Node or Bun, `@rolldown/workerd` in a Worker. */
export interface Bundler {
	rolldown(options: Record<string, unknown>): Promise<{
		generate(output: Record<string, unknown>): Promise<{ output: unknown[] }>;
		close(): Promise<void>;
	}>;
}

/** Tailwind's JavaScript compiler; `tailwindcss` exports `compile`. */
export interface TailwindCompiler {
	compile(
		css: string,
		options: Record<string, unknown>
	): Promise<{ build(candidates: string[]): string }>;
}

/** Lightning CSS, native or wasm. */
export interface CssTransformer {
	transform(options: Record<string, unknown>): { code: Uint8Array };
}

export interface BuildViteOptions {
	project: ViteProject;
	config: BuildConfig;
	host: Pick<Host, 'blobs'>;
	bundler: Bundler;
	tailwind?: TailwindCompiler;
	css?: CssTransformer;
	/** Runs the project plugins the build cannot read in an isolate; without it those residuals stay needed. */
	isolate?: IsolateStep;
	onEvent?: (event: BuildEvent) => void;
	signal?: AbortSignal;
}

/** Files to lay over the tree, at paths relative to the tree root. */
export interface BuildViteResult {
	files: TreeEntry[];
	/** The manifest as written, or null when the config writes none. */
	manifest: Record<string, unknown> | null;
	warnings: string[];
}

/** An isolate loader and the settings a residual plugin runs under. */
export interface IsolateStep {
	loader: IsolateLoader;
	compatibilityDate: string;
	/** Values the config reads from `process.env`, the same ones `readViteConfig` was given. */
	env?: Record<string, string>;
}

/** The shape of the Worker Loader binding, which a caller passes in. */
export interface IsolateLoader {
	load(code: IsolateCode): {
		getEntrypoint(): { fetch(request: Request): Promise<Response> };
	};
}

export type IsolateModule =
	| string
	| { js: string }
	| { text: string }
	| { json: unknown }
	| { data: ArrayBuffer }
	| { wasm: ArrayBuffer };

export interface IsolateCode {
	compatibilityDate: string;
	compatibilityFlags?: string[];
	mainModule: string;
	/** Keys are paths; each reads back as a file under `/bundle`. */
	modules: Record<string, IsolateModule>;
	globalOutbound?: null;
	limits?: { cpuMs?: number };
}
