import {
	ACTIVATE_OPERATION,
	INSTALL_OPERATION,
	installWordPress
} from '../../cms/wordpress/install';
import {
	SQLITE_DROPIN,
	WORDPRESS_CORE,
	type WordPressCore,
	type WordPressSource
} from '../../cms/wordpress/packages';
import { prepareWordPress } from '../../cms/wordpress/prepare';
import { canonicalDigest } from '../../core/canonical';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { ProvisionRequest, Task } from '../../core/types';
import { putBytes } from '../../storage/cas';
import {
	pinnedOutput,
	recordInstall,
	requireRunner,
	siteName,
	task,
	textOf,
	type CmsProvision,
	type Ctx,
	type PlanContext
} from '../context';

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
	if (request.source !== undefined) {
		throw new BuildsmithError('UnsupportedFeature', 'a WordPress request takes no source', {
			stage: 'plan',
			remedy: 'name the repository in input.packages as a git source'
		});
	}
	const key = canonicalDigest({
		input: input as unknown as Record<string, unknown>,
		version: request.cms.version,
		php: request.target.runtime.version
	});
	return {
		policy: ctx.policy,
		operations: [INSTALL_OPERATION, ACTIVATE_OPERATION],
		tasks: [
			task('wordpress.prepare', 'layout', 'wordpress-prepare', {
				inputs: [],
				outputs: ['tree', 'activate'],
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

async function prepare(ctx: Ctx, t: Task): Promise<Record<string, Digest>> {
	const request = ctx.plan.request as ProvisionRequest;
	const input = wordpressInput(request);
	const core = input.core ?? coreFor(request.cms.version);
	const prepared = await prepareWordPress({
		origin: input.site.origin,
		core,
		sqlite: SQLITE_DROPIN,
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
	ctx.acc.assurance = 'prepared';
	return { tree: tree.digest, activate };
}

async function install(ctx: Ctx): Promise<Record<string, Digest>> {
	const input = wordpressInput(ctx.plan.request as ProvisionRequest);
	const runner = requireRunner(ctx, INSTALL_OPERATION);
	requireRunner(ctx, ACTIVATE_OPERATION);
	const activate = pinnedOutput(ctx, 'wordpress.prepare', 'activate');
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
