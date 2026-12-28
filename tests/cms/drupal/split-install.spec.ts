import { describe, expect, it } from 'vitest';
import {
	splitInstall,
	type SplitLane,
	type SplitPrimary
} from '../../../src/cms/drupal/split/install';
import { BuildsmithError } from '../../../src/core/errors';
import type { LaneWrites } from '../../../src/db/forward';

const order = { first: [['hooked']], waves: [[['a'], ['b'], ['c']], [['d']]] };

// the writes of a fake lane are just the modules it was given
const lane = (jobs: number[], fail?: string): SplitLane => ({
	async install({ modules, lane: id }) {
		jobs.push(id);
		if (modules[0] === fail) {
			return {
				ok: false,
				error: { code: 'BudgetExhausted', message: 'out', retrySafe: false }
			};
		}
		return { ok: true, writes: modules as unknown as LaneWrites };
	}
});

const primary = (log: string[], conflictOn?: string): SplitPrimary => ({
	async install(modules) {
		log.push(`install ${modules.join()}`);
	},
	async apply(writes) {
		const name = (writes as unknown as string[]).join();
		if (name === conflictOn) throw new BuildsmithError('Conflict', `row of ${name}`);
		log.push(`apply ${name}`);
	},
	async settle() {
		log.push('settle');
	}
});

describe('splitInstall', () => {
	it('forwards a wide wave, applies in batch order, and settles after each wave', async () => {
		const log: string[] = [];
		const jobs: number[] = [];
		const report = await splitInstall({
			order,
			primary: primary(log),
			lanes: [lane(jobs), lane(jobs)]
		});
		expect(log).toEqual([
			'install hooked',
			'settle',
			'apply a',
			'apply b',
			'apply c',
			'settle',
			'install d',
			'settle'
		]);
		expect(new Set(jobs).size).toBe(3);
		expect(report).toEqual({ forwarded: 3, rerun: [], repaired: [], failed: [] });
	});

	it('installs a batch on the primary when its lane fails or its writes conflict', async () => {
		const log: string[] = [];
		const report = await splitInstall({
			order,
			primary: primary(log, 'b'),
			lanes: [lane([], 'a')]
		});
		expect(log.slice(2, 6)).toEqual(['install a', 'install b', 'apply c', 'settle']);
		expect(report.forwarded).toBe(1);
		expect(report.rerun).toEqual([
			{ modules: ['a'], why: 'out' },
			{ modules: ['b'], why: 'row of b' }
		]);
	});

	it('installs everything on the primary with no lanes', async () => {
		const log: string[] = [];
		await splitInstall({ order, primary: primary(log), lanes: [] });
		expect(log.filter((line) => line.startsWith('install'))).toEqual([
			'install hooked',
			'install a',
			'install b',
			'install c',
			'install d'
		]);
	});
});

describe('splitInstall repair', () => {
	// a primary whose installed list rolls back, and whose install fails while `breaks` says so
	const site = (breaks: (modules: string[]) => boolean) => {
		const installed: string[] = [];
		const own: SplitPrimary = {
			async install(modules) {
				installed.push(...modules);
				if (breaks(modules)) throw new Error(`cannot install ${modules.join()}`);
			},
			async checkpoint() {
				const size = installed.length;
				return async () => void installed.splice(size);
			},
			async apply() {},
			async settle() {}
		};
		return { installed, own };
	};
	const one = { first: [['a', 'b', 'c', 'd']], waves: [] };

	it('rolls a failed batch back and installs it in halves', async () => {
		const { installed, own } = site((modules) => modules.length > 2);

		const report = await splitInstall({ order: one, primary: own, lanes: [] });

		expect(installed).toEqual(['a', 'b', 'c', 'd']);
		expect(report.repaired).toEqual([
			{ modules: ['a', 'b', 'c', 'd'], why: 'cannot install a,b,c,d' }
		]);
		expect(report.failed).toEqual([]);
	});

	it('leaves out a module that fails twice on its own and installs the rest', async () => {
		let tries = 0;
		const { installed, own } = site((modules) => {
			const hit = modules.includes('c');
			if (hit && modules.length === 1) tries++;
			return hit;
		});

		const report = await splitInstall({ order: one, primary: own, lanes: [] });

		expect(installed).toEqual(['a', 'b', 'd']);
		expect(tries).toBe(2);
		expect(report.failed).toEqual([{ module: 'c', why: 'cannot install c' }]);
	});

	it('keeps a module whose failure does not repeat', async () => {
		let calls = 0;
		const { installed, own } = site(() => calls++ === 0);

		const report = await splitInstall({
			order: { first: [['a']], waves: [] },
			primary: own,
			lanes: []
		});

		expect(installed).toEqual(['a']);
		expect(report.failed).toEqual([]);
	});

	it('stops with the batch named when the primary cannot roll back', async () => {
		const { own } = site(() => true);
		delete own.checkpoint;

		await expect(splitInstall({ order: one, primary: own, lanes: [] })).rejects.toMatchObject({
			code: 'Unsatisfiable',
			message: 'a, b, c, d did not install: cannot install a,b,c,d'
		});
	});

	it('settles again when settling fails once', async () => {
		let calls = 0;
		const { own } = site(() => false);
		own.settle = async () => {
			if (calls++ === 0) throw new Error('reset');
		};

		await splitInstall({ order: one, primary: own, lanes: [] });

		expect(calls).toBe(2);
	});
});
