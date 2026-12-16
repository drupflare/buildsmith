import { describe, expect, it } from 'vitest';
import { BuildsmithError } from '../../src/core/errors';
import { digestOf } from '../../src/core/hash';
import { createMemoryGenerationStore, publishGeneration } from '../../src/storage/transaction';

const treeOf = (text: string) => digestOf('sha256', new TextEncoder().encode(text));
const tree1 = treeOf('t1');
const tree2 = treeOf('t2');
const tree3 = treeOf('t3');

describe('generation store', () => {
	it('creates a generation only when the expected epoch is null', async () => {
		const store = createMemoryGenerationStore();
		expect(await store.get('site')).toBeNull();
		expect(await store.swap('site', 1, tree1)).toBeNull();
		expect(await store.swap('site', null, tree1)).toEqual({ epoch: 1, tree: tree1 });
		expect(await store.get('site')).toEqual({ epoch: 1, tree: tree1 });
	});

	it('advances the epoch on a matching swap and returns null on a stale one', async () => {
		const store = createMemoryGenerationStore();
		await store.swap('site', null, tree1);
		expect(await store.swap('site', 1, tree2)).toEqual({ epoch: 2, tree: tree2 });
		expect(await store.swap('site', 1, tree3)).toBeNull();
		expect(await store.get('site')).toEqual({ epoch: 2, tree: tree2 });
	});
});

describe('publishGeneration', () => {
	it('returns the generation it published', async () => {
		const store = createMemoryGenerationStore();
		expect(await publishGeneration(store, 'site', null, tree1)).toEqual({
			epoch: 1,
			tree: tree1
		});
	});

	it('throws Conflict with a remedy when the epoch has moved', async () => {
		const store = createMemoryGenerationStore();
		await publishGeneration(store, 'site', null, tree1);
		const err = await publishGeneration(store, 'site', null, tree2).catch((e) => e);
		expect(err).toBeInstanceOf(BuildsmithError);
		expect(err.code).toBe('Conflict');
		expect(err.remedy).toMatch(/re-read/);
		expect(await store.get('site')).toEqual({ epoch: 1, tree: tree1 });
	});

	it('lets exactly one of two racing publishers win', async () => {
		const store = createMemoryGenerationStore();
		await publishGeneration(store, 'site', null, tree1);
		const results = await Promise.allSettled([
			publishGeneration(store, 'site', 1, tree2),
			publishGeneration(store, 'site', 1, tree3)
		]);
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
		expect(await store.get('site')).toMatchObject({ epoch: 2 });
	});
});
