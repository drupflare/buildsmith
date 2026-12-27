import { describe, expect, it } from 'vitest';
import type { MysqlDatabase } from '../../../src/bake/mysql';
import type { BakedFile } from '../../../src/bake/types';
import {
	bakeWordPressSite,
	PERMALINK_OPERATION,
	RULES_OPERATION,
	SCRUB_OPERATION,
	scrubStatements
} from '../../../src/cms/wordpress/bake';
import { ACTIVATE_OPERATION, INSTALL_OPERATION } from '../../../src/cms/wordpress/install';
import { WORDPRESS_SALT_NAMES } from '../../../src/cms/wordpress/runtime';
import type { StatsHost } from '../../../src/cms/wordpress/statistics';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import { isBuildsmithError } from '../../../src/core/errors';
import type { Digest } from '../../../src/core/hash';
import type { ExecutionJob, ExecutionResult, Runner } from '../../../src/core/types';
import { createMemoryBlobStore, putBytes } from '../../../src/storage/cas';
import { createMemoryTreeStore } from '../../../src/storage/manifest';
import { makeTree } from '../../utils/tree';

const enc = new TextEncoder();
const dec = new TextDecoder();
const DB = 'wp-content/database/.ht.abc/.ht.sqlite';

const salt = (name: string) => `planted-${name.toLowerCase()}-value`;
const CONFIG = [
	'<?php',
	...WORDPRESS_SALT_NAMES.map((name) => `define( '${name}', '${salt(name)}' );`),
	"require_once ABSPATH . 'wp-settings.php';",
	''
].join('\n');

/**
 * A runner that writes the report and database each job would. `dbFor` gives the database text a
 * job leaves behind, so a test can plant a secret in the database the scrub job returns.
 */
function fakeRunner(
	blobs: ReturnType<typeof createMemoryBlobStore>,
	dbFor: (operation: string) => string = (op) => `database after ${op}`,
	db = DB
) {
	const jobs: ExecutionJob[] = [];
	const runner: Runner = {
		capabilities: [{ language: 'php', operations: ['*'] }],
		async run(job): Promise<ExecutionResult> {
			jobs.push(job);
			const outputs: Record<string, Digest> = {
				[db]: await putBytes(blobs, enc.encode(dbFor(job.operation)))
			};
			if (job.operation === INSTALL_OPERATION) {
				outputs['tmp/buildsmith-install.json'] = await putBytes(
					blobs,
					enc.encode(JSON.stringify({ userId: 1 }))
				);
			}
			if (job.operation === ACTIVATE_OPERATION) {
				outputs['tmp/buildsmith-activate.json'] = await putBytes(
					blobs,
					enc.encode(
						JSON.stringify({
							activated: [],
							phpVersion: '8.5.12',
							blogInstalled: true
						})
					)
				);
			}
			return {
				exitCode: 0,
				done: true,
				outputs,
				wallMs: 1,
				limits: { memoryBytes: 1 },
				stderr: ''
			};
		}
	};
	return { runner, jobs };
}

async function setup(dbFor?: (operation: string) => string, config = CONFIG) {
	const host = { blobs: createMemoryBlobStore(), trees: createMemoryTreeStore() };
	const { handle } = await makeTree(host, { 'wp-config.php': config, 'index.php': '<?php' });
	const fake = fakeRunner(host.blobs, dbFor);
	return {
		host,
		jobs: fake.jobs,
		bake: () =>
			bakeWordPressSite({
				tree: handle,
				runner: fake.runner,
				host,
				meter: new BudgetMeter(defaultBudget())
			})
	};
}

describe('bakeWordPressSite', () => {
	it('runs install, activation, permalinks, rules and scrub in that order', async () => {
		const { bake, jobs } = await setup();

		await bake();

		expect(jobs.map((job) => job.operation)).toEqual([
			INSTALL_OPERATION,
			ACTIVATE_OPERATION,
			PERMALINK_OPERATION,
			RULES_OPERATION,
			SCRUB_OPERATION
		]);
	});

	it('returns the database the scrub job left as site.sqlite', async () => {
		const { bake } = await setup();

		const files = await bake();

		expect(files.map((file) => file.path)).toEqual(['site.sqlite']);
		expect(dec.decode(files[0]!.bytes)).toBe(`database after ${SCRUB_OPERATION}`);
	});

	it('hands the scrub job the database the install wrote', async () => {
		const { bake, jobs } = await setup();

		await bake();

		const scrub = jobs.find((job) => job.operation === SCRUB_OPERATION)!;
		expect(scrub.input).toMatchObject({ database: DB });
	});

	it('refuses a database that holds one of the prepared salts, without naming it', async () => {
		const leaked = salt('AUTH_KEY');
		const { bake } = await setup((op) =>
			op === SCRUB_OPERATION ? `row carries ${leaked}` : 'clean'
		);

		const error = await bake().catch((e: unknown) => e);

		expect(isBuildsmithError(error, 'PolicyDenied')).toBe(true);
		expect(String(error)).not.toContain(leaked);
	});

	it('refuses a tree whose config does not carry all eight salts', async () => {
		const short = CONFIG.replace(/^define\( 'NONCE_SALT'.*$/m, '');
		const { bake } = await setup(undefined, short);

		const error = await bake().catch((e: unknown) => e);

		expect(isBuildsmithError(error, 'IntegrityMismatch')).toBe(true);
	});
});

describe('bakeWordPressSite for a project layout', () => {
	const PROJECT_DB = 'web/app/database/.ht.abc/.ht.sqlite';
	const LAYOUT = { web: 'web', core: 'web/wp', content: 'web/app' };
	const env = Object.fromEntries(WORDPRESS_SALT_NAMES.map((name) => [name, salt(name)]));

	async function projectBake(options: {
		dbFor?: (operation: string) => string;
		env?: Record<string, string>;
	}) {
		const host = { blobs: createMemoryBlobStore(), trees: createMemoryTreeStore() };
		const { handle } = await makeTree(host, {
			'web/wp/wp-load.php': '<?php',
			'web/app/themes/twentytwentyfive/style.css': '/* theme */'
		});
		const fake = fakeRunner(host.blobs, options.dbFor, PROJECT_DB);
		return {
			jobs: fake.jobs,
			bake: () =>
				bakeWordPressSite({
					tree: handle,
					runner: fake.runner,
					host,
					meter: new BudgetMeter(defaultBudget()),
					layout: LAYOUT,
					env: options.env ?? env
				})
		};
	}

	it('finds the database under the content directory and scrubs that file', async () => {
		const { bake, jobs } = await projectBake({});

		const files = await bake();

		expect(jobs.find((job) => job.operation === SCRUB_OPERATION)!.input).toMatchObject({
			database: PROJECT_DB
		});
		expect(dec.decode(files[0]!.bytes)).toBe(`database after ${SCRUB_OPERATION}`);
	});

	it('loads core from the project core directory with the environment in every job', async () => {
		const { bake, jobs } = await projectBake({});

		await bake();

		for (const operation of [INSTALL_OPERATION, PERMALINK_OPERATION, RULES_OPERATION]) {
			const job = jobs.find((j) => j.operation === operation)!;
			expect(job.input, operation).toMatchObject({
				core: 'web/wp',
				env: WORDPRESS_SALT_NAMES
			});
		}
	});

	it('refuses a database that holds an environment salt, without naming it', async () => {
		const leaked = salt('NONCE_SALT');
		const { bake } = await projectBake({
			dbFor: (op) => (op === SCRUB_OPERATION ? `row carries ${leaked}` : 'clean')
		});

		const error = await bake().catch((e: unknown) => e);

		expect(isBuildsmithError(error, 'PolicyDenied')).toBe(true);
		expect(String(error)).not.toContain(leaked);
	});

	it('refuses an environment that carries fewer than eight salts', async () => {
		const { NONCE_SALT: _dropped, ...short } = env;
		const { bake } = await projectBake({ env: short });

		const error = await bake().catch((e: unknown) => e);

		expect(isBuildsmithError(error, 'IntegrityMismatch')).toBe(true);
	});
});

/** A database the bridge answers for: it records each statement and exports the given dump. */
function fakeDatabase(dump: string, failOn?: string) {
	const statements: string[] = [];
	const database: MysqlDatabase = {
		run(request) {
			statements.push(request.sql);
			if (failOn !== undefined && request.sql.includes(failOn)) {
				return { ok: false, errno: 1146, sqlstate: '42S02', error: 'no such table' };
			}
			return { ok: true, kind: 'write', affected: 1, insertId: 0 };
		},
		export: () => enc.encode(dump)
	};
	return { database, statements };
}

/** Statistics over a fake SQLite: the schema is empty and the file comes back marked with `stats:`. */
const fakeStats: StatsHost = {
	open: (bytes) => ({
		exec: () => undefined,
		all: () => [],
		prepare: () => ({ run: () => undefined }),
		bytes: () => enc.encode(`stats:${dec.decode(bytes)}`)
	}),
	openModel: () => ({
		exec: () => undefined,
		all: (sql: string) => (sql.includes('sqlite_master') ? [] : [{ n: 0 }]) as never,
		prepare: () => ({ run: () => undefined })
	})
};

const BRIDGE: BakedFile[] = [
	{ path: 'wp-content/db.php', bytes: enc.encode('<?php // the bridge drop-in') },
	{ path: 'wp-content/Bridge.php', bytes: enc.encode('<?php // the bridge') }
];

async function throughBridge(options: { dump?: string; files?: BakedFile[]; failOn?: string }) {
	const host = { blobs: createMemoryBlobStore(), trees: createMemoryTreeStore() };
	const { handle } = await makeTree(host, { 'wp-config.php': CONFIG, 'index.php': '<?php' });
	const fake = fakeRunner(host.blobs);
	const db = fakeDatabase(options.dump ?? 'clean dump', options.failOn);
	return {
		jobs: fake.jobs,
		statements: db.statements,
		bake: () =>
			bakeWordPressSite({
				tree: handle,
				runner: fake.runner,
				host,
				meter: new BudgetMeter(defaultBudget()),
				mysql: {
					database: db.database,
					files: options.files ?? BRIDGE,
					statistics: fakeStats
				}
			})
	};
}

describe('bakeWordPressSite through the bridge', () => {
	it('runs the four PHP jobs and no SQLite scrub job', async () => {
		const { bake, jobs } = await throughBridge({});

		await bake();

		expect(jobs.map((job) => job.operation)).toEqual([
			INSTALL_OPERATION,
			ACTIVATE_OPERATION,
			PERMALINK_OPERATION,
			RULES_OPERATION
		]);
	});

	it('scrubs by statements on the database and returns its export', async () => {
		const { bake, statements } = await throughBridge({ dump: 'exported bytes' });

		const files = await bake();

		expect(statements).toEqual(scrubStatements());
		expect(files.map((file) => file.path)).toEqual(['site.sqlite']);
		expect(dec.decode(files[0]!.bytes)).toBe('stats:exported bytes');
	});

	it('refuses bridge files that carry no drop-in', async () => {
		const { bake } = await throughBridge({
			files: [{ path: 'wp-content/Bridge.php', bytes: enc.encode('<?php') }]
		});

		const error = await bake().catch((e: unknown) => e);

		expect(isBuildsmithError(error, 'Unsatisfiable')).toBe(true);
	});

	it('refuses an export that holds a prepared salt, without naming it', async () => {
		const leaked = salt('NONCE_KEY');
		const { bake } = await throughBridge({ dump: `row carries ${leaked}` });

		const error = await bake().catch((e: unknown) => e);

		expect(isBuildsmithError(error, 'PolicyDenied')).toBe(true);
		expect(String(error)).not.toContain(leaked);
	});

	it('stops with ExecutionRequired when a scrub statement fails', async () => {
		const { bake } = await throughBridge({ failOn: 'wp_comments' });

		const error = await bake().catch((e: unknown) => e);

		expect(isBuildsmithError(error, 'ExecutionRequired')).toBe(true);
		expect(String(error)).toContain('no such table');
	});
});

describe('scrubStatements', () => {
	it('neutralises the administrator password and activation key', () => {
		const sql = scrubStatements().join('\n');

		expect(sql).toContain("user_pass = '!'");
		expect(sql).toContain("user_activation_key = ''");
	});

	it('drops the transients by prefix, without LIKE escapes the MySQL parser refuses', () => {
		const sql = scrubStatements().join('\n');

		expect(sql).toContain("SUBSTR(option_name, 1, 11) = '_transient_'");
		expect(sql).not.toContain('ESCAPE');
	});
});
