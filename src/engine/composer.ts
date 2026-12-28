import type { PatchOutcome, PathFile } from '../composer/install';
import { readJsonLoose } from '../composer/json';
import { parseLock } from '../composer/lock';
import { prepareProject, type ResolveLock } from '../composer/project';
import type { PathPackage } from '../composer/registry';
import { COMPOSER_PLUGIN_API, solveComposer } from '../composer/resolver';
import { BuildsmithError } from '../core/errors';
import type { Relaxation, SolveRequest, Target, TreeManifest } from '../core/types';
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
	// the relaxations of the last solve, undefined while the lock has only been replayed
	const state: { solved?: readonly Relaxation[] } = {};
	// a lock that no longer matches still says which versions to keep
	const lockedText = policy.lock === 'refresh' ? undefined : input.lockText;

	let dropped = false;
	const solveText = async (root: Record<string, unknown>): Promise<string> => {
		const request: SolveRequest = {
			composerJson: root,
			platform: platformOf(plan.target),
			paths: input.paths ?? [],
			...(lockedText === undefined ? {} : { lockText: lockedText }),
			...(input.optional ? { optional: input.optional } : {})
		};
		const reply = host.solver
			? await host.solver.solve(request)
			: await solveComposer(request, {
					host,
					meter,
					...(ctx.signal ? { signal: ctx.signal } : {})
				});
		if (!reply.ok) {
			const { code, message, stage, remedy, retrySafe, detail } = reply.error;
			throw new BuildsmithError(code, message, { stage, remedy, retrySafe, detail });
		}
		if (reply.leftOut.length > 0) {
			dropped = true;
			root.require = reply.composerJson.require;
			acc.relaxations.push(...reply.leftOut);
		}
		state.solved = reply.relaxations;
		ctx.step({
			seq: 0,
			task: '',
			stage: 'resolve',
			severity: 'info',
			message: reply.summary,
			step: { done: 0, total: 1 }
		});
		return reply.lockText;
	};
	const rules = () => (state.solved ?? []).map((r) => ({ ruleId: r.rule }));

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
		lockText = await solveText(json);
		if (dropped) composerText = `${JSON.stringify(json, null, 4)}\n`;
	}

	const resolve: ResolveLock = async ({ composerJson }) =>
		parseLock(await solveText(composerJson as Record<string, unknown>));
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
		bootstrapFiles: input.bootstrap?.(rules()) ?? [],
		...(input.base ? { base: input.base } : {}),
		...(input.pathSources ? { pathSources: input.pathSources } : {})
	});
	await host.trees.put(prepared.manifest.entries);

	acc.relaxations.push(...(state.solved ?? []));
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
