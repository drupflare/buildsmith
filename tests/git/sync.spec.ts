import { diffTrees } from '@drupflare/buildsmith/git';
import { expect, it } from 'vitest';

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
