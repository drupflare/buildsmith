import { holdsText } from '../../bake/mysql';
import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type { ExecutionResult, Host, Runner, TreeEntry, TreeHandle } from '../../core/types';
import { randomSecret, readReport, runPhp, storedTree } from '../../php/job';
import { readBytes } from '../../storage/cas';
import { type PhpbbDatabase, type PhpbbSite, phpbbInstallConfig } from './config';
import { PHPBB_INSTALL_SCRIPT } from './script';

/** The operation name a runner must list in its capabilities to install phpBB. */
export const PHPBB_INSTALL_OPERATION = 'install-phpbb';

/** Where the anachron package sits in a tree: its rewriter and its polyfills. */
export const PHPBB_REWRITER_ROOT = 'vendor/drupflare/anachron';

const RESULT_PATH = 'tmp/buildsmith-result.json';

export interface InstallPhpbbOptions {
	/** A stock phpBB tree with anachron already at {@link PHPBB_REWRITER_ROOT}. */
	tree: TreeHandle;
	host: Pick<Host, 'blobs' | 'trees'>;
	runner: Runner;
	meter: BudgetMeter;
	site: PhpbbSite;
	database: PhpbbDatabase & { password: string };
	/** Replaces the generated administrator password. */
	adminPassword?: string;
	limits?: { memoryBytes?: number; cpuMs?: number; deadlineMs?: number };
	maxCalls?: number;
	signal?: AbortSignal;
}

/** What the install script reports once phpBB's installer has finished. */
export interface PhpbbInstallReport {
	phpbb: string;
	phpVersion: string;
	anachron: { copied: number; refused: unknown[] };
}

export interface InstallPhpbbOutcome {
	result: ExecutionResult;
	calls: number;
	report: PhpbbInstallReport;
	/** Generated for this install. The caller stores it; the install does not keep it. */
	adminPassword: string;
	/**
	 * The installed tree, ready to pack: no `install/` directory and no `config.php`. The worker
	 * writes the configuration at boot from its bindings.
	 */
	tree: TreeHandle;
}

/**
 * What a job writes here is not kept: scratch, the configuration with the database password, and
 * the installer directory phpBB asks the admin to delete.
 */
function keptPath(path: string): boolean {
	return !(path.startsWith('tmp/') || path === 'config.php' || path.startsWith('install/'));
}

/**
 * Installs phpBB through its CLI installer on the runner's interpreter, after anachron rewrites the
 * tree. Nothing is emulated in TypeScript; the trusted script runs phpBB's own installer.
 *
 * @throws {BuildsmithError} `Conflict` when the tree already holds a config.php, `Unsatisfiable`
 *   when the tree is not a phpBB distribution or lacks anachron, `PolicyDenied` for an empty
 *   database password or a kept file that holds one, and `ExecutionRequired` when the job fails.
 */
export async function installPhpbb(options: InstallPhpbbOptions): Promise<InstallPhpbbOutcome> {
	const { host, runner } = options;
	const manifest = await storedTree(host, options.tree);
	const paths = new Set(manifest.entries.map((entry) => entry.path));
	if (paths.has('config.php')) {
		throw new BuildsmithError('Conflict', 'the tree already has a config.php', {
			stage: 'plan',
			remedy: 'install into a phpBB tree with no configuration'
		});
	}
	if (!paths.has('install/phpbbcli.php') || !paths.has('includes/constants.php')) {
		throw new BuildsmithError('Unsatisfiable', 'the tree is not a phpBB distribution', {
			stage: 'plan',
			remedy: 'put the full stock archive at the tree root'
		});
	}
	const rewriter = [
		`${PHPBB_REWRITER_ROOT}/bin/rewrite-syntax.php`,
		`${PHPBB_REWRITER_ROOT}/src/Php/polyfills.php`
	];
	for (const path of rewriter) {
		if (!paths.has(path)) {
			throw new BuildsmithError('Unsatisfiable', `the tree has no ${path}`, {
				stage: 'plan',
				remedy: `install drupflare/anachron at ${PHPBB_REWRITER_ROOT} before the install`
			});
		}
	}
	if (options.database.password === '') {
		throw new BuildsmithError('PolicyDenied', 'the database password is empty', {
			stage: 'plan',
			remedy: 'create a database user with a password and pass it'
		});
	}

	const adminPassword = options.adminPassword ?? randomSecret(24);
	const dbPassword = options.database.password;
	// the YAML carries both passwords, so it is a secret too; the runner redacts all three
	const config = phpbbInstallConfig(options.site, options.database, {
		adminPassword,
		dbPassword
	});
	const secrets = { adminPassword, dbPassword, config };
	const env = { ...options, maxCalls: options.maxCalls ?? 10 };
	const job = await runPhp(env, {
		operation: PHPBB_INSTALL_OPERATION,
		script: PHPBB_INSTALL_SCRIPT,
		tree: { digest: manifest.digest },
		input: { rewriter: PHPBB_REWRITER_ROOT, secrets },
		secrets: Object.keys(secrets),
		// config.php holds the database password, so the job does not hand it back
		outputs: [RESULT_PATH],
		keepWrites: true,
		label: 'the phpBB install',
		remedy: 'read the stderr tail; the forum is not usable until it installs'
	});
	const report = await readReport<PhpbbInstallReport>(
		host,
		job,
		RESULT_PATH,
		'the phpBB install'
	);

	// only kept writes reach the result and the tree; config.php and the scratch files never do
	const writes = Object.fromEntries(
		Object.entries(job.result.writes ?? {}).filter(([path]) => keptPath(path))
	);
	const working = new Map<string, TreeEntry>(
		manifest.entries.filter((e) => keptPath(e.path)).map((e) => [e.path, e])
	);
	await applyWrites(host, working, writes, Object.values(secrets));
	return {
		result: { ...job.result, writes },
		calls: job.calls,
		report,
		adminPassword,
		tree: { digest: (await host.trees.put([...working.values()])).digest }
	};
}

/**
 * Applies a job's kept writes to the working entries. A digest sets the file and null removes it.
 * A kept file that holds a password is refused, since the returned tree is what a bake packs.
 */
async function applyWrites(
	host: Pick<Host, 'blobs'>,
	entries: Map<string, TreeEntry>,
	writes: Record<string, Digest | null>,
	secrets: readonly string[]
): Promise<void> {
	for (const [path, digest] of Object.entries(writes)) {
		if (digest === null) {
			entries.delete(path);
			continue;
		}
		const bytes = await readBytes(host.blobs, digest);
		if (bytes === null) {
			throw new BuildsmithError(
				'IntegrityMismatch',
				`the written file ${path} is not in the store`,
				{ stage: 'execute' }
			);
		}
		if (secrets.some((secret) => holdsText(bytes, secret))) {
			throw new BuildsmithError(
				'PolicyDenied',
				`${path} holds the database or admin password`,
				{
					stage: 'execute',
					remedy: 'keep the install passwords out of every file the site keeps'
				}
			);
		}
		entries.set(path, {
			path,
			mode: entries.get(path)?.mode ?? '100644',
			size: bytes.byteLength,
			digest
		});
	}
}
