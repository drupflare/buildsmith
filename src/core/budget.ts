import { BuildsmithError } from './errors';
import type { Budget, Policy } from './types';

const MiB = 1024 * 1024;

/** Defaults by objective. These are tuning values, not compatibility limits. */
export const BUDGETS: Record<Policy['objective'], Budget> = {
	latency: {
		maxMemoryBytes: 512 * MiB,
		maxTransferBytes: 2048 * MiB,
		maxExpandedBytes: 4096 * MiB,
		maxRequests: 5000,
		maxFiles: 100_000,
		maxDecisions: 20_000,
		maxConcurrentFetches: 12
	},
	capacity: {
		maxMemoryBytes: 256 * MiB,
		maxTransferBytes: 2048 * MiB,
		maxExpandedBytes: 4096 * MiB,
		maxRequests: 5000,
		maxFiles: 100_000,
		maxDecisions: 20_000,
		maxConcurrentFetches: 2
	},
	economy: {
		maxMemoryBytes: 384 * MiB,
		maxTransferBytes: 1024 * MiB,
		maxExpandedBytes: 4096 * MiB,
		maxRequests: 2500,
		maxFiles: 100_000,
		maxDecisions: 20_000,
		maxConcurrentFetches: 4
	}
};

/** The default budget for an objective, copied so a caller can adjust it. */
export function defaultBudget(objective: Policy['objective'] = 'latency'): Budget {
	return { ...BUDGETS[objective] };
}

export type Counter = 'transfer' | 'expanded' | 'requests' | 'files' | 'decisions';

const LIMIT: Record<Counter, keyof Budget> = {
	transfer: 'maxTransferBytes',
	expanded: 'maxExpandedBytes',
	requests: 'maxRequests',
	files: 'maxFiles',
	decisions: 'maxDecisions'
};

/**
 * Counts what a job spends against its {@link Budget}. Memory is accounted by reservation: a
 * stage reserves the buffers it holds and releases them, and a reservation past the limit fails
 * before the allocation happens.
 */
export class BudgetMeter {
	readonly budget: Budget;
	readonly used: Record<Counter, number> = {
		transfer: 0,
		expanded: 0,
		requests: 0,
		files: 0,
		decisions: 0
	};
	#memory = 0;
	#peak = 0;
	#clock: () => number;
	#start: number;

	constructor(budget: Budget, clock: () => number = Date.now) {
		this.budget = budget;
		this.#clock = clock;
		this.#start = clock();
	}

	/** Adds to a counter and throws `BudgetExhausted` when it passes its limit. */
	spend(counter: Counter, amount = 1): void {
		const next = this.used[counter] + amount;
		const limit = this.budget[LIMIT[counter]] as number;
		if (next > limit) {
			throw new BuildsmithError('BudgetExhausted', `${counter} limit of ${limit} reached`, {
				remedy: `raise ${String(LIMIT[counter])} or narrow the request`,
				detail: { counter, limit, attempted: next }
			});
		}
		this.used[counter] = next;
	}

	/** Reserves working memory for a buffer a stage is about to hold. */
	reserve(bytes: number): void {
		const next = this.#memory + bytes;
		if (next > this.budget.maxMemoryBytes) {
			throw new BuildsmithError(
				'BudgetExhausted',
				`working memory limit of ${this.budget.maxMemoryBytes} bytes reached`,
				{
					remedy: 'raise maxMemoryBytes, lower maxConcurrentFetches or use the capacity objective',
					detail: {
						counter: 'memory',
						limit: this.budget.maxMemoryBytes,
						attempted: next
					}
				}
			);
		}
		this.#memory = next;
		if (next > this.#peak) this.#peak = next;
	}

	/** Returns reserved memory. */
	release(bytes: number): void {
		this.#memory = Math.max(0, this.#memory - bytes);
	}

	get memory(): number {
		return this.#memory;
	}

	get peakMemory(): number {
		return this.#peak;
	}

	/** Throws `BudgetExhausted` once the deadline has passed. */
	checkDeadline(): void {
		const { deadlineMs } = this.budget;
		if (deadlineMs !== undefined && this.#clock() - this.#start > deadlineMs) {
			throw new BuildsmithError('BudgetExhausted', `deadline of ${deadlineMs} ms passed`, {
				remedy: 'raise deadlineMs or resume from the last checkpoint'
			});
		}
	}
}
