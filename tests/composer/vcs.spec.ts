import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { vcsRepository } from '../../src/composer/vcs';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { isBuildsmithError } from '../../src/core/errors';
import { encodePacket } from '../../src/git/pktline';
import { createMemoryHost } from '../../src/hosts/memory';
import { hasGit } from '../utils/git';
import { startReceiveServer, type ReceiveServer } from '../utils/receive-server';
import { git } from '../utils/tree-repo';

const remote = 'https://git.example.test/acme/widget.git';

/** How the fake remote misbehaves. Each flag models one kind of server. */
interface Mode {
	/** Ignores the Git-Protocol header, so the server speaks only protocol v0. */
	v0?: boolean;
	/** Refuses the first request for each commit ID, as a server does for an unadvertised ID. */
	refuseWants?: boolean;
	/** Answers every request with a page that is not Git. */
	notGit?: boolean;
	/** Answers every request with 401. */
	unauthorized?: boolean;
}

/** Requests seen by the fake remote: the method of each call, and each commit ID it refused. */
interface Traffic {
	methods: string[];
	refused: string[];
}

/** A fetch that sends each https request to the local server, applying the mode and recording traffic. */
function routeTo(server: ReceiveServer, traffic: Traffic, mode: Mode): typeof fetch {
	const refusedOnce = new Set<string>();
	return (async (input: string | URL | Request, init: RequestInit = {}) => {
		traffic.methods.push(init.method ?? 'GET');
		if (mode.unauthorized) return new Response('no', { status: 401 });
		if (mode.notGit) return new Response('<html>not git</html>');
		const headers = new Headers(init.headers);
		if (mode.v0) headers.delete('git-protocol');
		if (mode.refuseWants && init.body instanceof Uint8Array) {
			const want = /want ([0-9a-f]{40})/.exec(new TextDecoder().decode(init.body));
			if (want && !refusedOnce.has(want[1]!)) {
				refusedOnce.add(want[1]!);
				traffic.refused.push(want[1]!);
				return new Response(encodePacket('ERR upload-pack: not our ref\n'));
			}
		}
		const local = String(input).replace(/^https:\/\/[^/]+/, server.url);
		return globalThis.fetch(local, { ...init, headers });
	}) as typeof fetch;
}

function repo(server: ReceiveServer, mode: Mode = {}) {
	const traffic: Traffic = { methods: [], refused: [] };
	const host = createMemoryHost({ fetch: routeTo(server, traffic, mode) });
	return { host, meter: new BudgetMeter(defaultBudget()), traffic };
}

function thrown(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	return undefined;
}

describe('vcsRepository refusals', () => {
	const meter = () => new BudgetMeter(defaultBudget());
	const host = () => createMemoryHost();

	it('refuses ssh, git, http and credentialed URLs without echoing credentials', () => {
		for (const url of [
			'ssh://git@git.example.test/acme/widget.git',
			'git://git.example.test/acme/widget.git',
			'http://git.example.test/acme/widget.git',
			'https://user:secret@git.example.test/acme/widget.git'
		]) {
			const error = thrown(() => vcsRepository({ url, host: host(), meter: meter() }));
			expect(error).toMatchObject({ code: 'PolicyDenied' });
			expect((error as Error).message).not.toContain('secret');
		}
	});

	it('refuses a remote on a private or local name under the default host policy', () => {
		const error = thrown(() =>
			vcsRepository({
				url: 'https://localhost/acme/widget.git',
				host: host(),
				meter: meter()
			})
		);
		expect(error).toMatchObject({ code: 'PolicyDenied' });
	});

	it('rewrites a git@host:path URL to https', () => {
		const repository = vcsRepository({
			url: 'git@git.example.test:acme/widget.git',
			host: host(),
			meter: meter()
		});
		expect(repository.name).toBe(remote);
	});
});

describe.skipIf(!hasGit)('vcsRepository against a local git server', () => {
	let dir: string;
	let bare: string;
	let server: ReceiveServer;
	const commits: Record<string, string> = {};
	const offered = ['1.x-dev', '1.1.5', '1.0.0', 'dev-main'];

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), 'buildsmith-vcs-'));
		bare = join(dir, 'widget.git');
		const work = join(dir, 'work');
		git(dir, 'init', '-q', '-b', 'main', work);
		const commit = (composer: Record<string, unknown> | null, message: string): string => {
			const path = join(work, 'composer.json');
			if (composer) writeFileSync(path, JSON.stringify(composer));
			else unlinkSync(path);
			writeFileSync(join(work, 'README.md'), `${message}\n`);
			git(work, 'add', '-A');
			git(work, 'commit', '-q', '-m', message);
			return git(work, 'rev-parse', 'HEAD');
		};
		commits.c1 = commit({ name: 'acme/widget' }, 'one');
		git(work, 'tag', 'v1.0.0');
		commits.c2 = commit({ name: 'acme/widget', version: '1.1.5' }, 'two');
		git(work, 'tag', '1.1.0');
		commits.c3 = commit({ name: 'acme/widget' }, 'three');
		git(work, 'branch', '1.x');
		git(work, 'tag', 'release-x');
		git(work, 'checkout', '-q', '-b', 'nojson');
		commits.c4 = commit(null, 'four');
		git(work, 'tag', 'v2.0.0');
		git(work, 'checkout', '-q', 'main');
		git(dir, 'clone', '-q', '--bare', work, bare);
		server = await startReceiveServer(bare);
	});

	afterAll(async () => {
		await server?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it('offers each tag and branch that has a composer.json naming the package, newest first', async () => {
		const { host, meter } = repo(server);
		const found = await vcsRepository({ url: remote, host, meter }).versions('acme/widget');
		expect(found?.map((c) => c.version)).toEqual(offered);
		const byVersion = Object.fromEntries((found ?? []).map((c) => [c.version, c]));
		expect(byVersion['1.0.0']).toMatchObject({
			source: { type: 'git', url: remote, reference: commits.c1 }
		});
		expect(byVersion['1.0.0']?.dist).toBeUndefined();
		expect(byVersion['1.x-dev']?.raw.version_normalized).toBe('1.9999999.9999999.9999999-dev');
	});

	it('resolves null for a package name the default branch does not declare', async () => {
		const { host, meter } = repo(server);
		const repository = vcsRepository({ url: remote, host, meter });
		expect(await repository.versions('acme/other')).toBeNull();
		expect(await repository.versions('acme/widget')).not.toBeNull();
	});

	it('makes no fetches on a second call and shares one read per commit', async () => {
		const { host, meter, traffic } = repo(server);
		const repository = vcsRepository({ url: remote, host, meter });
		await repository.versions('acme/widget');
		// one ls-refs plus one fetch for each of the four commits: c1, c2, c3 (shared by main and 1.x) and c4
		expect(traffic.methods.filter((m) => m === 'POST')).toHaveLength(5);
		const before = traffic.methods.length;
		await repository.versions('acme/widget');
		await repository.versions('acme/other');
		expect(traffic.methods.length).toBe(before);
	});

	it('refuses past maxRefs and names the repository', async () => {
		const { host, meter } = repo(server);
		const repository = vcsRepository({ url: remote, host, meter, maxRefs: 5 });
		const error = await repository.versions('acme/widget').catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'BudgetExhausted')).toBe(true);
		expect((error as Error).message).toContain(remote);
	});

	it('gives a GitHub repository a zip archive and no git source', async () => {
		const { host, meter } = repo(server);
		const github = 'https://github.com/acme/widget.git';
		const found = await vcsRepository({ url: github, host, meter }).versions('acme/widget');
		const tagged = found?.find((c) => c.version === '1.0.0');
		expect(tagged?.dist).toEqual({
			type: 'zip',
			url: `https://api.github.com/repos/acme/widget/zipball/${commits.c1}`
		});
		expect(tagged?.source).toBeUndefined();
	});

	it('reads the same candidates from a server that only speaks protocol v0', async () => {
		const { host, meter, traffic } = repo(server, { v0: true });
		const found = await vcsRepository({ url: remote, host, meter }).versions('acme/widget');
		expect(found?.map((c) => c.version)).toEqual(offered);
		// the v0 listing is one GET; each of the four commits is one POST, with no ls-refs
		expect(traffic.methods.filter((m) => m === 'POST')).toHaveLength(4);
	});

	it('caches by commit over protocol v0', async () => {
		const { host, meter, traffic } = repo(server, { v0: true });
		const repository = vcsRepository({ url: remote, host, meter });
		await repository.versions('acme/widget');
		const before = traffic.methods.length;
		await repository.versions('acme/widget');
		expect(traffic.methods.length).toBe(before);
	});

	it('falls back to the ref name when the remote refuses a commit ID', async () => {
		const { host, meter, traffic } = repo(server, { v0: true, refuseWants: true });
		const found = await vcsRepository({ url: remote, host, meter }).versions('acme/widget');
		expect(found?.map((c) => c.version)).toEqual(offered);
		// each commit is refused once by ID and then fetched by name: four refusals, eight POSTs
		expect(traffic.refused).toHaveLength(4);
		expect(traffic.methods.filter((m) => m === 'POST')).toHaveLength(8);
	});

	it('names the repository in an error from a refused request', async () => {
		const { host, meter } = repo(server, { unauthorized: true });
		const error = await vcsRepository({ url: remote, host, meter })
			.versions('acme/widget')
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'AuthRequired')).toBe(true);
		expect((error as Error).message).toContain(remote);
	});

	it('says what the remote answered when it speaks neither protocol', async () => {
		const { host, meter } = repo(server, { notGit: true });
		const error = await vcsRepository({ url: remote, host, meter })
			.versions('acme/widget')
			.catch((e: unknown) => e);
		expect(isBuildsmithError(error, 'NetworkFailure')).toBe(true);
		const message = (error as Error).message;
		expect(message).toContain(remote);
		expect(message).toContain('neither protocol v2');
		expect(message).toContain('nor v0');
	});
});

describe.skipIf(!hasGit)('vcsRepository with composer.json files that are not quite JSON', () => {
	let dir: string;
	let server: ReceiveServer;

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), 'buildsmith-vcs-loose-'));
		const bare = join(dir, 'loose.git');
		const work = join(dir, 'work');
		git(dir, 'init', '-q', '-b', 'main', work);
		const commit = (text: string, message: string) => {
			writeFileSync(join(work, 'composer.json'), text);
			writeFileSync(join(work, 'README.md'), `${message}\n`);
			git(work, 'add', '-A');
			git(work, 'commit', '-q', '-m', message);
		};
		commit('{"name": "acme/widget"}', 'one');
		git(work, 'tag', 'v1.0.0');
		git(work, 'checkout', '-q', '-b', 'side');
		commit('{\n  "name": "acme/widget",\n  "require": {"php": ">=8.1",}\n}', 'two');
		git(work, 'tag', 'v1.1.0');
		commit('{"name": "acme/widget", "version": }', 'three');
		git(work, 'tag', 'v1.2.0');
		commit('[1, 2]', 'four');
		git(work, 'tag', 'v1.3.0');
		git(work, 'checkout', '-q', 'main');
		git(work, 'branch', '-q', '-D', 'side');
		git(dir, 'clone', '-q', '--bare', work, bare);
		server = await startReceiveServer(bare);
	});

	afterAll(async () => {
		await server?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it('repairs a trailing comma and keeps the ref, and skips the refs it cannot read', async () => {
		const { host, meter } = repo(server);
		const repository = vcsRepository({ url: remote, host, meter });
		expect(repository.warnings).toEqual([]);
		const found = await repository.versions('acme/widget');
		expect(found?.map((c) => c.version)).toEqual(['1.1.0', '1.0.0', 'dev-main']);
		const warnings = [...repository.warnings].sort((a, b) => (a.ref < b.ref ? -1 : 1));
		expect(warnings).toEqual([
			{
				url: remote,
				ref: 'refs/tags/v1.1.0',
				reason: 'line 3: removed a trailing comma before }',
				action: 'repaired'
			},
			{
				url: remote,
				ref: 'refs/tags/v1.2.0',
				reason: expect.stringContaining('is not valid JSON even after repair'),
				action: 'skipped'
			},
			{
				url: remote,
				ref: 'refs/tags/v1.3.0',
				reason: expect.stringContaining('is not a JSON object'),
				action: 'skipped'
			}
		]);
	});
});
