import { describe, expect, it } from 'vitest';
import {
	installPhpbb,
	PHPBB_INSTALL_OPERATION,
	PHPBB_INSTALL_SCRIPT,
	PHPBB_REWRITER_ROOT
} from '../../../src/cms/phpbb';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { ExecutionJob, ExecutionResult, Runner } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { redact, secretValues } from '../../../src/php/runner';
import { putBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';

const SITE = { name: 'Board', description: 'a board', adminName: 'admin', adminEmail: 'a@b.test' };
const DATABASE = {
	host: 'bridge',
	name: 'phpbb',
	user: 'bridge',
	prefix: 'phpbb_',
	password: 'pw'
};
const ADMIN = 'ad"min\\pw';
const DB = 'db"pw\\x';

const PHPBB_FILES = {
	'install/phpbbcli.php': '<?php',
	'includes/constants.php': "define('PHPBB_VERSION', '3.3.20');",
	[`${PHPBB_REWRITER_ROOT}/bin/rewrite-syntax.php`]: '<?php',
	[`${PHPBB_REWRITER_ROOT}/src/Php/polyfills.php`]: '<?php'
};

/** A runner that must not be reached: every refusal happens before the job starts. */
const unreachable = {
	capabilities: [PHPBB_INSTALL_OPERATION],
	async run() {
		throw new Error('the job should not start');
	}
} as unknown as Runner;

async function attempt(files: Record<string, string>, database = DATABASE) {
	const host = createMemoryHost();
	const { handle } = await makeTree(host, files);
	return installPhpbb({
		tree: handle,
		host,
		runner: unreachable,
		meter: new BudgetMeter(defaultBudget('latency')),
		site: SITE,
		database
	});
}

/**
 * A runner that takes the job's secrets from its input and answers with `respond`. Each stdout and
 * stderr passes through the runner's own redaction, as the real runner does before it returns.
 */
function runnerFor(
	respond: (
		job: ExecutionJob,
		host: ReturnType<typeof createMemoryHost>
	) => Promise<Partial<ExecutionResult>>,
	host: ReturnType<typeof createMemoryHost>,
	seen: ExecutionJob[]
): Runner {
	return {
		capabilities: [PHPBB_INSTALL_OPERATION],
		async run(job: ExecutionJob) {
			seen.push(job);
			const secrets = secretValues(job);
			const partial = await respond(job, host);
			const clean = (text?: string) =>
				text === undefined ? undefined : redact(text, secrets);
			return {
				exitCode: 0,
				done: true,
				outputs: {},
				wallMs: 0,
				limits: { memoryBytes: 0 },
				...partial,
				stdout: clean(partial.stdout),
				stderr: clean(partial.stderr)
			};
		}
	} as unknown as Runner;
}

async function install(
	runner: Runner,
	host: ReturnType<typeof createMemoryHost>,
	files: Record<string, string>
) {
	const { handle } = await makeTree(host, files);
	return installPhpbb({
		tree: handle,
		host,
		runner,
		meter: new BudgetMeter(defaultBudget('latency')),
		site: SITE,
		database: { ...DATABASE, password: DB },
		adminPassword: ADMIN
	});
}

describe('installPhpbb refusals', () => {
	it('refuses a tree that already holds a config.php', async () => {
		await expect(attempt({ ...PHPBB_FILES, 'config.php': '<?php' })).rejects.toMatchObject({
			code: 'Conflict'
		});
	});

	it('refuses a tree that is not a phpBB distribution', async () => {
		const { 'install/phpbbcli.php': _, ...rest } = PHPBB_FILES;
		await expect(attempt(rest)).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});

	it('refuses a tree with no anachron rewriter', async () => {
		const { [`${PHPBB_REWRITER_ROOT}/bin/rewrite-syntax.php`]: _, ...rest } = PHPBB_FILES;
		await expect(attempt(rest)).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});

	it('refuses an empty database password before any job runs', async () => {
		await expect(attempt(PHPBB_FILES, { ...DATABASE, password: '' })).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
	});
});

describe('installPhpbb secrets', () => {
	it('hands the passwords and the YAML only under input.secrets, and declares all three', async () => {
		const host = createMemoryHost();
		const seen: ExecutionJob[] = [];
		const runner = runnerFor(async () => ({ exitCode: 1, stderr: 'boom' }), host, seen);
		await expect(install(runner, host, PHPBB_FILES)).rejects.toMatchObject({
			code: 'ExecutionRequired'
		});
		const job = seen[0]!;
		expect([...(job.secrets ?? [])].sort()).toEqual(['adminPassword', 'config', 'dbPassword']);
		const input = job.input as { secrets: Record<string, string> };
		expect(input.secrets.adminPassword).toBe(ADMIN);
		expect(input.secrets.dbPassword).toBe(DB);
		expect(input.secrets.config).toContain('dbpasswd');
		const { secrets: _, ...publicInput } = input as Record<string, unknown>;
		expect(JSON.stringify(publicInput)).not.toContain(DB);
		expect(JSON.stringify(publicInput)).not.toContain(ADMIN);
	});

	it('keeps both passwords, raw and JSON-escaped, out of a failing job error', async () => {
		const host = createMemoryHost();
		const runner = runnerFor(
			async (job) => {
				const input = job.input as { secrets: Record<string, string> };
				const echo = [
					`admin ${input.secrets.adminPassword}`,
					`admin json ${JSON.stringify(input.secrets.adminPassword)}`,
					`db ${input.secrets.dbPassword}`,
					`db json ${JSON.stringify(input.secrets.dbPassword)}`,
					input.secrets.config
				].join('\n');
				return { exitCode: 1, stdout: echo, stderr: echo };
			},
			host,
			[]
		);
		const error = await install(runner, host, PHPBB_FILES).catch((e: Error) => e);
		const text = (error as Error).message;
		expect(text).toContain('[redacted:');
		for (const secret of [
			ADMIN,
			DB,
			JSON.stringify(ADMIN).slice(1, -1),
			JSON.stringify(DB).slice(1, -1),
			'dbpasswd'
		]) {
			expect(text).not.toContain(secret);
		}
	});

	it('returns only kept writes and a tree with no config.php or install/', async () => {
		const host = createMemoryHost();
		const result = JSON.stringify({
			phpbb: '3.3.20',
			phpVersion: '8.5.0',
			anachron: { copied: 1, refused: [] }
		});
		const reportDigest = await putBytes(host.blobs, new TextEncoder().encode(result));
		const indexDigest = await putBytes(host.blobs, new TextEncoder().encode('<?php echo 1;'));
		const yamlDigest = await putBytes(host.blobs, new TextEncoder().encode('db: none'));
		const configDigest = await putBytes(
			host.blobs,
			new TextEncoder().encode('<?php $dbpasswd = 1;')
		);
		const runner = runnerFor(
			async () => ({
				outputs: { 'tmp/buildsmith-result.json': reportDigest },
				writes: {
					'index.php': indexDigest,
					'config.php': configDigest,
					'tmp/buildsmith-phpbb.yml': yamlDigest,
					'install/phpbbcli.php': null
				}
			}),
			host,
			[]
		);
		const outcome = await install(runner, host, PHPBB_FILES);
		expect(Object.keys(outcome.result.writes ?? {})).toEqual(['index.php']);
		const paths = (await host.trees.get(outcome.tree.digest))!.entries.map((e) => e.path);
		expect(paths).toContain('index.php');
		expect(paths).not.toContain('config.php');
		expect(paths.some((p) => p.startsWith('install/') || p.startsWith('tmp/'))).toBe(false);
		expect(outcome.report.phpbb).toBe('3.3.20');
	});
});

describe('PHPBB_INSTALL_SCRIPT', () => {
	it('removes the yml and config.php on every exit path and writes the yml private', () => {
		expect(PHPBB_INSTALL_SCRIPT).toContain('register_shutdown_function');
		expect(PHPBB_INSTALL_SCRIPT).toContain('@unlink($cfg);');
		expect(PHPBB_INSTALL_SCRIPT).toContain("@unlink($root . '/config.php');");
		expect(PHPBB_INSTALL_SCRIPT).toContain('umask(0077)');
	});
});
