import { fetchJoomlaTree } from '../../cms/joomla/distribution';
import {
	resolveExtension,
	type ExtensionPackage,
	type ExtensionSource
} from '../../cms/joomla/extension';
import { INSTALL_OPERATION, installJoomla } from '../../cms/joomla/install';
import { canonicalDigest } from '../../core/canonical';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { ProvisionRequest, Task } from '../../core/types';
import {
	pinnedOutput,
	recordInstall,
	requireRunner,
	siteName,
	task,
	type CmsProvision,
	type Ctx,
	type PlanContext
} from '../context';

/**
 * Input of a Joomla `provision` request. Repositories go in `extensions` as `git` sources. The
 * database comes from `host.database`, so its password is never written into a plan.
 */
export interface JoomlaInput {
	site: { name: string; adminEmail: string; adminName?: string; adminUser?: string };
	/** Extensions installed after the site, in order. */
	extensions?: ExtensionSource[];
}

export function joomlaInput(request: ProvisionRequest): JoomlaInput {
	siteName(request);
	const input = request.input as unknown as JoomlaInput;
	if (typeof input.site.adminEmail !== 'string' || input.site.adminEmail === '') {
		throw new BuildsmithError('Unsatisfiable', 'a Joomla request needs input.site.adminEmail', {
			stage: 'plan',
			remedy: "set site.adminEmail to the administrator's address"
		});
	}
	return input;
}

const majorOf = (version: string) => Number.parseInt(version, 10);

function download(ctx: Ctx) {
	return { host: ctx.host, meter: ctx.meter, ...(ctx.signal ? { signal: ctx.signal } : {}) };
}

async function plan(request: ProvisionRequest, ctx: PlanContext) {
	const input = joomlaInput(request);
	if (request.source !== undefined) {
		throw new BuildsmithError('UnsupportedFeature', 'a Joomla request takes no source', {
			stage: 'plan',
			remedy: 'name the repository in input.extensions as a git source'
		});
	}
	const key = canonicalDigest({
		input: input as unknown as Record<string, unknown>,
		version: request.cms.version
	});
	return {
		policy: ctx.policy,
		operations: [INSTALL_OPERATION],
		tasks: [
			task('joomla.prepare', 'fetch', 'joomla-prepare', {
				inputs: [],
				outputs: ['tree'],
				key: `joomla-prepare:${majorOf(request.cms.version)}`,
				requests: 1
			}),
			task('joomla.install', 'execute', 'joomla-install', {
				needs: ['joomla.prepare'],
				inputs: ['joomla.prepare/tree'],
				outputs: ['tree'],
				key: `joomla-install:${key}`
			})
		]
	};
}

async function prepare(ctx: Ctx, t: Task): Promise<Record<string, Digest>> {
	const { version } = (ctx.plan.request as ProvisionRequest).cms;
	const { release, tree } = await fetchJoomlaTree(majorOf(version), download(ctx));
	if (!`${release.version}.`.startsWith(`${version}.`)) {
		ctx.acc.relaxations.push({
			subject: 'joomla',
			requested: version,
			effective: release.version,
			rule: 'core:pinned-release',
			evidence: `Joomla ${release.major} is pinned at ${release.version}`
		});
		ctx.emit(t, `Joomla ${release.version} is used in place of ${version}`);
	}
	ctx.acc.assurance = 'prepared';
	return { tree: tree.digest };
}

async function install(ctx: Ctx): Promise<Record<string, Digest>> {
	const request = ctx.plan.request as ProvisionRequest;
	const input = joomlaInput(request);
	const runner = requireRunner(ctx, INSTALL_OPERATION);
	const { database } = ctx.host;
	if (!database) {
		throw new BuildsmithError('ExecutionRequired', 'the host has no database for Joomla', {
			stage: 'execute',
			remedy: 'set host.database to a MySQL or MariaDB database',
			detail: { capability: 'mysql-database' }
		});
	}
	const extensions: ExtensionPackage[] = [];
	for (const source of input.extensions ?? []) {
		const pkg = await resolveExtension(source, {
			...download(ctx),
			major: majorOf(request.cms.version)
		});
		for (const note of pkg.notes) ctx.acc.remaining.push(note);
		extensions.push(pkg);
	}
	const started = ctx.clock();
	const outcome = await installJoomla({
		tree: { digest: pinnedOutput(ctx, 'joomla.prepare', 'tree') },
		site: {
			name: input.site.name,
			adminEmail: input.site.adminEmail,
			adminName: input.site.adminName ?? 'Administrator',
			adminUser: input.site.adminUser ?? 'admin',
			...(ctx.host.adminPassword !== undefined
				? { adminPassword: ctx.host.adminPassword }
				: {})
		},
		database,
		extensions,
		runner,
		host: ctx.host,
		meter: ctx.meter,
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	recordInstall(ctx, INSTALL_OPERATION, started, outcome.result.exitCode);
	return { tree: outcome.tree.digest };
}

export const joomla: CmsProvision = {
	plan,
	tasks: { 'joomla-prepare': prepare, 'joomla-install': install }
};
