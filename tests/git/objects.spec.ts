import { createGitBlob, createGitCommit, createGitTree } from '@drupflare/buildsmith/git';
import { describe, expect, it } from 'vitest';

describe('Git object construction', () => {
	it('creates the canonical blob for text and bytes', async () => {
		const text = await createGitBlob('hello\n');
		expect(text.id).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
		expect(await createGitBlob(new TextEncoder().encode('hello\n'))).toEqual(text);
	});

	it('sorts tree entries and refuses duplicate or unsafe paths', async () => {
		const blob = await createGitBlob('hello\n');
		const entry = { name: 'hello.txt', mode: '100644' as const, id: blob.id };
		const a = await createGitTree([entry, { name: 'src', mode: '40000', id: 'a'.repeat(40) }]);
		const b = await createGitTree([{ name: 'src', mode: '40000', id: 'a'.repeat(40) }, entry]);
		expect(a).toEqual(b);
		await expect(createGitTree([entry, entry])).rejects.toThrow(TypeError);
		await expect(createGitTree([{ ...entry, name: '../x' }])).rejects.toThrow(TypeError);
	});

	it('creates a canonical commit without inventing identities', async () => {
		const identity = { name: 'A', email: 'a@example.com', timestamp: 1, timezone: '+0000' };
		const commit = await createGitCommit(
			'b'.repeat(40),
			'a'.repeat(40),
			identity,
			identity,
			'message\n'
		);
		expect(commit.id).toBe('5d2647b577edcac1b896696f5a30e72d32c52cda');
		await expect(
			createGitCommit(
				'b'.repeat(40),
				'a'.repeat(40),
				{ ...identity, name: 'A\nB' },
				identity,
				'message'
			)
		).rejects.toThrow(TypeError);
	});
});
