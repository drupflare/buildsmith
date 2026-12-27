import type { Stage } from '../core/errors';
import { digestOf } from '../core/hash';
import type { BuildEvent, Digest, ExecutionJob, Host, TreeEntry, TreeHandle } from '../core/types';
import { createIsolateRunner } from '../hosts/isolate/runner';
import { createMemoryHost } from '../hosts/memory';
import { putBytes, readBytes } from '../storage/cas';
import type { BuildConfig, Bundler, ConfigResidual, IsolateStep, ViteProject } from './types';

/** Packages whose plugins Buildsmith builds itself; the isolate reads the config with inert stand-ins. */
const STUBS: Record<string, string[]> = {
	vite: [
		'export function defineConfig(config) { return config; }',
		'export function loadEnv() { return {}; }',
		'export function normalizePath(path) { return path; }'
	],
	'laravel-vite-plugin': ['export default function laravel() { return { name: "laravel" }; }'],
	'@tailwindcss/vite': [
		'export default function tailwindcss() { return { name: "tailwindcss" }; }'
	],
	'@roots/vite-plugin': [
		'export function wordpressPlugin() { return { name: "wordpress" }; }',
		'export function wordpressThemeJson() { return { name: "wordpress-theme-json" }; }'
	],
	'@vitejs/plugin-vue': ['export default function vue() { return { name: "vue" }; }'],
	'@vitejs/plugin-react': ['export default function react() { return { name: "react" }; }']
};

const TARGET = { os: 'any', arch: 'any', runtime: { name: 'javascript', version: '*' } };
const LIMITS = { memoryBytes: 512 * 1024 * 1024, deadlineMs: 120_000 };

/** The entry module for one plugin: it reads the config, finds the plugin by name and runs its pre-bundle hooks. */
function entrySource(configPath: string, name: string): string {
	return [
		`import config from ${JSON.stringify('/' + configPath)};`,
		`const NAME = ${JSON.stringify(name)};`,
		'export default async function ({ env }) {',
		'\tObject.assign(process.env, env);',
		"\tconst resolved = typeof config === 'function'",
		"\t\t? await config({ mode: 'production', command: 'build', isSsrBuild: false, isPreview: false })",
		'\t\t: config;',
		'\tconst plugin = [resolved.plugins].flat(Infinity).find((p) => p && p.name === NAME);',
		"\tif (!plugin) throw new Error('no plugin named ' + NAME + ' in the config');",
		'\tconst ctx = { meta: {}, warn() {}, info() {}, debug() {}, error(e) { throw new Error(String(e && e.message ? e.message : e)); } };',
		"\tif (plugin.config) await plugin.config.call(ctx, resolved, { command: 'build', mode: 'production' });",
		'\tif (plugin.configResolved) await plugin.configResolved.call(ctx, resolved);',
		'\tif (plugin.buildStart) await plugin.buildStart.call(ctx, {});',
		'}'
	].join('\n');
}

/** The first lines of a failure, where the reason is; a bundler's first line names no cause. */
function firstLines(text: string): string {
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '')
		.slice(0, 3)
		.join(' ');
}

export interface IsolatePlugins {
	project: ViteProject;
	residual: ConfigResidual[];
}

/**
 * Takes the residuals of buildStart-only plugins out of the refusal list. Run after the isolate, so
 * what is left is a plugin the isolate failed on or was never given a loader for; its files are used
 * as committed. Any other residual stays as it was.
 */
export function skipUnrunBuildStart(residual: ConfigResidual[]): {
	residual: ConfigResidual[];
	skipped: { name: string; reason: string }[];
} {
	const skipped = new Map<string, string[]>();
	const kept = residual.filter((r) => {
		if (!r.needed || !r.buildStartOnly || r.plugin === undefined) return true;
		skipped.set(r.plugin, [...(skipped.get(r.plugin) ?? []), r.what]);
		return false;
	});
	return {
		residual: kept,
		skipped: [...skipped].map(([name, reasons]) => ({ name, reason: reasons.join('; ') }))
	};
}

/**
 * Runs each residual plugin that step 2 could not clear, in its own isolate, and lays the files its
 * pre-bundle hooks wrote over the project. A plugin whose run fails keeps its residual, with the
 * reason added. Plugins with a hook the isolate cannot call are not run.
 */
export async function runResidualPlugins(options: {
	project: ViteProject;
	config: BuildConfig;
	host: Pick<Host, 'blobs'>;
	bundler: Bundler;
	step: IsolateStep;
	onEvent?: (event: BuildEvent) => void;
	say: (stage: Stage, message: string) => Promise<void>;
}): Promise<IsolatePlugins> {
	const { project, config, host, bundler, step, onEvent, say } = options;
	const names = [
		...new Set(
			config.residual
				.filter((r) => r.needed && r.runnable && r.plugin !== undefined)
				.map((r) => r.plugin as string)
		)
	];
	if (names.length === 0 || config.file === null) {
		return { project, residual: config.residual };
	}

	const blobs = host.blobs;
	const stubPaths = new Set(Object.keys(STUBS).map((pkg) => `node_modules/${pkg}/index.js`));
	const entries: TreeEntry[] = [];
	for (const entry of project.entries) {
		if (stubPaths.has(entry.path)) continue;
		const bytes = await project.read(entry.path);
		if (bytes === null) continue;
		entries.push({
			path: entry.path,
			mode: '100644',
			size: bytes.byteLength,
			digest: await putBytes(blobs, bytes)
		});
	}
	const added = (path: string, text: string) => {
		const bytes = new TextEncoder().encode(text);
		return putBytes(blobs, bytes).then((digest): TreeEntry => ({
			path,
			mode: '100644',
			size: bytes.byteLength,
			digest
		}));
	};
	for (const [pkg, lines] of Object.entries(STUBS)) {
		entries.push(await added(`node_modules/${pkg}/index.js`, lines.join('\n') + '\n'));
	}
	const configPath = [project.dir, config.file].filter(Boolean).join('/');
	const entryPaths = names.map((name, index) => {
		const path = `buildsmith-plugin/${index}.js`;
		return { name, path, text: entrySource(configPath, name) };
	});
	for (const { path, text } of entryPaths) entries.push(await added(path, text));

	const trees = createMemoryHost().trees;
	const manifest = await trees.put(entries);
	const handle: TreeHandle = { digest: manifest.digest };
	const runner = createIsolateRunner({
		loader: step.loader,
		host: { blobs, trees },
		bundler,
		compatibilityDate: step.compatibilityDate,
		...(onEvent ? { onEvent } : {})
	});

	const overlay = new Map<string, Uint8Array | null>();
	const ran = new Set<string>();
	const failed = new Map<string, string>();
	for (const { name, path, text } of entryPaths) {
		await say('transform', `- Running ${name} in an isolate`);
		const job: ExecutionJob = {
			operation: 'run-module',
			language: 'javascript',
			target: TARGET,
			scriptDigest: digestOf('sha256', new TextEncoder().encode(text)) as Digest,
			input: { entry: path, env: step.env ?? {} },
			limits: LIMITS,
			outputs: [],
			keepWrites: true,
			mount: 'all'
		};
		try {
			const result = await runner.run(job, handle, new AbortController().signal);
			if (result.exitCode !== 0) {
				failed.set(name, firstLines(result.stderr || 'the isolate exited with an error'));
				continue;
			}
			for (const [file, digest] of Object.entries(result.writes ?? {})) {
				if (digest === null) {
					overlay.set(file, null);
					continue;
				}
				overlay.set(file, (await readBytes(blobs, digest)) as Uint8Array);
			}
			ran.add(name);
		} catch (error) {
			failed.set(name, firstLines(error instanceof Error ? error.message : String(error)));
		}
	}

	const read = async (path: string) =>
		overlay.has(path) ? (overlay.get(path) ?? null) : project.read(path);
	const merged = new Map(project.entries.map((entry) => [entry.path, entry]));
	for (const [path, bytes] of overlay) {
		if (bytes === null) {
			merged.delete(path);
			continue;
		}
		merged.set(path, { path, mode: '100644', size: bytes.byteLength });
	}
	const residual = config.residual.flatMap((r): ConfigResidual[] => {
		if (r.plugin === undefined || !ran.has(r.plugin)) {
			const reason = r.plugin === undefined ? undefined : failed.get(r.plugin);
			return [
				reason === undefined
					? r
					: { ...r, what: `${r.what}; the isolate could not run it: ${reason}` }
			];
		}
		return [];
	});
	return {
		project: { ...project, entries: [...merged.values()], read },
		residual
	};
}
