import { BuildsmithError } from '../core/errors';
import type { Digest } from '../core/hash';

/** A named tree and the epoch it was published at. */
export interface Generation {
	epoch: number;
	tree: Digest;
}

/** Holds named generations and moves one forward only from the epoch the caller read. */
export interface GenerationStore {
	get(name: string): Promise<Generation | null>;
	/**
	 * Sets `name` to `tree` when its epoch is still `expectedEpoch` (null when it does not exist).
	 * Returns the new generation, or null when the epoch has moved.
	 */
	swap(name: string, expectedEpoch: number | null, tree: Digest): Promise<Generation | null>;
}

/** A generation store that keeps everything in memory. */
export function createMemoryGenerationStore(): GenerationStore {
	const generations = new Map<string, Generation>();
	return {
		async get(name) {
			return generations.get(name) ?? null;
		},
		async swap(name, expectedEpoch, tree) {
			const current = generations.get(name) ?? null;
			if ((current?.epoch ?? null) !== expectedEpoch) return null;
			const next = { epoch: (current?.epoch ?? 0) + 1, tree };
			generations.set(name, next);
			return next;
		}
	};
}

/**
 * Publishes `tree` as the next generation of `name`. Throws `Conflict` when another publisher moved
 * the generation since `expectedEpoch` was read.
 */
export async function publishGeneration(
	store: GenerationStore,
	name: string,
	expectedEpoch: number | null,
	tree: Digest
): Promise<Generation> {
	const next = await store.swap(name, expectedEpoch, tree);
	if (!next) {
		throw new BuildsmithError(
			'Conflict',
			`generation ${name} moved on from epoch ${expectedEpoch ?? 'none'}`,
			{
				remedy: 're-read the generation, rebuild on its tree and publish again',
				retrySafe: true,
				detail: { name, expectedEpoch }
			}
		);
	}
	return next;
}
