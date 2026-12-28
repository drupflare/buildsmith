import { defaultBudget } from '../../core/budget';
import type { Budget } from '../../core/types';

/** The latency budget under a Worker isolate's 128 MiB, with six fetches in flight at most. */
export const workerBudget: Budget = {
	...defaultBudget('latency'),
	maxMemoryBytes: 128 * 1024 * 1024,
	maxConcurrentFetches: 6
};

let holder: string | undefined;

/**
 * Claims this isolate for one object that needs most of its memory, such as one that boots PHP.
 * Objects of one class can share an isolate and its memory limit, and they share module scope, so
 * the second one sees the claim. Returns a function that gives the claim up, or `undefined` when
 * another owner holds it; send that build to a new object id.
 */
export function claimIsolate(owner: string): (() => void) | undefined {
	if (holder !== undefined && holder !== owner) return undefined;
	holder = owner;
	return () => {
		if (holder === owner) holder = undefined;
	};
}
