import { describe, expect, it } from 'vitest';
import { bakeSymfonyApp } from '../../../src/cms/symfony/bake';
import { WARMUP_OPERATION, WARMUP_SCRIPT } from '../../../src/cms/symfony/warmup';
import { parseLock } from '../../../src/composer/lock';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { Digest } from '../../../src/core/hash';
import type { ExecutionJob, ExecutionResult, Runner } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';

const LOCK = (version: string) =>
	parseLock({
		'content-hash': 'abc',
		packages: [
			{
				name: 'symfony/framework-bundle',
				version,
				type: 'symfony-bundle',
				require: {},
				autoload: {}
			}
		]
	});

/** A runner that reports the given writes and records each job it is asked to run. */
function fakeRunner(writes: Record<string, Digest | null>, exitCode = 0) {
	const jobs: ExecutionJob[] = [];
	const runner: Runner = {
		capabilities: [],
		async run(job) {
			jobs.push(job);
			const result: ExecutionResult = {
				exitCode,
				done: true,
				outputs: {},
				writes,
				wallMs: 0,
				limits: { memoryBytes: 1 }
			};
			return result;
		}
	};
	return { runner, jobs };
}

async function app(writes: Record<string, string | null>) {
	const host = createMemoryHost();
	const { handle } = await makeTree(host, {
		'public/index.php': '<?php\n',
		'vendor/autoload.php': '<?php\n',
		'composer.json': '{}',
		'composer.lock': '{}',
		'.env': 'APP_SECRET=hidden'
	});
	const digests: Record<string, Digest | null> = {};
	for (const [path, text] of Object.entries(writes)) {
		digests[path] =
			text === null ? null : await putBytes(host.blobs, new TextEncoder().encode(text));
	}
	return { host, tree: handle, digests };
}

function paths(index: Uint8Array) {
	return (JSON.parse(new TextDecoder().decode(index)) as { p: string }[]).map((e) => e.p);
}

describe('the Symfony warmup script', () => {
	it('sets DEFAULT_URI, which the stock routing config reads while the container compiles', () => {
		expect(WARMUP_SCRIPT).toContain("'DEFAULT_URI' =>");
	});
});

describe('bakeSymfonyApp', () => {
	it('packs the tree with vendor/ and the compiled container, and leaves out secrets and scratch', async () => {
		const { host, tree, digests } = await app({
			'var/build/prod/App_KernelProdContainer.php': '<?php // container',
			'var/build/prod/removed.php': null,
			'tmp/symfony-cache/pool.php': '<?php // cache pool',
			'var/cache/stray.php': '<?php // not the build dir'
		});
		const { runner, jobs } = fakeRunner(digests);
		const files = await bakeSymfonyApp({
			host,
			runner,
			meter: new BudgetMeter(defaultBudget()),
			tree,
			lock: LOCK('v8.2.0')
		});
		const index = files.find((f) => f.path === 'symfony/app/core.pf.json');
		expect(paths(index!.bytes)).toEqual([
			'composer.json',
			'composer.lock',
			'public/index.php',
			'var/build/prod/App_KernelProdContainer.php',
			'vendor/autoload.php'
		]);
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({
			operation: WARMUP_OPERATION,
			language: 'php',
			keepWrites: true
		});
	});

	it('refuses a lock on another Symfony line before running anything', async () => {
		const { host, tree } = await app({});
		const { runner, jobs } = fakeRunner({});
		await expect(
			bakeSymfonyApp({
				host,
				runner,
				meter: new BudgetMeter(defaultBudget()),
				tree,
				lock: LOCK('v6.4.20')
			})
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
		expect(jobs).toHaveLength(0);
	});

	it('refuses a warmup that writes no container', async () => {
		const { host, tree } = await app({ 'tmp/symfony-cache/pool.php': '<?php' });
		const { runner } = fakeRunner({});
		await expect(
			bakeSymfonyApp({
				host,
				runner,
				meter: new BudgetMeter(defaultBudget()),
				tree,
				lock: LOCK('v8.2.0')
			})
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});

	it('refuses a warmup that exits non-zero', async () => {
		const { host, tree, digests } = await app({
			'var/build/prod/App_KernelProdContainer.php': '<?php'
		});
		const { runner } = fakeRunner(digests, 255);
		await expect(
			bakeSymfonyApp({
				host,
				runner,
				meter: new BudgetMeter(defaultBudget()),
				tree,
				lock: LOCK('v8.2.0')
			})
		).rejects.toMatchObject({ code: 'ExecutionRequired' });
	});
});
