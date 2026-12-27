import {
	ACTIVATE_OPERATION,
	INSTALL_OPERATION,
	installWordPress
} from '../../cms/wordpress/install';
import { layoutOf, STOCK_LAYOUT, type WordPressLayout } from '../../cms/wordpress/layout';
import {
	WORDPRESS_CORE,
	type WordPressCore,
	type WordPressSource
} from '../../cms/wordpress/packages';
import { prepareWordPress } from '../../cms/wordpress/prepare';
import { projectConfig, projectDriver, projectEnvironment } from '../../cms/wordpress/project';
import { readJsonLoose } from '../../composer/json';
import { phpOnlyTree } from '../../composer/platform-tree';
import { BudgetMeter } from '../../core/budget';
import { canonicalDigest } from '../../core/canonical';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type {
	Plan,
	Policy,
	ProvisionRequest,
	Target,
	Task,
	TreeEntry,
	TreeManifest
} from '../../core/types';
import { putBytes } from '../../storage/cas';
import { installComposer } from '../composer';
import {
	pinnedOutput,
	planSource,
	recordInstall,
	requireRunner,
	siteName,
	task,
	textOf,
	treeOf,
	type CmsProvision,
	type Ctx,
	type EngineHost,
	type PlanContext
} from '../context';
import { newAccumulator } from '../receipt';

/** Input of a WordPress `provision` request. Repositories go in `packages` as `git` sources. */
export interface WordPressInput {
	site: { name: string; origin: string; adminName?: string; adminMail?: string };
	/** Plugins and themes the site runs. Plugins are activated, dependencies first. */
	packages?: WordPressSource[];
	/** Sources for plugins named by `Requires Plugins` and not in `packages`, keyed by slug. */
	catalog?: Record<string, WordPressSource>;
	/** Slug of the theme to switch to. */
	theme?: string;
	/** A core release to use in place of the one `cms.version` names. */
	core?: WordPressCore;
}

export function wordpressInput(request: ProvisionRequest): WordPressInput {
	siteName(request);
	const input = request.input as unknown as WordPressInput;
	if (typeof input.site.origin !== 'string' || input.site.origin === '') {
		throw new BuildsmithError('Unsatisfiable', 'a WordPress request needs input.site.origin', {
			stage: 'plan',
			remedy: 'set site.origin to the address the site is served at'
		});
	}
	return input;
}

/** The pinned core for its version, and any other release from its tag, unpinned. */
function coreFor(version: string): WordPressCore {
	if (WORDPRESS_CORE.version === version || WORDPRESS_CORE.version.startsWith(`${version}.`)) {
		return WORDPRESS_CORE;
	}
	return {
		version,
		tarball: `https://codeload.github.com/WordPress/WordPress/tar.gz/refs/tags/${version}`
	};
}

async function plan(request: ProvisionRequest, ctx: PlanContext) {
	const input = wordpressInput(request);
	const sourceTasks = request.source !== undefined ? await planSource(request.source, ctx) : [];
	const last = sourceTasks[sourceTasks.length - 1];
	const named = input.packages !== undefined || input.catalog !== undefined || input.core;
	if (last !== undefined && named) {
		throw new BuildsmithError(
			'UnsupportedFeature',
			'a WordPress project takes its core and plugins from composer.json',
			{
				stage: 'plan',
				remedy: 'require them in composer.json, or drop input.packages, catalog and core'
			}
		);
	}
	if (!ctx.host.wordpressDriver) {
		throw new BuildsmithError('ExecutionRequired', 'the host has no WordPress driver', {
			stage: 'plan',
			remedy: 'set host.wordpressDriver to the map bakeDriver packs for WordPress',
			detail: { capability: 'wordpress-driver' }
		});
	}
	// layout v1: prepare outputs carry the layout, so an older cached prepare is not reused
	const key = canonicalDigest({
		input: input as unknown as Record<string, unknown>,
		version: request.cms.version,
		php: request.target.runtime.version,
		...(last ? { source: last.idempotencyKey } : {}),
		layout: 'v1'
	});
	return {
		policy: ctx.policy,
		operations: [INSTALL_OPERATION, ACTIVATE_OPERATION],
		tasks: [
			...sourceTasks,
			task('wordpress.prepare', 'layout', 'wordpress-prepare', {
				...(last ? { needs: [last.id], inputs: [`${last.id}/tree`] } : { inputs: [] }),
				outputs: ['tree', 'activate', 'layout'],
				key: `wordpress-prepare:${key}`
			}),
			task('wordpress.install', 'execute', 'wordpress-install', {
				needs: ['wordpress.prepare'],
				inputs: ['wordpress.prepare/tree'],
				outputs: ['tree'],
				key: `wordpress-install:${key}`
			})
		]
	};
}

async function prepareProject(ctx: Ctx, t: Task): Promise<Record<string, Digest>> {
	const { tree, layout } = await layProject(
		ctx,
		await treeOf(ctx, t.needs[0]!),
		ctx.host.wordpressDriver ?? {}
	);
	return {
		tree,
		activate: await putBytes(ctx.host.blobs, new TextEncoder().encode('[]')),
		layout: await putBytes(ctx.host.blobs, new TextEncoder().encode(JSON.stringify(layout)))
	};
}

/** Input to {@link prepareWordPressProject}. `driver` is the WordPress driver map bakeDriver packs. */
export interface PrepareProjectOptions {
	tree: TreeManifest;
	driver: Readonly<Record<string, string>>;
	host: EngineHost;
	target: Target;
	policy: Policy;
	meter: BudgetMeter;
	signal?: AbortSignal;
}

/**
 * Lays a WordPress composer project onto its source tree without installing a site: the project's
 * own composer install, then the driver under its content directory. Needs no PHP runner. Returns
 * the prepared tree, which writeTree can write out for a bake.
 */
export async function prepareWordPressProject(
	options: PrepareProjectOptions
): Promise<TreeManifest> {
	const ctx = {
		plan: { target: options.target, policy: options.policy } as Plan,
		host: options.host,
		meter: options.meter,
		clock: Date.now,
		produced: new Map<string, Digest>(),
		acc: newAccumulator(),
		emit: () => undefined,
		step: () => undefined,
		...(options.signal ? { signal: options.signal } : {})
	} as Ctx;
	const { tree } = await layProject(ctx, options.tree, options.driver);
	const manifest = await options.host.trees.get(tree);
	if (manifest === null)
		throw new BuildsmithError('Unsatisfiable', 'the prepared tree is not in the store', {
			stage: 'layout'
		});
	return manifest;
}

/** A project's own composer install, with the driver laid under its content directory. */
async function layProject(
	ctx: Ctx,
	base: TreeManifest,
	driver: Readonly<Record<string, string>>
): Promise<{ tree: Digest; layout: WordPressLayout }> {
	const composer = base.entries.find((e) => e.path === 'composer.json');
	if (composer?.digest === undefined) {
		throw new BuildsmithError('Unsatisfiable', 'the source tree has no composer.json', {
			stage: 'layout',
			remedy: 'point the source at a WordPress project root'
		});
	}
	const composerText = await textOf(ctx.host, composer.digest, 'the composer.json bytes');
	const lockDigest = base.entries.find((e) => e.path === 'composer.lock')?.digest;
	const lockText = lockDigest
		? await textOf(ctx.host, lockDigest, 'the composer.lock bytes')
		: undefined;
	const layout = layoutOf(readJsonLoose(composerText, 'composer.json').value);
	const { manifest } = await installComposer(ctx, {
		composerText,
		...(lockText !== undefined ? { lockText } : {}),
		base
	});
	const config = projectConfig(
		layout,
		manifest.entries.map((e) => e.path)
	);
	const written = {
		...projectDriver(driver, layout),
		...(config ? { [config.path]: config.text } : {})
	};
	const laid = new Set(Object.keys(written));
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(written)) {
		const bytes = new TextEncoder().encode(text);
		const digest = await putBytes(ctx.host.blobs, bytes);
		entries.push({ path, mode: '100644', size: bytes.byteLength, digest });
	}
	const tree = await phpOnlyTree(
		await ctx.host.trees.put([
			...manifest.entries.filter((e) => !laid.has(e.path)),
			...entries
		]),
		ctx.host
	);
	return { tree: tree.digest, layout };
}

async function prepare(ctx: Ctx, t: Task): Promise<Record<string, Digest>> {
	const request = ctx.plan.request as ProvisionRequest;
	const input = wordpressInput(request);
	if (request.source !== undefined) return prepareProject(ctx, t);
	const core = input.core ?? coreFor(request.cms.version);
	const prepared = await prepareWordPress({
		origin: input.site.origin,
		core,
		driver: ctx.host.wordpressDriver ?? {},
		...(input.packages ? { packages: input.packages } : {}),
		...(input.catalog ? { catalog: input.catalog } : {}),
		php: request.target.runtime.version,
		host: ctx.host,
		budget: ctx.plan.policy.budget,
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	if (core.digest === undefined) {
		ctx.acc.relaxations.push({
			subject: 'wordpress',
			requested: core.version,
			effective: core.version,
			rule: 'core:unpinned',
			evidence: `${core.tarball} has no pinned digest and was trusted on first use`
		});
	}
	for (const warning of prepared.warnings) ctx.emit(t, `${warning.package}: ${warning.reason}`);
	for (const pkg of prepared.packages) {
		ctx.acc.selected.push({
			name: `${pkg.type}/${pkg.slug}`,
			version: pkg.version ?? '',
			provenance: pkg.provenance
		});
	}
	const tree = await ctx.host.trees.put(prepared.entries);
	const activate = await putBytes(
		ctx.host.blobs,
		new TextEncoder().encode(JSON.stringify(prepared.activate))
	);
	const layout = await putBytes(
		ctx.host.blobs,
		new TextEncoder().encode(JSON.stringify(STOCK_LAYOUT))
	);
	ctx.acc.assurance = 'prepared';
	return { tree: tree.digest, activate, layout };
}

async function install(ctx: Ctx): Promise<Record<string, Digest>> {
	const request = ctx.plan.request as ProvisionRequest;
	const input = wordpressInput(request);
	const runner = requireRunner(ctx, INSTALL_OPERATION);
	requireRunner(ctx, ACTIVATE_OPERATION);
	const activate = pinnedOutput(ctx, 'wordpress.prepare', 'activate');
	const layoutDigest = pinnedOutput(ctx, 'wordpress.prepare', 'layout');
	const layout = JSON.parse(
		await textOf(ctx.host, layoutDigest, 'the WordPress layout')
	) as WordPressLayout;
	const started = ctx.clock();
	const outcome = await installWordPress({
		tree: { digest: pinnedOutput(ctx, 'wordpress.prepare', 'tree') },
		activate: JSON.parse(await textOf(ctx.host, activate, 'the activation list')) as string[],
		...(input.theme !== undefined ? { theme: input.theme } : {}),
		site: {
			...input.site,
			...(ctx.host.adminPassword !== undefined
				? { adminPassword: ctx.host.adminPassword }
				: {})
		},
		layout,
		...(request.source !== undefined ? { env: projectEnvironment(input.site.origin) } : {}),
		runner,
		host: ctx.host,
		meter: ctx.meter,
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	recordInstall(ctx, INSTALL_OPERATION, started, outcome.result.exitCode);
	return { tree: outcome.tree.digest };
}

export const wordpress: CmsProvision = {
	plan,
	tasks: { 'wordpress-prepare': prepare, 'wordpress-install': install }
};
