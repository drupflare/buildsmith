/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodePacket, flush, joinPackets } from '../../src/git/pktline';

/** Whether a git binary is on the PATH. Specs that drive real git skip when it is not. */
export const hasGit = spawnSync('git', ['--version']).status === 0;

const identity = {
	GIT_AUTHOR_NAME: 'test',
	GIT_AUTHOR_EMAIL: 'test@example.test',
	GIT_COMMITTER_NAME: 'test',
	GIT_COMMITTER_EMAIL: 'test@example.test',
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1'
};

function git(
	args: string[],
	options: {
		cwd?: string;
		env?: Record<string, string>;
		input?: Uint8Array;
		/** Return stdout when git exits non-zero but printed a body; upload-pack refusals arrive that way. */
		answersRefusal?: boolean;
	} = {}
): Buffer {
	const result = spawnSync('git', args, {
		cwd: options.cwd,
		env: { ...process.env, ...identity, ...options.env },
		input: options.input
	});
	if (result.status !== 0 && !(options.answersRefusal && result.stdout.length > 0))
		throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
	return result.stdout;
}

/** A temp repository: two commits on main, a lightweight tag on the first, an annotated tag on the second. */
export interface TestRepo {
	dir: string;
	first: string;
	head: string;
	cleanup(): void;
}

/** Creates a {@link TestRepo} in the OS temp directory. Call `cleanup` when the spec ends. */
export function makeRepo(): TestRepo {
	const dir = mkdtempSync(join(tmpdir(), 'buildsmith-git-'));
	const revParse = (rev: string) => git(['rev-parse', rev], { cwd: dir }).toString().trim();
	git(['init', '-q', '-b', 'main', dir]);
	writeFileSync(join(dir, 'a.txt'), 'one\n');
	git(['add', '.'], { cwd: dir });
	git(['commit', '-q', '-m', 'one'], { cwd: dir });
	const first = revParse('HEAD');
	writeFileSync(join(dir, 'a.txt'), 'two\n');
	git(['commit', '-q', '-am', 'two'], { cwd: dir });
	git(['tag', 'v0.9.0', first], { cwd: dir });
	git(['tag', '-a', 'v1.0.0', '-m', 'release'], { cwd: dir });
	return {
		dir,
		first,
		head: revParse('HEAD'),
		cleanup: () => rmSync(dir, { recursive: true, force: true })
	};
}

function protocolEnv(version: 0 | 2): Record<string, string> {
	return version === 2 ? { GIT_PROTOCOL: 'version=2' } : {};
}

/** What `git upload-pack --advertise-refs` prints for a protocol version. */
export function advertise(dir: string, version: 0 | 2): Uint8Array {
	return new Uint8Array(
		git(['upload-pack', '--advertise-refs', dir], { env: protocolEnv(version) })
	);
}

/** An advertisement as smart HTTP serves it: the v0 `# service=` banner comes first. */
export function smartAdvertisement(dir: string, version: 0 | 2): Uint8Array {
	const body = advertise(dir, version);
	if (version === 2) return body;
	return joinPackets([encodePacket('# service=git-upload-pack\n'), flush, body]);
}

/** Sends one request body to `git upload-pack --stateless-rpc` and returns the response. */
export function serve(dir: string, body: Uint8Array, version: 0 | 2): Uint8Array {
	return new Uint8Array(
		git(['upload-pack', '--stateless-rpc', dir], {
			env: protocolEnv(version),
			input: body,
			answersRefusal: true
		})
	);
}

/** A stream that delivers the given chunks and then closes. */
export function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		}
	});
}

/** Reads a stream to the end and returns its bytes. */
export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	return joinPackets(chunks);
}
