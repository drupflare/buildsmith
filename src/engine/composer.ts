import type { PathFile } from '../composer/install';
import { readJsonLoose } from '../composer/json';
import { parseLock, type ParsedLock } from '../composer/lock';
import { writeLock } from '../composer/lock-write';
import { prepareProject, type ResolveLock } from '../composer/project';
import { repositoriesFromComposerJson, type PathPackage } from '../composer/registry';
import { solve, type SolveResult } from '../composer/solver';
import { BuildsmithError } from '../core/errors';
import type { Target, TreeManifest } from '../core/types';
import { publicHttpsRemote } from '../git/transport/http';
import type { Ctx } from './context';

const COMPOSER_PLUGIN_API = '2.9.0';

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

	const solveAndWrite = async (root: Record<string, unknown>): Promise<string> => {
		let result: SolveResult;
		try {
			result = await solveComposer(ctx, root, input.paths ?? [], locked);
		} catch (error) {
			const require = root.require as Record<string, string> | undefined;
			const added = (input.optional ?? []).filter((pkg) => require?.[pkg.name] === '*');
			if (!(error instanceof BuildsmithError) || error.code !== 'Unsatisfiable') throw error;
			if (added.length === 0) throw error;
			for (const pkg of added) delete require![pkg.name];
			composerText = `${JSON.stringify(root, null, 4)}\n`;
			result = await solveComposer(ctx, root, input.paths ?? [], locked);
			for (const pkg of added) {
				acc.relaxations.push({
					subject: pkg.name,
					requested: '*',
					effective: 'left out',
					rule: pkg.rule,
					evidence: error.message
				});
			}
		}
		state.solved = result;
		return writeLock(result, root, { pluginApiVersion: COMPOSER_PLUGIN_API });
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
	const lockText =
		input.lockText === undefined || policy.lock === 'refresh'
			? await solveAndWrite(json)
			: input.lockText;

	const resolve: ResolveLock = async ({ composerJson }) =>
		parseLock(await solveAndWrite(composerJson));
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
	acc.assurance = 'prepared';
	return { manifest: prepared.manifest };
}

async function solveComposer(
	ctx: Ctx,
	json: Record<string, unknown>,
	paths: PathPackage[],
	locked: ParsedLock | undefined
): Promise<SolveResult> {
	const repositories = repositoriesFromComposerJson(json as never, {
		host: ctx.host,
		meter: ctx.meter,
		allowRemote: publicHttpsRemote,
		paths
	}).map((entry) => entry.repository);
	const stability = json['minimum-stability'];
	const preferStable = json['prefer-stable'];
	return solve({
		require: strings(json.require),
		requireDev: strings(json['require-dev']),
		dev: false,
		repositories,
		platform: platformOf(ctx.plan.target),
		meter: ctx.meter,
		...(typeof stability === 'string' ? { minimumStability: stability } : {}),
		...(typeof preferStable === 'boolean' ? { preferStable } : {}),
		...(locked ? { locked } : {}),
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
}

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

function strings(value: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (value && typeof value === 'object') {
		for (const [name, text] of Object.entries(value)) {
			if (typeof text === 'string') out[name] = text;
		}
	}
	return out;
}
