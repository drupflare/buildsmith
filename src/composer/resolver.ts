import type { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import type { Host, Relaxation } from '../core/types';
import { publicHttpsRemote } from '../git/transport/http';
import { parseLock, type ParsedLock } from './lock';
import { writeLock } from './lock-write';
import type { ResolveLock } from './project';
import { repositoriesFromComposerJson, type PathPackage } from './registry';
import { solve, type SolveResult } from './solver';

/** The composer-plugin-api version composer 2.9 reports, written into the lock. */
export const COMPOSER_PLUGIN_API = '2.9.0';

/** What {@link composerLockText} and {@link composerResolver} solve with. */
export interface ComposerResolverOptions {
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	/** Platform pseudo-packages the target provides. Unknown versions are left out. */
	platform: Record<string, string>;
	/** Path repositories the root composer.json names. */
	paths?: PathPackage[];
	/** A lock whose versions the solve keeps where it can. */
	locked?: ParsedLock;
	signal?: AbortSignal;
	/** Packages the caller added at `*`. Each is left out when it is what stops the solve. */
	optional?: { name: string; rule: string }[];
	/** Called once for each optional package left out. */
	onLeftOut?: (relaxation: Relaxation) => void;
	/** Called with the solve result the lock was written from. */
	onSolved?: (result: SolveResult) => void;
}

/**
 * Solves a root composer.json and returns the composer.lock text. Packages named in `optional`
 * are removed from the root (in place) when they are what makes the solve unsatisfiable.
 */
export function composerLockText(
	options: ComposerResolverOptions
): (composerJson: Record<string, unknown>) => Promise<string> {
	return async (root) => {
		let result: SolveResult;
		try {
			result = await solveRoot(options, root);
		} catch (error) {
			const require = root.require as Record<string, string> | undefined;
			const added = (options.optional ?? []).filter((pkg) => require?.[pkg.name] === '*');
			if (!(error instanceof BuildsmithError) || error.code !== 'Unsatisfiable') throw error;
			if (added.length === 0) throw error;
			for (const pkg of added) delete require![pkg.name];
			result = await solveRoot(options, root);
			for (const pkg of added) {
				options.onLeftOut?.({
					subject: pkg.name,
					requested: '*',
					effective: 'left out',
					rule: pkg.rule,
					evidence: error.message
				});
			}
		}
		options.onSolved?.(result);
		return writeLock(result, root, { pluginApiVersion: COMPOSER_PLUGIN_API });
	};
}

/** A resolver for a stale or missing lock: solves the composer.json it is handed. */
export function composerResolver(options: ComposerResolverOptions): ResolveLock {
	const text = composerLockText(options);
	return async ({ composerJson }) => parseLock(await text(composerJson));
}

async function solveRoot(
	options: ComposerResolverOptions,
	json: Record<string, unknown>
): Promise<SolveResult> {
	const repositories = repositoriesFromComposerJson(json as never, {
		host: options.host,
		meter: options.meter,
		allowRemote: publicHttpsRemote,
		paths: options.paths ?? []
	}).map((entry) => entry.repository);
	const stability = json['minimum-stability'];
	const preferStable = json['prefer-stable'];
	return solve({
		require: strings(json.require),
		requireDev: strings(json['require-dev']),
		// the lock holds require-dev packages too, in packages-dev
		dev: true,
		repositories,
		platform: options.platform,
		meter: options.meter,
		...(typeof stability === 'string' ? { minimumStability: stability } : {}),
		...(typeof preferStable === 'boolean' ? { preferStable } : {}),
		...(options.locked ? { locked: options.locked } : {}),
		...(options.signal ? { signal: options.signal } : {})
	});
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
