import type { PatchOutcome, PathFile } from '../composer/install';
import { readJsonLoose } from '../composer/json';
import { parseLock } from '../composer/lock';
import { prepareProject } from '../composer/project';
import type { PathPackage } from '../composer/registry';
import {
	COMPOSER_PLUGIN_API,
	composerLockText,
	composerResolver,
	type ComposerResolverOptions
} from '../composer/resolver';
import type { SolveResult } from '../composer/solver';
import { BuildsmithError } from '../core/errors';
import type { Target, TreeManifest } from '../core/types';
import type { Ctx } from './context';

/** What a caller hands to {@link installComposer}. */
export interface ComposerInput {
	composerText: string;
	lockText?: string;
	base?: TreeManifest;
	/** Path repositories the root composer.json names. */
	paths?: PathPackage[];
	pathSources?: (url: string) => Promise<Map<string, Uint8Array | PathFile>>;
	/** Packages the caller added at `*`. Each is left out when it is what stops the solve. */
	optional?: { name: string; rule: string }[];
	/** Files to load first, chosen from the relaxations the solve applied. */
	bootstrap?: (
		relaxations: readonly { ruleId: string }[]
	) => { path: string; contents: string }[];
}

/**
 * Installs a composer project into a tree. A usable lock is replayed; otherwise, or for the
 * `refresh` policy, the solver picks versions and its lock is written. Relaxations the solver
 * applied go on the receipt.
 */
export async function installComposer(
	ctx: Ctx,
	input: ComposerInput
): Promise<{ manifest: TreeManifest }> {
	const { plan, host, meter, acc } = ctx;
	const policy = plan.policy;
	const json = readJsonLoose(input.composerText, 'composer.json').value as Record<
		string,
		unknown
	>;
	let composerText = input.composerText;
	const state: { solved?: SolveResult } = {};
	// a lock that no longer matches still says which versions to keep
	const locked =
		input.lockText !== undefined && policy.lock !== 'refresh'
			? parseLock(input.lockText)
			: undefined;

	let dropped = false;
	const lockOptions: ComposerResolverOptions = {
		host,
		meter,
		platform: platformOf(plan.target),
		paths: input.paths ?? [],
		...(locked ? { locked } : {}),
		...(ctx.signal ? { signal: ctx.signal } : {}),
		...(input.optional ? { optional: input.optional } : {}),
		onLeftOut: (relaxation) => {
			dropped = true;
			acc.relaxations.push(relaxation);
		},
		onSolved: (result) => {
			state.solved = result;
			const s = result.stats;
			ctx.step({
				seq: 0,
				task: '',
				stage: 'resolve',
				severity: 'info',
				message: `solve: ${s.namesLoaded} names, ${s.metadataRequests} metadata requests, ${s.rounds} rounds, peak ${s.peakInFlight} in flight, ${s.loadMs} ms loading, ${s.queueMs} ms queued, ${s.decisions} decisions, ${s.wallMs} ms wall`,
				step: { done: 0, total: 1 }
			});
		}
	};

	if (input.lockText === undefined && policy.lock === 'frozen') {
		throw new BuildsmithError(
			'LockMismatch',
			'there is no composer.lock and the policy is frozen',
			{
				stage: 'resolve',
				remedy: 'commit composer.lock or use the prefer or refresh policy'
			}
		);
	}
	let lockText = input.lockText;
	if (lockText === undefined || policy.lock === 'refresh') {
		lockText = await composerLockText(lockOptions)(json);
		if (dropped) composerText = `${JSON.stringify(json, null, 4)}\n`;
	}

	const resolve = composerResolver(lockOptions);
	const prepared = await prepareProject({
		composerJson: composerText,
		lock: lockText,
		host,
		meter,
		policy,
		resolve,
		...(host.tokenize ? { tokenize: host.tokenize } : {}),
		dev: false,
		onEvent: ctx.step,
		bootstrapFiles: input.bootstrap?.(state.solved?.relaxations ?? []) ?? [],
		...(input.base ? { base: input.base } : {}),
		...(input.pathSources ? { pathSources: input.pathSources } : {})
	});
	await host.trees.put(prepared.manifest.entries);

	for (const r of state.solved?.relaxations ?? []) {
		acc.relaxations.push({
			subject: r.package,
			requested: r.original,
			effective: r.effective,
			rule: r.ruleId,
			evidence: r.evidence
		});
	}
	acc.effectiveLock = state.solved ? 'solved' : 'replayed';
	for (const p of prepared.selected) {
		acc.selected.push({
			name: p.name,
			version: p.version,
			provenance: p.provenance,
			...(p.digest ? { digest: p.digest } : {})
		});
	}
	for (const skip of prepared.requiresExecution) {
		acc.remaining.push(
			`${skip.name} ${skip.version} needs PHP at install time and was not run`
		);
	}
	acc.remaining.push(...unappliedPatches(prepared.patches), ...unreadPatchFiles(json));
	acc.assurance = 'prepared';
	return { manifest: prepared.manifest };
}

/** One remaining-list line per patch that did not apply: failed, skipped by policy, or for a package not in the lock. */
export function unappliedPatches(outcomes: readonly PatchOutcome[]): string[] {
	return outcomes
		.filter((outcome) => outcome.status !== 'applied')
		.map(
			(outcome) =>
				`patch ${outcome.description} for ${outcome.package} ${outcome.status}: ${outcome.reason ?? 'no reason given'}`
		);
}

/** This path does not read a root patches-file, so one that is named is reported rather than dropped silently. */
export function unreadPatchFiles(json: Record<string, unknown>): string[] {
	const extra = isRecord(json.extra) ? json.extra : {};
	const scoped = isRecord(extra['composer-patches']) ? extra['composer-patches'] : {};
	const named = scoped['patches-file'] ?? extra['patches-file'];
	return typeof named === 'string'
		? [`patches-file ${named} was not read, so its patches did not apply`]
		: [];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Platform pseudo-packages the target provides. Unknown versions (`*`) are left out, not guessed. */
function platformOf(target: Target): Record<string, string> {
	// composer's own platform packages, as composer 2.9 reports them
	const platform: Record<string, string> = {
		composer: COMPOSER_PLUGIN_API,
		'composer-plugin-api': COMPOSER_PLUGIN_API,
		'composer-runtime-api': '2.2.2'
	};
	if (target.runtime.name === 'php' && target.runtime.version !== '*') {
		platform.php = target.runtime.version;
		// composer reports php-64bit on every 64-bit build
		if (target.arch === 'x64' || target.arch === 'arm64') {
			platform['php-64bit'] = target.runtime.version;
		}
	}
	for (const [name, version] of Object.entries(target.runtime.extensions ?? {})) {
		platform[name.startsWith('ext-') ? name : `ext-${name}`] = version;
	}
	return platform;
}
