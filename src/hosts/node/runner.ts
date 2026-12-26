/// <reference types="node" />
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import {
	chmod,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { BuildsmithError } from '../../core/errors';
import type { ExecutionJob, ExecutionResult, Host, Runner, TreeHandle } from '../../core/types';
import {
	buildPrelude,
	capture,
	checkOutputs,
	collectOutputs,
	inputBytes,
	redact,
	secretValues,
	type OutputSource
} from '../../php/runner';
import { readBytes } from '../../storage/cas';
import { linkEscapes } from '../../storage/links';
import { assertSafePath } from '../../storage/manifest';

/** Options for {@link createNativeRunner}. */
export interface NativeRunnerOptions {
	/** The `php` binary to run. */
	php: string;
	/** Directory that holds one temp directory per job. */
	tmpRoot: string;
	host: Pick<Host, 'blobs' | 'trees'>;
	/** Leaves the job directory in place after the run, for a caller that inspects the site. */
	keep?: boolean;
	/** Called with the directory the tree was written to, before PHP starts. */
	onTree?: (treeDir: string) => void;
}

const ALLOWED_ENV = ['PATH', 'LANG', 'LC_ALL'];

/**
 * A runner for oracle and local runs. It writes the tree to a temp directory, runs the system
 * `php` CLI with `memory_limit` set from the job and the same prelude and input file the wasm
 * runner uses, and kills the process when `deadlineMs` passes. It does not slice: a killed job
 * returns exit code 124 and `done: true`, because a native process cannot be resumed. Secrets
 * reach PHP only through the input file, and the child sees a minimal environment. Core never
 * imports this module.
 */
export function createNativeRunner(options: NativeRunnerOptions): Runner {
	const { php, tmpRoot, host } = options;

	async function run(
		job: ExecutionJob,
		tree: TreeHandle,
		signal: AbortSignal
	): Promise<ExecutionResult> {
		if (job.language !== 'php') {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`the native runner runs php, not ${job.language}`,
				{
					stage: 'execute'
				}
			);
		}
		if (job.resume !== undefined) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				'the native runner cannot resume a job',
				{
					stage: 'execute',
					remedy: 'start the job again without a cursor'
				}
			);
		}
		const secrets = secretValues(job);
		const manifest = await host.trees.get(tree.digest);
		if (manifest === null) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				`the tree ${tree.digest} is not in the store`,
				{
					stage: 'execute'
				}
			);
		}
		const script = await readBytes(host.blobs, job.scriptDigest);
		if (script === null) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				'the entry script is not in the blob store',
				{
					stage: 'execute'
				}
			);
		}
		await mkdir(tmpRoot, { recursive: true });
		const dir = await mkdtemp(join(tmpRoot, 'buildsmith-'));
		const treeDir = join(dir, 'tree');
		const scratch = join(dir, 'tmp');
		try {
			await mkdir(scratch, { recursive: true });
			await mkdir(treeDir, { recursive: true });
			const realTree = await realpath(treeDir);
			const links: { path: string; target: string; link: string }[] = [];
			const inside = async (path: string) => {
				const real = await realpath(path);
				if (real !== realTree && !real.startsWith(realTree + sep)) {
					throw new BuildsmithError(
						'PolicyDenied',
						`${path} resolves outside the materialized tree`,
						{ stage: 'execute' }
					);
				}
			};
			for (const entry of manifest.entries) {
				assertSafePath(entry.path);
				const target = join(treeDir, entry.path);
				if (entry.mode === '160000') {
					await mkdir(target, { recursive: true });
					await inside(target);
					continue;
				}
				await mkdir(dirname(target), { recursive: true });
				await inside(dirname(target));
				if (entry.mode === '120000') {
					const linkTarget = entry.target as string;
					if (linkEscapes(entry.path, linkTarget)) {
						throw new BuildsmithError(
							'PolicyDenied',
							`the link ${entry.path} points outside the tree`,
							{ stage: 'execute' }
						);
					}
					links.push({ path: entry.path, target: linkTarget, link: target });
					continue;
				}
				const bytes = entry.digest ? await readBytes(host.blobs, entry.digest) : null;
				if (bytes === null) {
					throw new BuildsmithError(
						'IntegrityMismatch',
						`the file ${entry.path} is not in the store`,
						{
							stage: 'execute'
						}
					);
				}
				const file = await open(
					target,
					constants.O_WRONLY |
						constants.O_CREAT |
						constants.O_EXCL |
						constants.O_NOFOLLOW,
					entry.mode === '100755' ? 0o755 : 0o644
				);
				try {
					await file.writeFile(bytes);
				} finally {
					await file.close();
				}
				if (entry.mode === '100755') await chmod(target, 0o755);
			}
			// links go in last, so no file write can pass through one
			for (const { link, target } of links) await symlink(target, link);
			const entryPath = join(dir, 'entry.php');
			const inputPath = join(dir, 'input.json');
			const preludePath = join(dir, 'prelude.php');
			await writeFile(entryPath, script);
			await writeFile(inputPath, inputBytes(job));
			await writeFile(preludePath, buildPrelude(inputPath));
			options.onTree?.(treeDir);

			const env: Record<string, string> = { TMPDIR: scratch };
			for (const name of ALLOWED_ENV) {
				const value = process.env[name];
				if (value !== undefined) env[name] = value;
			}
			const started = Date.now();
			const outcome = await execute(
				php,
				[
					'-d',
					`memory_limit=${job.limits.memoryBytes}`,
					'-d',
					`auto_prepend_file=${preludePath}`,
					'-d',
					'display_errors=stderr',
					entryPath
				],
				{ cwd: treeDir, env, deadlineMs: job.limits.deadlineMs, signal }
			);
			const clean = (text: string) => redact(text, secrets);
			const limits = { memoryBytes: job.limits.memoryBytes, cpuMs: job.limits.cpuMs };
			let stderr = clean(outcome.stderr);
			if (outcome.killed) {
				stderr = capture(
					stderr,
					`\nkilled after ${job.limits.deadlineMs} ms (${outcome.killed})\n`
				);
			}
			const exitCode = outcome.killed ? 124 : outcome.code;
			const { outputs, missing } = outcome.killed
				? { outputs: {}, missing: [] as string[] }
				: await collectOutputs(host.blobs, job.outputs, diskSource(treeDir));
			checkOutputs(job, exitCode, missing);
			return {
				exitCode,
				done: true,
				outputs,
				stdout: clean(outcome.stdout),
				stderr,
				wallMs: Date.now() - started,
				limits
			};
		} finally {
			// a leftover job directory must not cost the caller a finished result
			if (options.keep !== true) await removeJob(dir).catch(() => undefined);
		}
	}

	return { capabilities: [{ language: 'php', operations: ['*'] }], run };
}

interface Outcome {
	code: number;
	stdout: string;
	stderr: string;
	killed?: 'deadline' | 'abort';
}

function execute(
	file: string,
	args: string[],
	opts: { cwd: string; env: Record<string, string>; deadlineMs: number; signal: AbortSignal }
): Promise<Outcome> {
	return new Promise((resolveRun, reject) => {
		const child = spawn(file, args, {
			cwd: opts.cwd,
			env: opts.env,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdout = '';
		let stderr = '';
		let killed: Outcome['killed'];
		child.stdout
			.setEncoding('utf8')
			.on('data', (chunk: string) => (stdout = capture(stdout, chunk)));
		child.stderr
			.setEncoding('utf8')
			.on('data', (chunk: string) => (stderr = capture(stderr, chunk)));
		const stop = (why: 'deadline' | 'abort') => {
			killed ??= why;
			child.kill('SIGKILL');
		};
		const timer = setTimeout(() => stop('deadline'), opts.deadlineMs);
		const onAbort = () => stop('abort');
		if (opts.signal.aborted) onAbort();
		else opts.signal.addEventListener('abort', onAbort, { once: true });
		child.on('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on('close', (code, sig) => {
			clearTimeout(timer);
			opts.signal.removeEventListener('abort', onAbort);
			resolveRun({ code: code ?? (sig ? 128 : 1), stdout, stderr, killed });
		});
	});
}

function diskSource(root: string): OutputSource {
	const absolute = (path: string) => {
		assertSafePath(path);
		return join(root, path);
	};
	// application code can plant links, so a read must resolve inside the tree
	const within = async (path: string): Promise<void> => {
		const [real, realRoot] = await Promise.all([realpath(path), realpath(root)]);
		if (real !== realRoot && !real.startsWith(realRoot + sep)) {
			throw new BuildsmithError('PolicyDenied', `${path} resolves outside the tree`, {
				stage: 'execute'
			});
		}
	};
	return {
		async readFile(path) {
			try {
				const full = absolute(path);
				await within(full);
				return new Uint8Array(await readFile(full));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
				throw error;
			}
		},
		async listFiles(dir) {
			const base = resolve(absolute(dir));
			const files: string[] = [];
			const dirs: string[] = [];
			try {
				await within(base);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { files, dirs };
				throw error;
			}
			let names: {
				name: string;
				parentPath: string;
				isDirectory(): boolean;
				isFile(): boolean;
			}[];
			try {
				names = await readdir(base, { recursive: true, withFileTypes: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { files, dirs };
				throw error;
			}
			for (const item of names) {
				const full = join(item.parentPath, item.name);
				const rel = resolve(full)
					.slice(resolve(root).length + sep.length)
					.split(sep)
					.join('/');
				if (item.isDirectory()) dirs.push(rel);
				else if (item.isFile()) files.push(rel);
			}
			return { files: files.sort(), dirs: dirs.sort() };
		}
	};
}

/** Removes a job directory. Drupal leaves `sites/default` read-only, which `rm` cannot empty. */
async function removeJob(dir: string): Promise<void> {
	const unlock = async (path: string): Promise<void> => {
		await chmod(path, 0o755);
		for (const entry of await readdir(path, { withFileTypes: true })) {
			// a link is not a directory here, so nothing outside the job is touched
			if (entry.isDirectory()) await unlock(join(path, entry.name));
		}
	};
	await unlock(dir);
	await rm(dir, { recursive: true, force: true });
}
