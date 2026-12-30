import { appPack } from '../../apps/pack';
import type { BakedFile } from '../../bake/types';
import type { ParsedLock } from '../../composer/lock';
import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { Host, Runner, TreeHandle } from '../../core/types';
import { overlayOutputs, runPhp, storedTree } from '../../php/job';
import { symfonyVersionOf } from './version';
import { BUILD_DIR, WARMUP_OPERATION, WARMUP_SCRIPT } from './warmup';

export interface BakeSymfonyOptions {
	host: Pick<Host, 'blobs' | 'trees'>;
	runner: Runner;
	meter: BudgetMeter;
	signal?: AbortSignal;
	tree: TreeHandle;
	lock?: ParsedLock;
}

/**
 * The Symfony application pack: its tree with `vendor/` as it sits, and the container that
 * cache:warmup compiles into {@link BUILD_DIR}. Nothing here runs an installer.
 *
 * @throws {BuildsmithError} `UnsupportedFeature` for a version outside 7.4 and 8.x, and
 *   `IntegrityMismatch` when the warmup writes no container.
 */
export async function bakeSymfonyApp(options: BakeSymfonyOptions): Promise<BakedFile[]> {
	symfonyVersionOf(options.lock);
	const base = await storedTree(options.host, options.tree);
	const outcome = await runPhp(options, {
		operation: WARMUP_OPERATION,
		script: WARMUP_SCRIPT,
		tree: options.tree,
		outputs: [],
		keepWrites: true,
		label: 'the Symfony container warmup',
		remedy: 'the app must boot in prod from its own vendor/ tree'
	});
	const built: Record<string, Digest> = {};
	for (const [path, digest] of Object.entries(outcome.result.writes ?? {})) {
		if (digest !== null && path.startsWith(`${BUILD_DIR}/`)) built[path] = digest;
	}
	if (Object.keys(built).length === 0) {
		throw new BuildsmithError('IntegrityMismatch', 'the Symfony warmup wrote no container', {
			stage: 'execute'
		});
	}
	const tree = await overlayOutputs(options.host, base, built);
	return appPack({ tree, blobs: options.host.blobs }, 'symfony/app/core');
}
