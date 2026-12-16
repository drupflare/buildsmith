import { describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { Scheduler } from '../../src/core/scheduler';
import type { Budget } from '../../src/core/types';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function meter(over: Partial<Budget> = {}): BudgetMeter {
	return new BudgetMeter({ ...defaultBudget('latency'), ...over });
}

describe('Scheduler', () => {
	it('starts a task only after its needs finish and passes them their results', async () => {
		const log: string[] = [];
		const s = new Scheduler();
		s.add({
			id: 'a',
			run: async () => {
				log.push('a:start');
				await sleep(2);
				log.push('a:end');
				return 21;
			}
		});
		s.add({
			id: 'b',
			needs: ['a'],
			run: async (ctx) => {
				log.push('b:start');
				return (ctx.results.get('a') as number) * 2;
			}
		});
		const { results } = await s.run({ budget: meter() });
		expect(log).toEqual(['a:start', 'a:end', 'b:start']);
		expect(results.get('b')).toBe(42);
	});

	it('orders ready tasks by the longest remaining path of cost', async () => {
		const order: string[] = [];
		const task = (id: string) => async () => {
			order.push(id);
		};
		const s = new Scheduler();
		s.add({ id: 'short', cost: 1, run: task('short') });
		s.add({ id: 'head', cost: 1, run: task('head') });
		s.add({ id: 'tail', needs: ['head'], cost: 10, run: task('tail') });
		await s.run({ budget: meter(), concurrency: 1 });
		expect(order).toEqual(['head', 'tail', 'short']);
	});

	it('never runs more than the budget concurrency at once', async () => {
		let running = 0;
		let peak = 0;
		const s = new Scheduler();
		for (let i = 0; i < 20; i++) {
			s.add({
				id: `t${i}`,
				run: async () => {
					running++;
					peak = Math.max(peak, running);
					await sleep(2);
					running--;
				}
			});
		}
		await s.run({ budget: meter({ maxConcurrentFetches: 3 }) });
		expect(peak).toBe(3);
	});

	it('never runs more than perOrigin tasks for one origin at once', async () => {
		let running = 0;
		let peak = 0;
		const s = new Scheduler();
		for (let i = 0; i < 10; i++) {
			s.add({
				id: `t${i}`,
				origin: 'host-a',
				run: async () => {
					running++;
					peak = Math.max(peak, running);
					await sleep(2);
					running--;
				}
			});
		}
		await s.run({ budget: meter(), concurrency: 10, perOrigin: 2 });
		expect(peak).toBe(2);
	});

	it('keeps reserved memory under the budget and releases it all', async () => {
		let held = 0;
		let peak = 0;
		const s = new Scheduler();
		for (let i = 0; i < 6; i++) {
			s.add({
				id: `t${i}`,
				memoryBytes: 60,
				run: async () => {
					held += 60;
					peak = Math.max(peak, held);
					await sleep(2);
					held -= 60;
				}
			});
		}
		const budget = meter({ maxMemoryBytes: 100, maxConcurrentFetches: 6 });
		const { stats } = await s.run({ budget });
		expect(peak).toBeLessThanOrEqual(100);
		expect(budget.peakMemory).toBeLessThanOrEqual(100);
		expect(budget.memory).toBe(0);
		expect(stats.size).toBe(6);
	});

	it('refuses a task whose memory reservation can never fit and runs nothing', async () => {
		let ran = false;
		const s = new Scheduler();
		s.add({ id: 'big', memoryBytes: 101, run: async () => {} });
		s.add({
			id: 'small',
			run: async () => {
				ran = true;
			}
		});
		await expect(s.run({ budget: meter({ maxMemoryBytes: 100 }) })).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
		expect(ran).toBe(false);
	});

	it('starts no task after the deadline and fails the run with BudgetExhausted', async () => {
		let now = 0;
		const m = new BudgetMeter({ ...defaultBudget('latency'), deadlineMs: 10 }, () => now);
		const ran: string[] = [];
		const s = new Scheduler();
		s.add({
			id: 'a',
			run: async () => {
				ran.push('a');
				now = 50;
			}
		});
		s.add({ id: 'b', needs: ['a'], run: async () => void ran.push('b') });
		await expect(s.run({ budget: m })).rejects.toMatchObject({ code: 'BudgetExhausted' });
		expect(ran).toEqual(['a']);
		expect(m.memory).toBe(0);
	});

	it('refuses a dependency cycle before anything starts', async () => {
		let ran = false;
		const s = new Scheduler();
		s.add({ id: 'a', needs: ['b'], run: async () => {} });
		s.add({ id: 'b', needs: ['a'], run: async () => {} });
		s.add({
			id: 'c',
			run: async () => {
				ran = true;
			}
		});
		await expect(s.run({ budget: meter() })).rejects.toMatchObject({ code: 'Unsatisfiable' });
		expect(ran).toBe(false);
	});

	it('refuses an unknown dependency', async () => {
		const s = new Scheduler();
		s.add({ id: 'a', needs: ['ghost'], run: async () => {} });
		await expect(s.run({ budget: meter() })).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});

	it('refuses a duplicate task id', () => {
		const s = new Scheduler();
		s.add({ id: 'a', run: async () => {} });
		expect(() => s.add({ id: 'a', run: async () => {} })).toThrow(
			expect.objectContaining({ code: 'Unsatisfiable' })
		);
	});

	it('aborts running tasks on the first failure, rejects with that error and starts nothing new', async () => {
		const failure = new Error('boom');
		let sawAbort = false;
		let dependentRan = false;
		const s = new Scheduler();
		s.add({
			id: 'x',
			run: async () => {
				await sleep(2);
				throw failure;
			}
		});
		s.add({
			id: 'y',
			run: (ctx) =>
				new Promise((_resolve, reject) => {
					ctx.signal.addEventListener('abort', () => {
						sawAbort = true;
						reject(ctx.signal.reason);
					});
				})
		});
		s.add({
			id: 'z',
			needs: ['x'],
			run: async () => {
				dependentRan = true;
			}
		});
		await expect(s.run({ budget: meter(), concurrency: 2 })).rejects.toBe(failure);
		expect(sawAbort).toBe(true);
		expect(dependentRan).toBe(false);
	});

	it('stops when the caller aborts the run signal', async () => {
		const controller = new AbortController();
		const s = new Scheduler();
		s.add({
			id: 'a',
			run: async (ctx) => {
				await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
			}
		});
		setTimeout(() => controller.abort(new Error('stop')), 2);
		await expect(s.run({ budget: meter(), signal: controller.signal })).rejects.toThrow('stop');
	});

	it('records start, end and reserved memory for each task', async () => {
		const s = new Scheduler();
		s.add({
			id: 'a',
			memoryBytes: 10,
			run: async () => {
				await sleep(2);
			}
		});
		const { stats } = await s.run({ budget: meter() });
		const a = stats.get('a');
		expect(a).toBeDefined();
		expect(a!.startMs).toBeLessThanOrEqual(a!.endMs);
		expect(a!.memoryBytes).toBe(10);
	});
});
