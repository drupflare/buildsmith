import { describe, expect, it, vi } from 'vitest';
import { BuildsmithError } from '../../../src/core/errors';
import type { CommitRequest, CommitResult } from '../../../src/git/changes';
import { encodePacket, flush, joinPackets } from '../../../src/git/pktline';
import { createGenericProvider, type CommitChanges } from '../../../src/git/providers/generic';
import { harness, sha } from './harness';

const remote = 'https://git.example.test/acme/site.git';
const head = sha('a');
const request: CommitRequest = {
	branch: 'main',
	expectedHead: head,
	message: 'via injected commit',
	changes: [{ kind: 'delete', path: 'old.txt' }]
};

function advertisement(branch: string, id: string) {
	return joinPackets([
		encodePacket('# service=git-receive-pack\n'),
		flush,
		encodePacket(`${id} refs/heads/${branch}\0report-status\n`),
		flush
	]);
}

describe('generic commit provider', () => {
	it('reads the branch head from the receive-pack advertisement', async () => {
		const { ctx, calls } = harness(() => new Response(advertisement('main', head) as BodyInit));
		const provider = createGenericProvider({ remote, commitChanges: vi.fn() as CommitChanges });
		expect(await provider.head('main', ctx)).toBe(head);
		expect(calls[0]!.url).toBe(`${remote}/info/refs?service=git-receive-pack`);
	});

	it('reports a branch the remote does not have as Unsatisfiable', async () => {
		const { ctx } = harness(() => new Response(advertisement('dev', head) as BodyInit));
		const provider = createGenericProvider({ remote, commitChanges: vi.fn() as CommitChanges });
		const error = await provider.head('main', ctx).then(
			() => null,
			(caught: unknown) => caught
		);
		expect(error).toBeInstanceOf(BuildsmithError);
		expect((error as BuildsmithError).code).toBe('Unsatisfiable');
	});

	it('hands the request to the injected commit function with the bare remote', async () => {
		const result: CommitResult = { commit: sha('b'), tree: sha('c'), commits: [sha('b')] };
		const commitChanges = vi.fn(async () => result) as unknown as CommitChanges &
			ReturnType<typeof vi.fn>;
		const { ctx } = harness(() => new Response(null));
		const provider = createGenericProvider({ remote: `${remote}/`, commitChanges });
		expect(await provider.commit(request, ctx)).toEqual(result);
		expect(commitChanges).toHaveBeenCalledWith(remote, request, ctx);
	});

	it('refuses a remote the host policy denies before the commit function runs', async () => {
		const commitChanges = vi.fn() as unknown as CommitChanges;
		const { ctx } = harness(() => new Response(null), { allowRemote: () => false });
		const provider = createGenericProvider({ remote, commitChanges });
		const error = await provider.commit(request, ctx).then(
			() => null,
			(caught: unknown) => caught
		);
		expect((error as BuildsmithError).code).toBe('PolicyDenied');
		expect(commitChanges).not.toHaveBeenCalled();
	});

	it('refuses an unsafe path before the commit function runs', async () => {
		const commitChanges = vi.fn() as unknown as CommitChanges;
		const { ctx } = harness(() => new Response(null));
		const provider = createGenericProvider({ remote, commitChanges });
		const error = await provider
			.commit({ ...request, changes: [{ kind: 'delete', path: '.git/config' }] }, ctx)
			.then(
				() => null,
				(caught: unknown) => caught
			);
		expect((error as BuildsmithError).code).toBe('PolicyDenied');
		expect(commitChanges).not.toHaveBeenCalled();
	});

	it('requires an https remote with no credentials, query, or fragment', () => {
		const commitChanges = vi.fn() as unknown as CommitChanges;
		expect(() =>
			createGenericProvider({ remote: 'http://git.example.test/a.git', commitChanges })
		).toThrow(TypeError);
		expect(() =>
			createGenericProvider({
				remote: 'https://user:pw@git.example.test/a.git',
				commitChanges
			})
		).toThrow(TypeError);
		expect(() =>
			createGenericProvider({ remote: 'https://git.example.test/a.git?x=1', commitChanges })
		).toThrow(TypeError);
	});
});
