import { assertNoGitEntry } from '../../composer/install';
import { BudgetMeter } from '../../core/budget';
import { BuildsmithError, isBuildsmithError } from '../../core/errors';
import type { TreeEntry, UnpackJob } from '../../core/types';
import { fetchTree } from '../../git/fetch';
import { createMemoryBlobStore, readBytes } from '../../storage/cas';
import { assertSafePath } from '../../storage/manifest';
import { workerBudget } from './budget';
import type { UnpackBatch, UnpackSend } from './unpack';

const ZIPBALL = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/zipball\/([0-9a-f]{40})$/;
const BATCH_BYTES = 2 * 1024 * 1024;
const ATTEMPTS = 3;
const decoder = new TextDecoder();

/** The error text that tells the coordinator to run the package on the zip route. */
export const ZIP_ROUTE = 'route:zip';

/** The repository and commit behind a GitHub zipball URL, or undefined for any other URL. */
export function gitRouteOf(url: string): { remote: string; commit: string } | undefined {
	const match = ZIPBALL.exec(url);
	if (!match) return undefined;
	return { remote: `https://github.com/${match[1]}/${match[2]}.git`, commit: match[3]! };
}

/** The result of one git shard, in the shape the zip route reports. */
export interface GitShardSummary {
	digest: string;
	files: number;
	bytes: number;
	batches: number;
	attempts: number;
	fetchMs: number;
	unpackMs: number;
	sendMs: number;
	storeMs: number;
}

/** Options for {@link unpackGitShard}. */
export interface GitShardOptions {
	job: UnpackJob & { scope: string };
	shard: number;
	shards: number;
	send: UnpackSend;
	fetch: typeof fetch;
	allowRemote: (url: URL) => boolean;
}

interface Rule {
	base: string;
	slash: boolean;
	test: RegExp;
}

const fallback = (reason: string) =>
	new BuildsmithError('Unsatisfiable', `${ZIP_ROUTE}: ${reason}`, {
		stage: 'extract',
		remedy: 'the zip route handles this package'
	});

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** A gitattributes pattern as a regular expression. Character classes are not translated. */
function globOf(pattern: string): RegExp {
	if (/[[\\]/.test(pattern)) throw fallback(`pattern ${pattern} has a character class`);
	let re = '';
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i]!;
		if (c === '*' && pattern[i + 1] === '*' && pattern[i + 2] === '/') {
			re += '(?:.*/)?';
			i += 2;
		} else if (c === '*' && pattern[i + 1] === '*') {
			re += '.*';
			i += 1;
		} else if (c === '*') re += '[^/]*';
		else if (c === '?') re += '[^/]';
		else re += c.replace(/[.+^${}()|]/g, '\\$&');
	}
	return new RegExp(`^${re}$`);
}

/**
 * The `export-ignore` rules of one `.gitattributes` file. Any other attribute, including
 * `export-subst`, changes archive content or is not handled here, so it throws the fallback.
 */
function rulesOf(path: string, text: string): Rule[] {
	const base = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
	const rules: Rule[] = [];
	for (const raw of text.split('\n')) {
		const line = raw.trim();
		if (line === '' || line.startsWith('#')) continue;
		const [pattern, ...attrs] = line.split(/\s+/);
		if (pattern!.startsWith('[')) throw fallback(`${path} defines a macro`);
		for (const attr of attrs) {
			if (attr !== 'export-ignore') throw fallback(`${path} sets ${attr}`);
		}
		if (attrs.length === 0) continue;
		rules.push({
			base,
			slash: pattern!.replace(/^\//, '').includes('/'),
			test: globOf(pattern!.replace(/^\//, ''))
		});
	}
	return rules;
}

/** Whether git archive leaves `path` out: an export-ignore rule names it or one of its directories. */
function excludes(path: string, rules: readonly Rule[]): boolean {
	const parts = path.split('/');
	for (let i = 1; i <= parts.length; i++) {
		const dir = parts.slice(0, i).join('/');
		for (const rule of rules) {
			if (rule.base && !dir.startsWith(`${rule.base}/`)) continue;
			const rel = rule.base ? dir.slice(rule.base.length + 1) : dir;
			if (rule.test.test(rule.slash ? rel : nameOf(dir))) return true;
		}
	}
	return false;
}

/**
 * One shard of a package fetched over git instead of the zip. The shard fetches the commit and its
 * trees, then only its share of the blobs, plus every `.gitattributes`, which shard 0 sends. It
 * applies `export-ignore`, drops the excluded files, and sends the rest in batches with the same
 * entries the zip route would produce. A package with another attribute, or a gitlink, throws
 * {@link ZIP_ROUTE}, and the coordinator runs it on the zip route. Each shard digests a commit, so
 * the package digest is `sha1:` plus the commit ID.
 */
export async function unpackGitShard(options: GitShardOptions): Promise<GitShardSummary> {
	const { job, shard, shards, send, fetch, allowRemote } = options;
	const route = gitRouteOf(job.url);
	if (!route) throw fallback(`${job.url} is not a GitHub zipball`);

	const started = Date.now();
	const blobs = createMemoryBlobStore();
	const meter = new BudgetMeter(workerBudget);
	let attempts = 0;
	const tree = await (async () => {
		for (;;) {
			attempts++;
			try {
				return await fetchTree({
					remote: route.remote,
					ref: route.commit,
					host: { fetch, blobs, credentials: { lease: async () => null } },
					meter,
					allowRemote,
					version: 2,
					blobShare: {
						index: shard,
						shards,
						always: (path) => nameOf(path) === '.gitattributes'
					}
				});
			} catch (error) {
				if (isBuildsmithError(error, 'UnsupportedFeature')) throw fallback(error.message);
				if (attempts >= ATTEMPTS || !isBuildsmithError(error, 'NetworkFailure'))
					throw error;
			}
		}
	})();
	const fetchMs = Date.now() - started;

	const entries = tree.manifest.entries;
	if (entries.some((entry) => entry.mode === '160000')) throw fallback('the tree has a gitlink');
	const rules: Rule[] = [];
	for (const entry of entries) {
		if (nameOf(entry.path) !== '.gitattributes' || !entry.digest) continue;
		const text = await readBytes(blobs, entry.digest);
		rules.push(...rulesOf(entry.path, decoder.decode(text ?? new Uint8Array())));
	}

	const unpackStarted = Date.now();
	let batch: UnpackBatch['files'] = [];
	let size = 0;
	let files = 0;
	let bytes = 0;
	let batches = 0;
	let sendMs = 0;
	let storeMs = 0;
	const flush = async () => {
		if (batch.length === 0) return;
		const sent = Date.now();
		storeMs += await send({ scope: job.scope, archive: job.name, files: batch });
		sendMs += Date.now() - sent;
		batches++;
		batch = [];
		size = 0;
	};
	const add = async (entry: TreeEntry, content?: Uint8Array) => {
		const cost = (content?.byteLength ?? 0) + JSON.stringify(entry).length;
		if (size + cost > BATCH_BYTES) await flush();
		batch.push(content ? { entry, bytes: content } : { entry });
		size += cost;
		files++;
	};

	for (const entry of entries) {
		if (excludes(entry.path, rules)) continue;
		if (nameOf(entry.path) === '.gitattributes' && shard !== 0) continue;
		assertNoGitEntry(job.name, entry.path);
		const path = `${job.dir}/${entry.path}`;
		assertSafePath(path);
		if (entry.mode === '120000') {
			if (entry.target === undefined || entry.target === '' || entry.target.includes('\0')) {
				throw new BuildsmithError('PolicyDenied', `invalid link target for ${path}`);
			}
			await add({ path, mode: '120000', size: entry.size, target: entry.target });
			continue;
		}
		const content = entry.digest ? await readBytes(blobs, entry.digest) : undefined;
		if (!content) throw new BuildsmithError('Unsatisfiable', `${path} is not in the share`);
		await add(
			{ path, mode: entry.mode, size: content.byteLength, digest: entry.digest },
			content
		);
		bytes += content.byteLength;
	}
	await flush();
	return {
		digest: `sha1:${route.commit}`,
		files,
		bytes,
		batches,
		attempts,
		fetchMs,
		unpackMs: Date.now() - unpackStarted,
		sendMs,
		storeMs
	};
}
