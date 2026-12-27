import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { BudgetMeter, defaultBudget } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Host, Policy, Target } from '../../core/types';
import { fetchTree } from '../../git/fetch';
import { installNpmLock } from '../../npm/install';
import { parseBunLock } from '../../npm/lock-bun';
import { patchedDependenciesOf } from '../../patches/package-manager';
import type { PatchPackageFile } from '../../patches/patch-package';
import { restoreInterpreter } from './interp/restore';
import { readTree, writeTree } from './tree-dir';

/** The inputs a bare ref can name. Each is a repository under github.com/drupflare. */
export const DEFAULT_INPUTS = ['worker', 'drupflare', 'rom', 'stream-http'] as const;
export type SourceInput = (typeof DEFAULT_INPUTS)[number];

/** A local directory, or a commit that a git remote names. */
export type SourceSpec =
	{ kind: 'dir'; path: string } | { kind: 'git'; remote: string; ref: string };

/** Whether a spec names a local directory. A bare name that exists on disk is a directory too. */
export function isDirSpec(spec: string): boolean {
	if (/^(\/|~|\.\.?(\/|$))/.test(spec)) return true;
	return !spec.includes('#') && existsSync(spec) && statSync(spec).isDirectory();
}

/**
 * Reads a source spec: a directory, `owner/name#ref`, `https://host/repo(.git)#ref`, or a bare ref
 * on the default repository of `input`. A ref is a branch, a tag (lightweight or annotated), a full
 * or short commit ID.
 *
 * @throws {BuildsmithError} `Unsatisfiable` for a bare ref with no input, an empty ref, or a name
 *   that is neither a repository nor a directory.
 */
export function parseSourceSpec(spec: string, input?: SourceInput): SourceSpec {
	if (isDirSpec(spec)) return { kind: 'dir', path: resolve(spec) };
	const hash = spec.indexOf('#');
	if (hash === -1) {
		if (input === undefined) {
			throw new BuildsmithError('Unsatisfiable', `${spec} is neither a directory nor a ref`, {
				stage: 'resolve',
				remedy: 'pass owner/name#ref, a repository URL with #ref, or a directory'
			});
		}
		return { kind: 'git', remote: `https://github.com/drupflare/${input}`, ref: spec };
	}
	const repo = spec.slice(0, hash);
	const ref = spec.slice(hash + 1);
	if (ref === '') {
		throw new BuildsmithError('Unsatisfiable', `${spec} names no ref after #`, {
			stage: 'resolve',
			remedy: 'add a branch, tag or commit after #'
		});
	}
	if (repo.startsWith('https://')) return { kind: 'git', remote: repo, ref };
	if (/^[\w.-]+\/[\w.-]+$/.test(repo)) {
		return { kind: 'git', remote: `https://github.com/${repo}`, ref };
	}
	throw new BuildsmithError('Unsatisfiable', `cannot read ${repo} as a repository`, {
		stage: 'resolve',
		remedy: 'use owner/name or an https URL before #'
	});
}

/** Options for {@link checkoutSource}. */
export interface CheckoutOptions {
	/** Checkouts land in `<cache>/checkouts/<commit>`. */
	cache: string;
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	/** The input a bare ref names. */
	input?: SourceInput;
	/** Added to the commit in the cache key, for a checkout that depends on what it was given. */
	suffix?: string;
	/** Runs on the written tree before it is published to the cache. */
	hydrate?: (dir: string) => Promise<void>;
	log?: (line: string) => void;
	/** @internal replaces the git fetch in tests. */
	fetchTree?: typeof fetchTree;
}

/** A source on disk. */
export interface Checkout {
	dir: string;
	/** The commit a git spec resolved to. */
	commit?: string;
	/** True when the directory was already cached, or the spec was a local directory. */
	reused: boolean;
}

/**
 * Resolves a spec to a directory. A local directory is returned as it is. A git spec is fetched
 * with `fetchTree`, written, hydrated and published under `<cache>/checkouts/<commit>`, so a later
 * spec that resolves to the same commit reuses the directory. The directory appears only once it is
 * complete.
 *
 * @throws {BuildsmithError} for a spec that does not parse, a directory that does not exist, and
 *   anything `fetchTree` or `hydrate` throws.
 */
export async function checkoutSource(spec: string, options: CheckoutOptions): Promise<Checkout> {
	const source = parseSourceSpec(spec, options.input);
	if (source.kind === 'dir') {
		if (!existsSync(source.path) || !statSync(source.path).isDirectory()) {
			throw new BuildsmithError('Unsatisfiable', `${source.path} is not a directory`, {
				stage: 'resolve',
				remedy: 'pass an existing checkout'
			});
		}
		return { dir: source.path, reused: true };
	}
	const log = options.log ?? (() => {});
	const meter = new BudgetMeter(defaultBudget('latency'));
	const started = Date.now();
	const fetched = await (options.fetchTree ?? fetchTree)({
		remote: source.remote,
		ref: source.ref,
		host: options.host,
		meter
	});
	log(`${spec}: ${fetched.commit} fetched in ${seconds(started)} s`);
	const key = options.suffix ? `${fetched.commit}-${options.suffix}` : fetched.commit;
	const dir = join(options.cache, 'checkouts', key);
	if (existsSync(dir)) return { dir, commit: fetched.commit, reused: true };

	const partial = `${dir}.partial-${randomUUID()}`;
	try {
		const wrote = Date.now();
		await mkdir(partial, { recursive: true });
		await writeTree(fetched.manifest, partial, options.host);
		log(`${spec}: written in ${seconds(wrote)} s`);
		if (options.hydrate) {
			const hydrated = Date.now();
			await options.hydrate(partial);
			log(`${spec}: hydrated in ${seconds(hydrated)} s`);
		}
		await mkdir(dirname(dir), { recursive: true });
		await rename(partial, dir);
	} catch (error) {
		await rm(partial, { recursive: true, force: true });
		throw error;
	}
	return { dir, commit: fetched.commit, reused: false };
}

/** Options for {@link hydrateWorker}. */
export interface HydrateOptions {
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	/** npm package name to the directory whose files replace the one the lock installs. */
	overrides?: Readonly<Record<string, string>>;
	log?: (line: string) => void;
}

/**
 * Fills in what a git checkout of the worker lacks, from the files it does carry: the interpreter
 * named by `interp.lock.json` (fetched from the CDN and checked against the pin), `node_modules`
 * replayed from `bun.lock`, and each override package. The Drupal tree is not part of this step.
 */
export async function hydrateWorker(dir: string, options: HydrateOptions): Promise<void> {
	const log = options.log ?? (() => {});
	const modules = Date.now();
	await hydrateNodeModules(dir, options.host);
	log(`node_modules: ${seconds(modules)} s`);
	const artifacts = Date.now();
	await restoreArtifacts(dir);
	log(`artifacts: ${seconds(artifacts)} s`);
	await overlayPackages(dir, options.overrides ?? {}, options.host);
}

/** Fetches and builds the checkout's interpreter. See {@link restoreInterpreter}. */
export async function restoreArtifacts(dir: string): Promise<void> {
	await restoreInterpreter(dir);
}

const HYDRATE_POLICY: Policy = {
	lock: 'frozen',
	objective: 'latency',
	compression: { mode: 'auto' },
	trustScope: 'buildsmith-hydrate',
	budget: defaultBudget('latency')
};

function hostTarget(): Pick<Target, 'os' | 'arch' | 'abi'> {
	return process.platform === 'linux'
		? { os: 'linux', arch: process.arch, abi: 'glibc' }
		: { os: process.platform, arch: process.arch };
}

function seconds(since: number): string {
	return ((Date.now() - since) / 1000).toFixed(2);
}

/** The `patchedDependencies` of a checkout's package.json, named as the npm install takes them. */
export async function bunPatchFiles(dir: string): Promise<PatchPackageFile[]> {
	const manifest = join(dir, 'package.json');
	if (!existsSync(manifest)) return [];
	const { local } = patchedDependenciesOf(JSON.parse(await readFile(manifest, 'utf8')));
	return Promise.all(
		local.map(async (patch) => ({
			fileName: `${patch.package.replaceAll('/', '+')}+${patch.version}.patch`,
			text: await readFile(join(dir, patch.path), 'utf8')
		}))
	);
}

async function hydrateNodeModules(dir: string, host: HydrateOptions['host']): Promise<void> {
	const lockFile = join(dir, 'bun.lock');
	if (!existsSync(lockFile) || existsSync(join(dir, 'node_modules'))) return;
	const lock = parseBunLock(await readFile(lockFile, 'utf8'));
	const result = await installNpmLock({
		lock,
		host,
		meter: new BudgetMeter(defaultBudget('latency')),
		policy: HYDRATE_POLICY,
		target: hostTarget(),
		dev: true,
		patchFiles: await bunPatchFiles(dir)
	});
	await writeTree(result.manifest, dir, host, { overwrite: true });
}

async function overlayPackages(
	dir: string,
	overrides: Readonly<Record<string, string>>,
	host: HydrateOptions['host']
): Promise<void> {
	for (const [name, source] of Object.entries(overrides)) {
		const target = join(dir, 'node_modules', name);
		const tree = await readTree(source, host);
		await rm(target, { recursive: true, force: true });
		await writeTree(tree, target, host);
	}
}
