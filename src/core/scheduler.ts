import type { BudgetMeter } from './budget';
import { BuildsmithError } from './errors';

/** What a task receives when it starts. */
export interface TaskContext {
	id: string;
	/** Aborts on the first failure in the run, or when the caller's signal aborts. */
	signal: AbortSignal;
	/** Results of the tasks that have finished so far, keyed by id. */
	results: ReadonlyMap<string, unknown>;
}

/** A unit of work for {@link Scheduler}. Throws whatever `run` throws; the run then fails. */
export interface SchedulerTask<T = unknown> {
	id: string;
	needs?: readonly string[];
	run(ctx: TaskContext): Promise<T>;
	/** Relative duration, used to order ready tasks by their longest path to the end. Default 1. */
	cost?: number;
	/** Working memory the task holds while it runs. Default 0. */
	memoryBytes?: number;
	/** Host or resource the task uses. Tasks sharing an origin are limited by `perOrigin`. */
	origin?: string;
}

/** When a task started and ended (epoch ms) and the memory it reserved. */
export interface TaskStats {
	startMs: number;
	endMs: number;
	memoryBytes: number;
}

/** Limits and signal for one {@link Scheduler.run}. */
export interface SchedulerRunOptions {
	budget: BudgetMeter;
	signal?: AbortSignal;
	/** Tasks running at once. Default `budget.budget.maxConcurrentFetches`. */
	concurrency?: number;
	/** Tasks with one origin running at once. Default 6. */
	perOrigin?: number;
}

/** What a successful {@link Scheduler.run} returns, keyed by task id. */
export interface SchedulerResult {
	results: Map<string, unknown>;
	stats: Map<string, TaskStats>;
}

/**
 * Runs a graph of tasks under a budget. A task starts when its needs have finished and its memory
 * fits the budget. Ready tasks start in order of their longest remaining path of cost. The first
 * failure aborts the other running tasks and rejects `run` with that error once they settle.
 */
export class Scheduler {
	readonly #tasks = new Map<string, SchedulerTask>();

	/** Adds a task. Throws `Unsatisfiable` when the id is already used. */
	add(task: SchedulerTask): void {
		if (this.#tasks.has(task.id)) {
			throw new BuildsmithError('Unsatisfiable', `task ${task.id} is added twice`, {
				remedy: 'give each task a unique id'
			});
		}
		this.#tasks.set(task.id, task);
	}

	/**
	 * Runs every task and resolves with each result and its stats. Throws `Unsatisfiable` for an
	 * unknown need or a cycle, and `BudgetExhausted` for a task whose memory can never fit; both
	 * throw before any task starts.
	 */
	async run(options: SchedulerRunOptions): Promise<SchedulerResult> {
		const { budget } = options;
		const concurrency = options.concurrency ?? budget.budget.maxConcurrentFetches;
		const perOrigin = options.perOrigin ?? 6;
		const memoryLimit = budget.budget.maxMemoryBytes;
		const graph = this.#graph();

		for (const task of this.#tasks.values()) {
			const free = memoryLimit - budget.memory;
			const need = task.memoryBytes ?? 0;
			if (need > free) {
				throw new BuildsmithError(
					'BudgetExhausted',
					`task ${task.id} needs ${need} bytes but only ${free} are free`,
					{
						remedy: 'raise maxMemoryBytes or lower the task reservation',
						detail: { task: task.id, need, free }
					}
				);
			}
		}

		const rank = new Map<string, number>();
		for (const id of this.#tasks.keys()) rank.set(id, rank.size);
		const compare = (a: string, b: string) =>
			graph.priority.get(b)! - graph.priority.get(a)! || rank.get(a)! - rank.get(b)!;
		const ready: string[] = [];
		const enqueue = (id: string) => {
			let lo = 0;
			let hi = ready.length;
			while (lo < hi) {
				const mid = (lo + hi) >> 1;
				if (compare(ready[mid]!, id) <= 0) lo = mid + 1;
				else hi = mid;
			}
			ready.splice(lo, 0, id);
		};

		const remaining = new Map(graph.needs);
		for (const [id, count] of remaining) if (count === 0) enqueue(id);

		const controller = new AbortController();
		const outer = options.signal;
		const onOuterAbort = () => controller.abort(outer?.reason);
		if (outer?.aborted) onOuterAbort();
		else outer?.addEventListener('abort', onOuterAbort, { once: true });

		const results = new Map<string, unknown>();
		const stats = new Map<string, TaskStats>();
		const perOriginActive = new Map<string, number>();
		let active = 0;
		let failed = false;
		let wake: () => void = () => {};

		const finish = (task: SchedulerTask, need: number, startMs: number) => {
			budget.release(need);
			active--;
			if (task.origin !== undefined) {
				perOriginActive.set(task.origin, perOriginActive.get(task.origin)! - 1);
			}
			stats.set(task.id, { startMs, endMs: Date.now(), memoryBytes: need });
			for (const next of graph.dependents.get(task.id) ?? []) {
				const left = remaining.get(next)! - 1;
				remaining.set(next, left);
				if (left === 0) enqueue(next);
			}
			wake();
		};

		const launch = (task: SchedulerTask, need: number) => {
			active++;
			if (task.origin !== undefined) {
				perOriginActive.set(task.origin, (perOriginActive.get(task.origin) ?? 0) + 1);
			}
			budget.reserve(need);
			const startMs = Date.now();
			const ctx: TaskContext = { id: task.id, signal: controller.signal, results };
			new Promise<unknown>((resolve) => {
				budget.checkDeadline();
				resolve(task.run(ctx));
			}).then(
				(value) => {
					results.set(task.id, value);
					finish(task, need, startMs);
				},
				(error: unknown) => {
					if (!failed) {
						failed = true;
						controller.abort(error);
					}
					finish(task, need, startMs);
				}
			);
		};

		const startReady = () => {
			for (let i = 0; i < ready.length && active < concurrency;) {
				if (controller.signal.aborted) return;
				const task = this.#tasks.get(ready[i]!)!;
				const need = task.memoryBytes ?? 0;
				const originFull =
					task.origin !== undefined &&
					(perOriginActive.get(task.origin) ?? 0) >= perOrigin;
				if (originFull || budget.memory + need > memoryLimit) {
					i++;
					continue;
				}
				ready.splice(i, 1);
				launch(task, need);
			}
		};

		try {
			for (;;) {
				startReady();
				if (active === 0) break;
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		} finally {
			outer?.removeEventListener('abort', onOuterAbort);
		}

		if (failed) throw controller.signal.reason;
		if (outer?.aborted) throw outer.reason;
		if (results.size === this.#tasks.size) return { results, stats };
		throw new BuildsmithError('Unsatisfiable', 'some tasks could not start', {
			remedy: 'check concurrency, perOrigin and the memory budget'
		});
	}

	#graph(): {
		needs: Map<string, number>;
		dependents: Map<string, string[]>;
		priority: Map<string, number>;
	} {
		const needs = new Map<string, number>();
		const dependents = new Map<string, string[]>();
		for (const task of this.#tasks.values()) {
			const deps = [...new Set(task.needs ?? [])];
			needs.set(task.id, deps.length);
			for (const dep of deps) {
				if (!this.#tasks.has(dep)) {
					throw new BuildsmithError(
						'Unsatisfiable',
						`task ${task.id} needs unknown task ${dep}`,
						{
							remedy: 'add the missing task or remove the need',
							detail: { task: task.id, need: dep }
						}
					);
				}
				const list = dependents.get(dep) ?? [];
				list.push(task.id);
				dependents.set(dep, list);
			}
		}

		const order: string[] = [];
		const left = new Map(needs);
		for (const [id, count] of needs) if (count === 0) order.push(id);
		for (let head = 0; head < order.length; head++) {
			for (const next of dependents.get(order[head]!) ?? []) {
				const count = left.get(next)! - 1;
				left.set(next, count);
				if (count === 0) order.push(next);
			}
		}
		if (order.length < this.#tasks.size) {
			const placed = new Set(order);
			const stuck = [...this.#tasks.keys()].filter((id) => !placed.has(id));
			throw new BuildsmithError('Unsatisfiable', 'the tasks have a dependency cycle', {
				remedy: 'break the cycle so no task depends on itself',
				detail: { tasks: stuck }
			});
		}

		const priority = new Map<string, number>();
		for (let i = order.length - 1; i >= 0; i--) {
			const id = order[i]!;
			let longest = 0;
			for (const next of dependents.get(id) ?? [])
				longest = Math.max(longest, priority.get(next)!);
			priority.set(id, (this.#tasks.get(id)!.cost ?? 1) + longest);
		}
		return { needs, dependents, priority };
	}
}
