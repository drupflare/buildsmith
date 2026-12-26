import {
	backoffMs,
	clampInterval,
	detectConflicts,
	diffTrees,
	duePolls
} from '@drupflare/buildsmith/git';
import { describe, expect, it } from 'vitest';

it('compares remote-owned snapshots without changing either', () => {
	const before = new Map([
		['same', '1'],
		['changed', '1'],
		['gone', '1']
	]);
	const after = new Map([
		['same', '1'],
		['changed', '2'],
		['new', '3']
	]);
	expect(diffTrees(before, after)).toEqual([
		{ path: 'changed', kind: 'modified' },
		{ path: 'gone', kind: 'removed' },
		{ path: 'new', kind: 'added' },
		{ path: 'same', kind: 'unchanged' }
	]);
	expect(before.size).toBe(3);
});

describe('clampInterval', () => {
	it('turns a non-positive or non-finite interval into polling off', () => {
		expect(clampInterval(0)).toBe(0);
		expect(clampInterval(-3)).toBe(0);
		expect(clampInterval(Number.NaN)).toBe(0);
		expect(clampInterval(Number.POSITIVE_INFINITY)).toBe(0);
	});

	it('raises an interval below five minutes and floors a fractional one', () => {
		expect(clampInterval(2)).toBe(5);
		expect(clampInterval(60.9)).toBe(60);
	});
});

describe('duePolls', () => {
	const states = [
		{ id: 'due', intervalMinutes: 5, lastCheckedMs: 0, backoffUntilMs: 0 },
		{ id: 'off', intervalMinutes: 0, lastCheckedMs: 0, backoffUntilMs: 0 },
		{ id: 'backed-off', intervalMinutes: 5, lastCheckedMs: 0, backoffUntilMs: 900_000 },
		{ id: 'recent', intervalMinutes: 5, lastCheckedMs: 590_000, backoffUntilMs: 0 },
		{ id: 'older', intervalMinutes: 5, lastCheckedMs: 100, backoffUntilMs: 0 }
	];

	it('returns due remotes oldest first, skipping off, backed-off and recent ones', () => {
		expect(duePolls(states, 600_000)).toEqual(['due', 'older']);
	});

	it('caps the batch at the limit', () => {
		expect(duePolls(states, 600_000, 1)).toEqual(['due']);
	});
});

describe('backoffMs', () => {
	it('doubles from one minute and stops at an hour', () => {
		expect(backoffMs(1)).toBe(60_000);
		expect(backoffMs(2)).toBe(120_000);
		expect(backoffMs(3)).toBe(240_000);
		expect(backoffMs(50)).toBe(3_600_000);
	});

	it('honours Retry-After in seconds, capped at an hour', () => {
		expect(backoffMs(1, 10)).toBe(10_000);
		expect(backoffMs(1, 99_999)).toBe(3_600_000);
	});

	it('falls back to the schedule when Retry-After is absent or zero', () => {
		expect(backoffMs(2, null)).toBe(120_000);
		expect(backoffMs(1, 0)).toBe(60_000);
	});
});

describe('detectConflicts', () => {
	it('reports only paths another claimant already owns', () => {
		const owners = new Map([
			['a', 'fork'],
			['b', 'me']
		]);
		expect(detectConflicts(['a', 'b', 'c'], owners, 'me')).toEqual([
			{ path: 'a', owner: 'fork', claimant: 'me' }
		]);
	});
});
