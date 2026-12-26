import type { BudgetMeter } from '../../core/budget';
import { BuildsmithError } from '../../core/errors';
import type { ExecutionResult, Host, Runner, TreeEntry, TreeHandle } from '../../core/types';
import { randomSecret, readReport, runPhp, storedTree } from '../../php/job';
import { putBytes } from '../../storage/cas';
import type { ExtensionPackage } from './extension';
import { JOOMLA_INSTALL_SCRIPT } from './script';

/** The operation name a runner must list in its capabilities to install Joomla. */
export const INSTALL_OPERATION = 'install-joomla';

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
	}[];
}

export interface InstallJoomlaOutcome {
	result: ExecutionResult;
	calls: number;
	report: JoomlaInstallReport;
	/** Generated for this install. The caller stores it; the install does not keep it. */
	adminPassword: string;
	/** The tree the job ran against: the distribution with the packages written under `tmp/`. */
	tree: TreeHandle;
}

/**
 * Installs Joomla in one runner job: the site through the installation models, then each package
 * through `Installer::install()`. Nothing is emulated in TypeScript; the runner executes the trusted
 * script that calls Joomla's own code.
 *
 * @throws {BuildsmithError} `UnsupportedFeature` for a Joomla 3 tree (its installer models are not
 *   written yet), `Unsatisfiable` for a tree that is not a Joomla distribution, `Conflict` when the
 *   tree already holds a configuration, and `ExecutionRequired` when the job exits non-zero.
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
	const extra: TreeEntry[] = [];
	for (const [index, pkg] of packages.entries()) {
		const prefix = `${EXTENSION_DIR}/${index}`;
		for (const file of pkg.files) {
			const digest = await putBytes(host.blobs, file.bytes);
			extra.push({
				path: `${prefix}/${file.path}`,
				mode: file.executable ? '100755' : '100644',
				size: file.bytes.byteLength,
				digest
			});
		}
	}
	const tree = await host.trees.put([...manifest.entries, ...extra]);
	const treeHandle: TreeHandle = { digest: tree.digest };

	const adminPassword = options.site.adminPassword ?? randomSecret(24);
	const dbPassword = options.database.password;
	if (dbPassword === '') {
		throw new BuildsmithError('PolicyDenied', 'the database password is empty', {
			stage: 'plan',
			remedy: 'create a database user with a password and pass it'
		});
	}
	const label = 'the Joomla install';
	const outcome = await runPhp(
		{ ...options, maxCalls: options.maxCalls ?? 10 },
		{
			operation: INSTALL_OPERATION,
			script: JOOMLA_INSTALL_SCRIPT,
			tree: treeHandle,
			input: {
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
				extensions: packages.map((pkg, index) => ({
					path: `${EXTENSION_DIR}/${index}`,
					roots: pkg.manifest.roots
				})),
				secrets: { adminPassword, dbPassword }
			},
			secrets: ['adminPassword', 'dbPassword'],
			outputs: [RESULT_PATH],
			label,
			remedy: 'read the stderr tail; the packages and the site are not usable until it installs'
		}
	);
	const { result, calls } = outcome;
	const report = await readReport<JoomlaInstallReport>(host, outcome, RESULT_PATH, label);
	meter.spend(
		'files',
		packages.reduce((n, pkg) => n + pkg.files.length, 0)
	);
	return {
		result,
		calls,
		report,
		adminPassword,
		tree: treeHandle
	};
}
