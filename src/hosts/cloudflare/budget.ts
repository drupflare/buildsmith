import { defaultBudget } from '../../core/budget';
import type { Budget } from '../../core/types';

/** The latency budget under a Worker isolate's 128 MiB, with six fetches in flight at most. */
export const workerBudget: Budget = {
	...defaultBudget('latency'),
	maxMemoryBytes: 128 * 1024 * 1024,
	maxConcurrentFetches: 6
};
