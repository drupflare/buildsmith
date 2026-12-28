import { describe, expect, it } from 'vitest';
import { splitStep, type ShardJob, type ShardWorker } from '../../src/core/split';

const enc = (text: string) => new TextEncoder().encode(text);

// writes one output an item, after `ms`
function worker(ms = 0, seen: ShardJob[] = []): ShardWorker {
	return {
		async shard(job) {
			seen.push(job);
			await new Promise((resolve) => setTimeout(resolve, ms));
			return {
				ok: true,
				outputs: Object.fromEntries(job.items.map((item) => [item, enc(`of ${item}`)]))
			};
		}
	};
}

const items = Array.from({ length: 16 }, (_, i) => `m${String(i).padStart(2, '0')}`);

describe('splitStep', () => {
	it('unions what the shards wrote, in key order whichever worker finished first', async () => {
		const out = await splitStep({ step: 's', items, workers: [worker(5), worker(0)] });
		expect([...out.keys()]).toEqual(items);
		expect(new TextDecoder().decode(out.get('m03'))).toBe('of m03');
	});

	it('gives a slow worker fewer shards', async () => {
		const slow: ShardJob[] = [];
		const fast: ShardJob[] = [];
		await splitStep({
			step: 's',
			items,
			workers: [worker(20, slow), worker(0, fast)],
			shardSize: 2
		});
		expect(slow.length + fast.length).toBe(8);
		expect(fast.length).toBeGreaterThan(slow.length);
	});

	it('accepts a key two shards agree on and refuses one they do not', async () => {
		const fixed = (value: string): ShardWorker => ({
			async shard() {
				return { ok: true, outputs: { shared: enc(value) } };
			}
		});
		const same = await splitStep({ step: 's', items, workers: [fixed('a'), fixed('a')] });
		expect(same.size).toBe(1);
		await expect(
			splitStep({ step: 's', items, workers: [fixed('a'), fixed('b')] })
		).rejects.toMatchObject({ code: 'Conflict' });
	});

	it('keeps the code of a shard that failed', async () => {
		const broken: ShardWorker = {
			async shard() {
				return {
					ok: false,
					error: { code: 'BudgetExhausted', message: 'too large', retrySafe: false }
				};
			}
		};
		await expect(splitStep({ step: 's', items, workers: [broken] })).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
		await expect(splitStep({ step: 's', items, workers: [] })).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});
});
