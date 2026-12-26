import { describe, expect, it } from 'vitest';
import type { TreeEntry } from '../../src/core/types';
import { createMemoryBlobStore, putBytes } from '../../src/storage/cas';
import {
	compareTrees,
	diffEntry,
	lineCounts,
	mergeText,
	revisionOf
} from '../../src/storage/compare';

const blobs = createMemoryBlobStore();
const file = async (
	path: string,
	content: string | Uint8Array,
	mode: TreeEntry['mode'] = '100644'
): Promise<TreeEntry> => {
	const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
	return { path, mode, size: bytes.byteLength, digest: await putBytes(blobs, bytes) };
};

describe('comparing trees', () => {
	it('lists what to send and what to delete, without moving unchanged files', async () => {
		const before = [await file('a', '1'), await file('b', '2'), await file('c', '3')];
		const after = [
			await file('a', '1'),
			await file('b', 'two'),
			await file('d', '4'),
			await file('sites/default/files/up', 'x')
		];
		const plan = compareTrees(before, after, {
			include: (path) => !path.startsWith('sites/default/files/')
		});
		expect(plan.added.map((e) => e.path)).toEqual(['d']);
		expect(plan.changed.map((c) => c.after.path)).toEqual(['b']);
		expect(plan.removed.map((e) => e.path)).toEqual(['c']);
		expect(plan.unchanged).toBe(1);
	});

	it('counts a mode change as a change', async () => {
		const plan = compareTrees([await file('a', '1')], [await file('a', '1', '100755')]);
		expect(plan.changed).toHaveLength(1);
	});

	it('diffs text, and gives no diff for bytes or for files too long to compare', async () => {
		const diff = async (a: string | Uint8Array, b: string | Uint8Array) =>
			diffEntry({ before: await file('f', a), after: await file('f', b) }, blobs);
		expect(await diff('one\ntwo', 'one\nthree')).not.toBeNull();
		expect(await diff(new Uint8Array([0, 1]), 'text')).toBeNull();
		expect(await diff('x\n'.repeat(3000), 'y\n'.repeat(3000))).toBeNull();
	});

	it('takes bare paths and hashes, and names both sides', async () => {
		const live = [{ path: 'a', digest: '11' }];
		const plan = compareTrees(live, [{ path: 'a', digest: '22', text: 'x\ny' }]);
		expect(plan.baseRevision).toBe(revisionOf(live));
		expect(plan.revision).not.toBe(plan.baseRevision);
		const diff = await diffEntry(
			{ before: { path: 'a', text: 'x' }, after: plan.changed[0]!.after },
			blobs
		);
		expect(lineCounts(diff!)).toEqual({ added: 1, removed: 0 });
	});

	it('merges both sides of a change', () => {
		expect(mergeText('a\nb\nc', 'A\nb\nc', 'a\nb\nC')).toEqual({
			text: 'A\nb\nC',
			conflict: false
		});
	});
});
