import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BuildsmithError } from '../../../src/core/errors';
import { gitObjectId } from '../../../src/core/hash';
import { encodePacket, flush, joinPackets } from '../../../src/git/pktline';
import type { ArtifactsBinding } from '../../../src/git/providers';
import { createArtifactsProvider } from '../../../src/git/providers/artifacts';
import { pushGitObjects } from '../../../src/git/push';
import { parseCommitObject, parseTreeObject } from '../../../src/git/trees';
import { harness, json, sha } from './harness';

vi.mock('../../../src/git/push', async (importOriginal) => {
	const real = await importOriginal<typeof import('../../../src/git/push')>();
	return { ...real, pushGitObjects: vi.fn(real.pushGitObjects) };
});

const REMOTE = 'https://artifacts.example.test/git/ns/site.git';
const head = sha('a');
const ROOT = sha('1');
const DIR = sha('2');
const BLOB_A = sha('3');
const BLOB_B = sha('4');
const BLOB_GONE = sha('5');
const BLOB_RUN = sha('6');
const author = { name: 'Dana', email: 'dana@example.test', date: new Date(0) };

const trees: Record<string, { name: string; hash: string; type: string; mode: string }[]> = {
	[ROOT]: [
		{ name: 'a.txt', hash: BLOB_A, type: 'blob', mode: '100644' },
		{ name: 'gone.txt', hash: BLOB_GONE, type: 'blob', mode: '100644' },
		{ name: 'run.sh', hash: BLOB_RUN, type: 'blob', mode: '100755' },
		{ name: 'dir', hash: DIR, type: 'tree', mode: '040000' }
	],
	[DIR]: [{ name: 'b.txt', hash: BLOB_B, type: 'blob', mode: '100644' }]
};

function binding(options: { headId?: string } = {}) {
	const handle = {
		log: vi.fn(async () => [{ hash: options.headId ?? head }]),
		readFile: vi.fn(async () => null),
		info: vi.fn(async () => ({ remote: REMOTE })),
		readCommit: vi.fn(async () => ({ treeHash: ROOT })),
		readTree: vi.fn(async (hash: string) => trees[hash] ?? null),
		[Symbol.dispose]: vi.fn()
	};
	const get = vi.fn(async () => handle);
	return { handle, value: { get } as unknown as ArtifactsBinding };
}

/** The receive-pack discovery and report that a healthy remote sends back. */
function remote(report: string[] = ['unpack ok', 'ok refs/heads/main']) {
	return (call: { url: string; method: string }) => {
		if (call.url.endsWith('/info/refs?service=git-receive-pack'))
			return new Response(
				joinPackets([
					encodePacket(`${head} refs/heads/main\0report-status\n`),
					flush
				]) as BodyInit
			);
		return new Response(
			joinPackets([...report.map((line) => encodePacket(`${line}\n`)), flush]) as BodyInit
		);
	};
}

const request = {
	branch: 'main',
	expectedHead: head,
	message: 'artifacts commit',
	author,
	changes: [
		{ kind: 'write' as const, path: 'dir/c.txt', content: new TextEncoder().encode('C') },
		{ kind: 'delete' as const, path: 'gone.txt' },
		{ kind: 'rename' as const, from: 'a.txt', to: 'dir/moved.txt' },
		{ kind: 'chmod' as const, path: 'run.sh', mode: '100644' as const }
	]
};

async function rejection(promise: Promise<unknown>): Promise<BuildsmithError> {
	const error = await promise.then(
		() => {
			throw new Error('expected a rejection');
		},
		(caught: unknown) => caught
	);
	expect(error).toBeInstanceOf(BuildsmithError);
	return error as BuildsmithError;
}

describe('Artifacts commit provider', () => {
	beforeEach(() => {
		vi.mocked(pushGitObjects).mockClear();
	});

	it('rebuilds the touched trees and pushes the new objects with an old-ref check', async () => {
		const bound = binding();
		const { ctx } = harness(remote());
		const result = await createArtifactsProvider({ repo: 'site', binding: bound.value }).commit(
			request,
			ctx
		);

		const pushed = vi.mocked(pushGitObjects).mock.calls[0]![0];
		expect(pushed).toMatchObject({
			remote: REMOTE,
			ref: 'refs/heads/main',
			expectedHead: head
		});
		const commit = pushed.objects.find((object) => object.type === 'commit')!;
		expect(result.commit).toBe(gitObjectId('commit', commit.data));
		const parsed = parseCommitObject(commit.data);
		expect(parsed.parents).toEqual([head]);
		expect(result.tree).toBe(parsed.tree);

		const rootTree = pushed.objects.find(
			(object) => gitObjectId('tree', object.data) === parsed.tree
		)!;
		const rootEntries = parseTreeObject(rootTree.data);
		expect(rootEntries.map((entry) => [entry.name, entry.mode])).toEqual([
			['dir', '40000'],
			['run.sh', '100644']
		]);
		expect(rootEntries.find((entry) => entry.name === 'run.sh')!.oid).toBe(BLOB_RUN);

		const dir = rootEntries.find((entry) => entry.name === 'dir')!;
		const dirTree = pushed.objects.find(
			(object) => gitObjectId('tree', object.data) === dir.oid
		)!;
		const dirEntries = parseTreeObject(dirTree.data);
		expect(dirEntries.map((entry) => entry.name)).toEqual(['b.txt', 'c.txt', 'moved.txt']);
		expect(dirEntries.find((entry) => entry.name === 'moved.txt')!.oid).toBe(BLOB_A);
		expect(dirEntries.find((entry) => entry.name === 'c.txt')!.oid).toBe(
			gitObjectId('blob', new TextEncoder().encode('C'))
		);
		expect(dirEntries.find((entry) => entry.name === 'b.txt')!.oid).toBe(BLOB_B);
		expect(bound.handle[Symbol.dispose]).toHaveBeenCalled();
	});

	it('refuses before any push when the branch has moved', async () => {
		const bound = binding({ headId: sha('9') });
		const { ctx } = harness(remote());
		const error = await rejection(
			createArtifactsProvider({ repo: 'site', binding: bound.value }).commit(request, ctx)
		);
		expect(error.code).toBe('Conflict');
		expect(pushGitObjects).not.toHaveBeenCalled();
	});

	it('requires an author and a binding that reads trees', async () => {
		const { ctx } = harness(remote());
		const bound = binding();
		const noAuthor = await rejection(
			createArtifactsProvider({ repo: 'site', binding: bound.value }).commit(
				{ ...request, author: undefined },
				ctx
			)
		);
		expect(noAuthor.code).toBe('Unsatisfiable');

		const plain = {
			get: vi.fn(async () => ({
				log: vi.fn(async () => [{ hash: head }]),
				readFile: vi.fn(async () => null),
				info: vi.fn(async () => ({ remote: REMOTE })),
				[Symbol.dispose]: vi.fn()
			}))
		} as unknown as ArtifactsBinding;
		const unsupported = await rejection(
			createArtifactsProvider({ repo: 'site', binding: plain }).commit(request, ctx)
		);
		expect(unsupported.code).toBe('UnsupportedFeature');
		expect(pushGitObjects).not.toHaveBeenCalled();
	});

	it('probes the repository reply for ceilings and refuses an over-limit commit before any request', async () => {
		const bound = binding();
		const { ctx, calls } = harness((call) =>
			call.url.includes('api.cloudflare.com')
				? json({ result: { limits: { maxObjectsPerPush: 2 } } })
				: remote()(call)
		);
		const provider = createArtifactsProvider({
			repo: 'site',
			binding: bound.value,
			accountId: 'a'.repeat(32),
			namespace: 'ns'
		});
		expect(await provider.probeLimits(ctx)).toEqual({
			maxBytes: 64 * 1024 * 1024,
			maxObjects: 2,
			maxFileBytes: 32 * 1024 * 1024,
			source: 'response'
		});
		expect(calls[0]!.url).toBe(
			`https://api.cloudflare.com/client/v4/accounts/${'a'.repeat(32)}/artifacts/namespaces/ns/repos/site`
		);
		const before = calls.length;
		const error = await rejection(provider.commit(request, ctx));
		expect(error.code).toBe('Unsatisfiable');
		expect(error.detail).toMatchObject({ limit: 2 });
		expect(calls).toHaveLength(before);
		expect(pushGitObjects).not.toHaveBeenCalled();
	});

	it('keeps the documented figures when no ceiling is reported', async () => {
		const provider = createArtifactsProvider({ repo: 'site', binding: binding().value });
		const { ctx, calls } = harness(() => json({}));
		expect(await provider.probeLimits(ctx)).toEqual({
			maxBytes: 64 * 1024 * 1024,
			maxFileBytes: 32 * 1024 * 1024,
			maxObjects: 50_000,
			source: 'documented'
		});
		expect(calls).toHaveLength(0);
	});

	it('marks a failed push as an unknown outcome', async () => {
		const bound = binding();
		const { ctx } = harness(remote(['unpack ok', 'ng refs/heads/main stale']));
		const error = await rejection(
			createArtifactsProvider({ repo: 'site', binding: bound.value }).commit(request, ctx)
		);
		expect(error.code).toBe('NetworkFailure');
		expect(error.detail).toEqual({ outcome: 'unknown' });
	});

	it('refuses an unsafe path and a missing file before any push', async () => {
		const bound = binding();
		const { ctx } = harness(remote());
		const provider = createArtifactsProvider({ repo: 'site', binding: bound.value });
		const unsafe = await rejection(
			provider.commit({ ...request, changes: [{ kind: 'delete', path: '.git/HEAD' }] }, ctx)
		);
		expect(unsafe.code).toBe('PolicyDenied');
		const missing = await rejection(
			provider.commit({ ...request, changes: [{ kind: 'delete', path: 'absent.txt' }] }, ctx)
		);
		expect(missing.code).toBe('Unsatisfiable');
		expect(pushGitObjects).not.toHaveBeenCalled();
	});

	it('validates the repository name and the setup', () => {
		expect(() => createArtifactsProvider({ repo: '..', binding: binding().value })).toThrow(
			TypeError
		);
		expect(() => createArtifactsProvider({ repo: 'site' })).toThrow(TypeError);
	});
});
