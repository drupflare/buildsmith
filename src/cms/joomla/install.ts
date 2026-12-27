import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type {
	ExecutionResult,
	Host,
	Runner,
	TreeEntry,
	TreeHandle,
	TreeManifest
} from '../../core/types';
import { randomSecret, readReport, runPhp, storedTree } from '../../php/job';
import { putBytes, readBytes } from '../../storage/cas';
import type { ExtensionPackage } from './extension';
import { coreNotes, fillScriptfiles, scriptRefs } from './extension-copy';
import { JOOMLA_INSTALL_SCRIPT } from './script';

/** The operation name a runner must list in its capabilities to install Joomla. */
export const INSTALL_OPERATION = 'install-joomla';

/** Where the anachron package sits in a tree: its rewriter and its bootstrap. */
export const JOOMLA_REWRITER_ROOT = 'vendor/drupflare/anachron';

const RESULT_PATH = 'tmp/buildsmith-result.json';
const EXTENSION_DIR = 'tmp/buildsmith-extensions';

/** The site identity the installer writes into the new configuration. */
export interface JoomlaSite {
	name: string;
	/** The display name of the administrator. */
	adminName: string;
	/** The administrator's login name. */
	adminUser: string;
	adminEmail: string;
	/** Replaces the generated password. */
	adminPassword?: string;
}

/**
 * A MySQL or MariaDB database the installer creates tables in. Only the password is a secret; it
 * reaches the job through `input.secrets` and nowhere else.
 */
export interface JoomlaDatabase {
	host: string;
	port?: number;
	name: string;
	user: string;
	password: string;
	prefix: string;
}

export interface InstallJoomlaOptions {
	/** A Joomla distribution tree, as the archive reader stores it. */
	tree: TreeHandle;
	host: Pick<Host, 'blobs' | 'trees'>;
	runner: Runner;
	meter: BudgetMeter;
	site: JoomlaSite;
	database: JoomlaDatabase;
	/** Packages to install after the site, in order. Each one is written under `tmp/` first. */
	extensions?: readonly ExtensionPackage[];
	limits?: { memoryBytes?: number; cpuMs?: number; deadlineMs?: number };
	maxCalls?: number;
	signal?: AbortSignal;
}

/** What the install wrote, from the script's own report. */
export interface JoomlaInstallReport {
	joomla: string;
	phpVersion: string;
	tables: number;
	extensions: {
		path: string;
		installed: boolean;
		present: boolean;
		roots: string[];
		messages: string[];
		/** Each install script the manifest names, and whether its class loaded during the install. */
		scripts: { path: string; ran: boolean }[];
		/** Static notes from the copy: what was filled, and what names a core directory. */
		notes: string[];
		/** What anachron's rewriter changed in this package's copy, and the uses it refused. */
		rewrite: { changed: number; refused: { file: string; [key: string]: unknown }[] };
	}[];
}

export interface InstallJoomlaOutcome {
	result: ExecutionResult;
	calls: number;
	report: JoomlaInstallReport;
	/** Generated for this install. The caller stores it; the install does not keep it. */
	adminPassword: string;
	/**
	 * The installed site: the distribution with what the jobs wrote. It keeps the `installation/`
	 * entries the installer deleted, and leaves out `tmp/`, the configuration and the logs.
	 */
	tree: TreeHandle;
}

/** What a job writes here is not kept: scratch, the site secret and the logs. */
function keptPath(path: string): boolean {
	return !(
		path.startsWith('tmp/') ||
		path === 'configuration.php' ||
		path.startsWith('administrator/logs/')
	);
}

/**
 * Applies a job's writes to the working entries. A digest sets the file and null removes it. A kept
 * file that holds a password is refused, since the returned tree is what a bake packs.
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
				{
					stage: 'execute'
				}
			);
		}
		if (
			keptPath(path) &&
			secrets.some((secret) => containsBytes(bytes, encoder.encode(secret)))
		) {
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

/**
 * The installed tree: the working entries that are kept, plus the input's own `installation/`,
 * `tmp/` and log entries.
 */
async function returnedTree(
	host: Pick<Host, 'trees'>,
	input: TreeManifest,
	working: Map<string, TreeEntry>
): Promise<TreeHandle> {
	const out = new Map<string, TreeEntry>();
	for (const entry of working.values()) if (keptPath(entry.path)) out.set(entry.path, entry);
	for (const entry of input.entries)
		if (entry.path.startsWith('installation/') || !keptPath(entry.path))
			out.set(entry.path, entry);
	const manifest = await host.trees.put([...out.values()]);
	return { digest: manifest.digest };
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
	for (let start = 0; start + needle.byteLength <= haystack.byteLength; start++) {
		let match = true;
		for (let i = 0; i < needle.byteLength; i++) {
			if (haystack[start + i] !== needle[i]) {
				match = false;
				break;
			}
		}
		if (match) return true;
	}
	return false;
}

const encoder = new TextEncoder();

/**
 * Installs Joomla, then each package through `Installer::install()`. The site is one runner job; the
 * packages are a second job on the installed tree, because the installer application cannot load
 * plugins. Both jobs run on the runner's interpreter, so they share its database. Nothing is
 * emulated in TypeScript; the runner executes the trusted script that calls Joomla's own code.
 *
 * @throws {BuildsmithError} `UnsupportedFeature` for a Joomla 3 tree (its installer models are not
 *   written yet), `Unsatisfiable` for a tree that is not a Joomla distribution, `Conflict` when the
 *   tree already holds a configuration, and `ExecutionRequired` when a job exits non-zero.
 */
export async function installJoomla(options: InstallJoomlaOptions): Promise<InstallJoomlaOutcome> {
	const { host, runner, meter } = options;
	const manifest = await storedTree(host, options.tree);
	const paths = new Set(manifest.entries.map((entry) => entry.path));
	if (paths.has('configuration.php')) {
		throw new BuildsmithError('Conflict', 'the tree already has a configuration.php', {
			stage: 'plan',
			remedy: 'install into a distribution tree with no configuration'
		});
	}
	if (!paths.has('installation/src/Model/SetupModel.php')) {
		const legacy = [...paths].some((p) => p.startsWith('installation/model/'));
		if (legacy) {
			throw new BuildsmithError(
				'UnsupportedFeature',
				'the Joomla 3 installer models are not written; the tree installs as Joomla 4 or newer',
				{
					stage: 'plan',
					remedy: 'use a Joomla 4, 5 or 6 tree, or add the Joomla 3 install script'
				}
			);
		}
		throw new BuildsmithError('Unsatisfiable', 'the tree is not a Joomla distribution', {
			stage: 'plan',
			remedy: 'put the full package at the tree root'
		});
	}
	if (!paths.has('libraries/vendor/autoload.php')) {
		throw new BuildsmithError(
			'Unsatisfiable',
			'the tree has no libraries/vendor/autoload.php',
			{
				stage: 'plan',
				remedy: 'use the full package, which carries its vendor directory'
			}
		);
	}

	const packages = options.extensions ?? [];
	if (packages.length > 0 && !paths.has(`${JOOMLA_REWRITER_ROOT}/bin/rewrite-syntax.php`)) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`the tree has no ${JOOMLA_REWRITER_ROOT}/bin/rewrite-syntax.php`,
			{
				stage: 'plan',
				remedy: 'install drupflare/anachron into the tree before it installs packages'
			}
		);
	}
	const extra: TreeEntry[] = [];
	const prepared = packages.map((pkg) => {
		const copy = fillScriptfiles(pkg.files);
		return { pkg, files: copy.files, scripts: scriptRefs(copy.files), filled: copy.filled };
	});
	for (const [index, { files }] of prepared.entries()) {
		const prefix = `${EXTENSION_DIR}/${index}`;
		for (const file of files) {
			const digest = await putBytes(host.blobs, file.bytes);
			extra.push({
				path: `${prefix}/${file.path}`,
				mode: file.executable ? '100755' : '100644',
				size: file.bytes.byteLength,
				digest
			});
		}
	}
	const base = await host.trees.put([...manifest.entries, ...extra]);
	const treeHandle: TreeHandle = { digest: base.digest };
	const working = new Map<string, TreeEntry>(base.entries.map((entry) => [entry.path, entry]));

	const adminPassword = options.site.adminPassword ?? randomSecret(24);
	const dbPassword = options.database.password;
	if (dbPassword === '') {
		throw new BuildsmithError('PolicyDenied', 'the database password is empty', {
			stage: 'plan',
			remedy: 'create a database user with a password and pass it'
		});
	}
	const secrets = { adminPassword, dbPassword };
	const env = { ...options, maxCalls: options.maxCalls ?? 10 };
	const site = await runPhp(env, {
		operation: INSTALL_OPERATION,
		script: JOOMLA_INSTALL_SCRIPT,
		tree: treeHandle,
		input: {
			phase: 'install',
			site: {
				name: options.site.name,
				adminName: options.site.adminName,
				adminUser: options.site.adminUser,
				adminEmail: options.site.adminEmail
			},
			database: {
				type: 'mysqli',
				host: options.database.port
					? `${options.database.host}:${options.database.port}`
					: options.database.host,
				name: options.database.name,
				user: options.database.user,
				prefix: options.database.prefix
			},
			rewriter: JOOMLA_REWRITER_ROOT,
			extensions: [],
			secrets
		},
		secrets: ['adminPassword', 'dbPassword'],
		outputs: [RESULT_PATH, 'configuration.php'],
		keepWrites: true,
		label: 'the Joomla install',
		remedy: 'read the stderr tail; the site is not usable until it installs'
	});
	const report = await readReport<JoomlaInstallReport>(
		host,
		site,
		RESULT_PATH,
		'the Joomla install'
	);
	const passwords = Object.values(secrets);
	await applyWrites(host, working, site.result.writes ?? {}, passwords);
	if (packages.length === 0) {
		return {
			result: site.result,
			calls: site.calls,
			report,
			adminPassword,
			tree: await returnedTree(host, manifest, working)
		};
	}

	// joomla exits into its installer while installation/ is still there
	const installedTree = await host.trees.put(
		[...working.values()].filter((entry) => !entry.path.startsWith('installation/'))
	);
	const outcome = await runPhp(env, {
		operation: INSTALL_OPERATION,
		script: JOOMLA_INSTALL_SCRIPT,
		tree: { digest: installedTree.digest },
		input: {
			phase: 'extensions',
			rewriter: JOOMLA_REWRITER_ROOT,
			extensions: prepared.map(({ pkg, files, scripts, filled }, index) => ({
				path: `${EXTENSION_DIR}/${index}`,
				roots: pkg.manifest.roots,
				scripts: scripts.map((ref) => ref.script),
				notes: [
					...filled.map((path) => `${path}: filled an empty scriptfile with script.php`),
					...coreNotes(files, scripts)
				]
			})),
			secrets
		},
		secrets: ['adminPassword', 'dbPassword'],
		outputs: [RESULT_PATH],
		keepWrites: true,
		// a package's child zips and images are files the installer reads
		mount: 'all',
		label: 'the Joomla extensions',
		remedy: 'read the stderr tail; the packages are not installed'
	});
	const extensions = await readReport<Pick<JoomlaInstallReport, 'extensions'>>(
		host,
		outcome,
		RESULT_PATH,
		'the Joomla extensions'
	);
	await applyWrites(host, working, outcome.result.writes ?? {}, passwords);
	meter.spend(
		'files',
		packages.reduce((n, pkg) => n + pkg.files.length, 0)
	);
	return {
		result: outcome.result,
		calls: site.calls + outcome.calls,
		report: { ...report, extensions: extensions.extensions },
		adminPassword,
		tree: await returnedTree(host, manifest, working)
	};
}
