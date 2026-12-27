import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';
import type { BuildEvent, TreeEntry } from '../../src/core/types';
import { createMemoryHost } from '../../src/hosts/memory';
import { buildVite, ViteBuildRefused } from '../../src/vite/build';
import { skipUnrunBuildStart } from '../../src/vite/isolate';
import type { BuildConfig, ConfigResidual, IsolateLoader, ViteProject } from '../../src/vite/types';

const encoder = new TextEncoder();
const bundler = { rolldown: rolldown as never };
const css = { transform: () => ({ code: new Uint8Array() }) };

const CONFIG = `const manifest = () => ({ name: 'manifest', buildStart() {} });
export default { plugins: [manifest()] };
`;

function projectOf(files: Record<string, string>): ViteProject {
	const bytes = new Map(Object.entries(files).map(([p, t]) => [p, encoder.encode(t)]));
	const entries: TreeEntry[] = [...bytes].map(([path, b]) => ({
		path,
		mode: '100644',
		size: b.length
	}));
	return { entries, dir: '', read: async (path) => bytes.get(path) ?? null };
}

const PROJECT = projectOf({
	'vite.config.js': CONFIG,
	'resources/js/app.js': 'export {};',
	'resources/views/blocks.php': '<?php'
});

/** A config read from PROJECT, with the given residuals the reader would have left. */
function configOf(residual: ConfigResidual[]): BuildConfig {
	return {
		file: 'vite.config.js',
		base: '/',
		outDir: 'public/build',
		assetsDir: 'assets',
		manifest: false,
		input: ['resources/js/app.js'],
		root: '',
		publicDir: false,
		alias: [],
		define: {},
		sourcemap: false,
		minify: true,
		plugins: [],
		skipped: [],
		residual
	};
}

/** A buildStart-only plugin residual: its write is not in the tree. */
const BUILD_START: ConfigResidual = {
	kind: 'plugin',
	what: 'manifest writes missing.php, which is not in the tree',
	file: 'vite.config.js',
	line: 1,
	needed: true,
	plugin: 'manifest',
	runnable: true,
	buildStartOnly: true
};

/** A plugin with a config hook as well: the isolate runs it, but a failed run still refuses. */
const WITH_CONFIG: ConfigResidual = { ...BUILD_START, runnable: true, buildStartOnly: false };

/** Answers every isolate request with `exitCode`, `files` written into the copy, and an error text. */
function fakeLoader(
	exitCode: number,
	files: Record<string, string> = {},
	error: string | null = null
) {
	const requests: unknown[] = [];
	const loader: IsolateLoader = {
		load() {
			return {
				getEntrypoint: () => ({
					fetch: async (request: Request) => {
						requests.push(JSON.parse(await request.text()));
						return Response.json({
							exitCode,
							error,
							files: Object.fromEntries(
								Object.entries(files).map(([path, text]) => [path, btoa(text)])
							)
						});
					}
				})
			};
		}
	};
	return { loader, requests };
}

function run(
	config: BuildConfig,
	extra: {
		isolate?: { loader: IsolateLoader; compatibilityDate: string };
		events?: BuildEvent[];
	} = {}
) {
	return buildVite({
		project: PROJECT,
		config,
		host: createMemoryHost(),
		bundler,
		css,
		isolate: extra.isolate,
		onEvent: (event) => extra.events?.push(event)
	});
}

const DATE = '2026-08-01';

describe('buildVite with an isolate step', () => {
	it('runs a buildStart-only plugin in the isolate and does not refuse its residual', async () => {
		const { loader, requests } = fakeLoader(0, { 'resources/views/missing.php': '<?php' });
		const events: BuildEvent[] = [];
		const result = await run(
			configOf([
				{
					...BUILD_START,
					what: 'manifest writes resources/views/missing.php, which is not in the tree'
				}
			]),
			{
				isolate: { loader, compatibilityDate: DATE },
				events
			}
		);
		expect(requests).toHaveLength(1);
		expect(events.map((e) => e.message)).toContain('- Running manifest in an isolate');
		expect(events.some((e) => e.severity === 'warn')).toBe(false);
		expect(result.files.length).toBeGreaterThan(0);
	});

	it('skips a buildStart-only plugin the isolate fails on, with a warn line naming it and the reason', async () => {
		const { loader } = fakeLoader(1, {}, 'ReferenceError: fs is not defined');
		const events: BuildEvent[] = [];
		const result = await run(configOf([BUILD_START]), {
			isolate: { loader, compatibilityDate: DATE },
			events
		});
		const warn = events.find((e) => e.severity === 'warn');
		expect(warn?.message).toContain('manifest is not run');
		expect(warn?.message).toContain('the isolate could not run it');
		expect(warn?.message).toContain('has to be in the tree already');
		expect(result.warnings.some((w) => w.startsWith('manifest is not run'))).toBe(true);
	});

	it('still refuses a plugin with a config hook when the isolate fails on it', async () => {
		const { loader } = fakeLoader(1, {}, 'boom');
		const error = await run(configOf([WITH_CONFIG]), {
			isolate: { loader, compatibilityDate: DATE }
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ViteBuildRefused);
		expect((error as ViteBuildRefused).message).toContain('the isolate could not run it');
	});
});

describe('buildVite without an isolate step', () => {
	it('skips a buildStart-only plugin with no loader, and records it', async () => {
		const events: BuildEvent[] = [];
		const result = await run(configOf([BUILD_START]), { events });
		expect(events.find((e) => e.severity === 'warn')?.message).toContain('manifest is not run');
		expect(result.warnings).toEqual([
			expect.stringContaining('manifest writes missing.php, which is not in the tree')
		]);
	});

	it('refuses a config-hook plugin with no loader', async () => {
		await expect(run(configOf([WITH_CONFIG]))).rejects.toThrow(ViteBuildRefused);
	});

	it('still refuses any needed residual that is not a buildStart-only plugin', async () => {
		const other: ConfigResidual = {
			kind: 'expression',
			what: 'define.X',
			file: 'vite.config.js',
			line: 2,
			needed: true
		};
		await expect(run(configOf([BUILD_START, other]))).rejects.toThrow(/define\.X/);
	});
});

describe('skipUnrunBuildStart', () => {
	it('moves the needed buildStart-only residuals out, grouped by plugin, and keeps the rest', () => {
		const dev: ConfigResidual = {
			...BUILD_START,
			needed: false,
			what: 'manifest (dev server only)'
		};
		const second: ConfigResidual = {
			...BUILD_START,
			what: 'manifest calls helper, which the reader does not run'
		};
		const anon: ConfigResidual = {
			kind: 'expression',
			what: 'x',
			file: 'a.js',
			line: 1,
			needed: true,
			buildStartOnly: true
		};
		const out = skipUnrunBuildStart([BUILD_START, second, dev, WITH_CONFIG, anon]);
		expect(out.skipped).toEqual([
			{
				name: 'manifest',
				reason: 'manifest writes missing.php, which is not in the tree; manifest calls helper, which the reader does not run'
			}
		]);
		expect(out.residual).toEqual([dev, WITH_CONFIG, anon]);
	});
});
