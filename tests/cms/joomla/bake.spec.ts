import { describe, expect, it } from 'vitest';
import type { MysqlDatabase, MysqlReply, MysqlRequest } from '../../../src/bake/mysql';
import {
	ADMIN_ID,
	bakeJoomlaSite,
	INSTALLER_REWRITES,
	INSTALLER_SQL,
	rewriteInstaller,
	scrubJoomla
} from '../../../src/cms/joomla/bake';
import { resolveExtension } from '../../../src/cms/joomla/extension';
import { INSTALL_OPERATION } from '../../../src/cms/joomla/install';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import { isBuildsmithError } from '../../../src/core/errors';
import type { Digest } from '../../../src/core/hash';
import type { ExecutionJob, ExecutionResult, Runner, TreeHandle } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { storedTree } from '../../../src/php/job';
import { putBytes } from '../../../src/storage/cas';
import { Vfs } from '../../../src/storage/vfs';
import { makeTree } from '../../utils/tree';
import { ANACHRON_TREE, enc, JOOMLA_TREE, PROBE_FILES } from './fixtures';

const PASSWORD_HASH_PLACEHOLDER = '$2y$10$placeholder';
const ADMIN_PASSWORD = 'planted-admin-pass';
const WINDOW = { from: Date.parse('2025-12-31T00:00:00Z'), to: Date.parse('2026-01-02T00:00:00Z') };

/** The tables and columns the scripted database reports for a seven-user site. */
const SHOWN: Record<string, [string, string][]> = {
	jos_users: [
		['id', 'int(10) unsigned'],
		['password', 'varchar(100)'],
		['activation', 'varchar(100)'],
		['registerDate', 'datetime']
	],
	jos_content: [
		['id', 'int(10) unsigned'],
		['created_by', 'int(10) unsigned'],
		['modified', 'datetime'],
		['title', 'varchar(255)']
	],
	other_table: [['created_by', 'int']]
};

/**
 * A database that answers the introspection and the scrub the way the translator answers them for
 * a site with user id 7. It records each statement with its bindings, so a test reads what was run.
 */
function scripted(options: { failOn?: string; dump?: string } = {}) {
	const seen: MysqlRequest[] = [];
	const database: MysqlDatabase = {
		run(request): MysqlReply {
			seen.push(request);
			const { sql } = request;
			if (options.failOn !== undefined && sql.includes(options.failOn)) {
				return { ok: false, errno: 1146, sqlstate: '42S02', error: 'no such table' };
			}
			if (sql === 'SHOW TABLES') {
				return {
					ok: true,
					kind: 'rows',
					columns: ['Tables'],
					rows: Object.keys(SHOWN).map((t) => [t])
				};
			}
			const shown = /^SHOW COLUMNS FROM `(\w+)`$/.exec(sql);
			if (shown) {
				return {
					ok: true,
					kind: 'rows',
					columns: ['Field', 'Type'],
					rows: SHOWN[shown[1]!]!
				};
			}
			if (sql.startsWith('SELECT `id` FROM `jos_users`')) {
				return { ok: true, kind: 'rows', columns: ['id'], rows: [[7]] };
			}
			if (sql.startsWith('DELETE FROM `jos_session`')) {
				return { ok: true, kind: 'write', affected: 2, insertId: 0 };
			}
			// only the two datetimes hold a value inside the window
			if (sql.includes('LENGTH(')) {
				const column = /SET `(\w+)`/.exec(sql)![1];
				const inWindow = column === 'modified' || column === 'registerDate';
				return { ok: true, kind: 'write', affected: inWindow ? 1 : 0, insertId: 0 };
			}
			return { ok: true, kind: 'write', affected: 1, insertId: 0 };
		},
		export: () => enc.encode(options.dump ?? `site ${PASSWORD_HASH_PLACEHOLDER}`)
	};
	return { database, seen };
}

describe('scrubJoomla', () => {
	it('moves the window datetimes to the stamp, and only those', () => {
		const { database, seen } = scripted();

		const report = scrubJoomla(database, WINDOW);

		expect(report.stamped).toEqual({ 'jos_users.registerDate': 1, 'jos_content.modified': 1 });
		const stamp = seen.find((r) => r.sql.includes('`modified` = ?'))!;
		expect(stamp.params).toEqual([
			'2026-01-01 00:00:00',
			'2025-12-31 00:00:00',
			'2026-01-02 00:00:00'
		]);
		expect(seen.some((r) => r.sql.includes('other_table'))).toBe(false);
	});

	it('blanks the password and activation of every user', () => {
		const { database, seen } = scripted();

		scrubJoomla(database, WINDOW);

		const reset = seen.find((r) => r.sql.includes("`activation` = ''"))!;
		expect(reset.sql).toBe("UPDATE `jos_users` SET `password` = ?, `activation` = ''");
		expect(reset.params).toEqual(['!']);
	});

	it('renumbers the administrator id in the user columns, and only those', () => {
		const { database, seen } = scripted();

		const report = scrubJoomla(database, WINDOW);

		expect(report.adminId).toBe(7);
		expect(report.renumbered).toEqual({ 'jos_users.id': 1, 'jos_content.created_by': 1 });
		const renumbers = seen.filter((r) =>
			/^UPDATE `\w+` SET `(id|created_by)` = \?/.test(r.sql)
		);
		expect(renumbers.map((r) => r.params)).toEqual([
			[ADMIN_ID, 7],
			[ADMIN_ID, 7]
		]);
	});

	it('clears the sessions', () => {
		const { database } = scripted();

		expect(scrubJoomla(database, WINDOW).sessions).toBe(2);
	});

	it('throws ExecutionRequired when a statement is refused', () => {
		const { database } = scripted({ failOn: 'SHOW COLUMNS FROM `jos_content`' });

		expect(() => scrubJoomla(database, WINDOW)).toThrow(/the column listing|no such table/);
	});
});

describe('bakeJoomlaSite', () => {
	const DB = {
		host: 'bridge',
		name: 'joomla',
		user: 'joomla',
		password: 'planted-db-password',
		prefix: 'jos_'
	};
	const SITE = {
		name: 'Bake',
		adminName: 'Admin',
		adminUser: 'admin',
		adminEmail: 'a@x.invalid'
	};

	/** A runner that answers the install job with its result report and nothing else. */
	async function setup(files: Record<string, string> = installed(), extensions: unknown[] = []) {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, files);
		const jobs: ExecutionJob[] = [];
		const trees: TreeHandle[] = [];
		const runner: Runner = {
			capabilities: [{ language: 'php', operations: [INSTALL_OPERATION] }],
			async run(job, tree): Promise<ExecutionResult> {
				jobs.push(job);
				trees.push(tree);
				const outputs: Record<string, Digest> = {
					'tmp/buildsmith-result.json': await putBytes(
						host.blobs,
						enc.encode(
							JSON.stringify({
								joomla: '6.2.0',
								phpVersion: '8.5.0',
								tables: 3,
								extensions
							})
						)
					)
				};
				return {
					exitCode: 0,
					done: true,
					outputs,
					wallMs: 1,
					limits: { memoryBytes: job.limits.memoryBytes }
				};
			}
		};
		return { host, handle, jobs, trees, runner };
	}

	it('installs from the rewritten installer SQL and leaves the input tree alone', async () => {
		const { host, handle, runner, trees } = await setup();
		const { database } = scripted();

		await bakeJoomlaSite({
			tree: handle,
			host,
			runner,
			meter: new BudgetMeter(defaultBudget()),
			site: SITE,
			database,
			connection: DB
		});

		const job = new Vfs(await storedTree(host, trees[0]!), host.blobs);
		expect(await job.readText('installation/sql/mysql/base.sql')).not.toContain('(100)');
		const supports = await job.readText('installation/sql/mysql/supports.sql');
		expect(supports).toContain('PRIMARY KEY (`id`)');
		const extensions = await job.readText('installation/sql/mysql/extensions.sql');
		expect(extensions).toContain('DEFAULT 0');
		const input = new Vfs(await storedTree(host, handle), host.blobs);
		expect(await input.readText('installation/sql/mysql/base.sql')).toContain('(100)');
	});

	it('refuses a tree with no installer SQL before the job runs', async () => {
		const { host, handle, runner, jobs } = await setup(JOOMLA_TREE);
		const { database } = scripted();

		const error = await bakeJoomlaSite({
			tree: handle,
			host,
			runner,
			meter: new BudgetMeter(defaultBudget()),
			site: SITE,
			database,
			connection: DB
		}).catch((e: unknown) => e);

		expect(isBuildsmithError(error, 'Unsatisfiable')).toBe(true);
		expect(jobs).toEqual([]);
	});

	it('installs, scrubs and returns the export as site.sqlite', async () => {
		const { host, handle, runner, jobs } = await setup();
		const { database } = scripted({ dump: 'clean export' });

		const files = await bakeJoomlaSite({
			tree: handle,
			host,
			runner,
			meter: new BudgetMeter(defaultBudget()),
			site: SITE,
			database,
			connection: DB
		});

		expect(jobs.map((j) => j.operation)).toEqual([INSTALL_OPERATION]);
		expect(files.map((f) => f.path)).toEqual(['site.sqlite']);
		expect(new TextDecoder().decode(files[0]!.bytes)).toBe('clean export');
	});

	it('installs the packages, hands back the tree, and fails when one does not install', async () => {
		const pkg = await resolveExtension(
			{
				kind: 'directory',
				files: Object.entries(PROBE_FILES).map(([path, text]) => ({
					path,
					bytes: enc.encode(text)
				}))
			},
			{ host: createMemoryHost(), meter: new BudgetMeter(defaultBudget()), major: 6 }
		);
		const bake = async (ok: boolean) => {
			const report = { path: 'tmp/buildsmith-extensions/0', installed: ok, messages: ['no'] };
			const { host, handle, runner, jobs } = await setup(
				{ ...installed(), ...ANACHRON_TREE },
				[report]
			);
			let tree: TreeHandle | undefined;
			await bakeJoomlaSite({
				tree: handle,
				host,
				runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: scripted({ dump: 'clean export' }).database,
				connection: DB,
				extensions: [pkg],
				onInstalled: (installedTree) => (tree = installedTree)
			});
			return { tree, jobs };
		};
		const { tree, jobs } = await bake(true);
		expect(jobs.map((j) => (j.input as { phase: string }).phase)).toEqual([
			'install',
			'extensions'
		]);
		expect(tree?.digest).toBeDefined();
		await expect(bake(false)).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});

	it('refuses an export that holds the administrator password, without naming it', async () => {
		const { host, handle, runner } = await setup();
		const { database } = scripted({ dump: `row carries ${ADMIN_PASSWORD}` });

		const error = await bakeJoomlaSite({
			tree: handle,
			host,
			runner,
			meter: new BudgetMeter(defaultBudget()),
			site: { ...SITE, adminPassword: ADMIN_PASSWORD },
			database,
			connection: DB
		}).catch((e: unknown) => e);

		expect(isBuildsmithError(error, 'PolicyDenied')).toBe(true);
		expect(String(error)).not.toContain(ADMIN_PASSWORD);
	});
});

const MENU =
	'UNIQUE KEY `idx_client_id_parent_id_alias_language` (`client_id`,`parent_id`,`alias`(100))';
const TAG = " ON UPDATE CURRENT_TIMESTAMP COMMENT 'Date of most recent save for this tag-item'";
const WEBAUTHN = 'PRIMARY KEY (`id`(100))';
const SCHEDULER_DEFAULT = '`state` tinyint NOT NULL DEFAULT FALSE';
const SEEDS = [
	"DATE_FORMAT(NOW() + INTERVAL 1 DAY, '%Y-%m-%d %H:00:00')",
	"DATE_FORMAT(NOW() + INTERVAL 3 HOUR, '%Y-%m-%d %H:00:00')",
	"DATE_FORMAT(NOW(), '%e')",
	"TIME_FORMAT(NOW(), '%H:00')",
	"DATE_FORMAT(NOW() + INTERVAL 2 DAY, '%Y-%m-%d %H:00:00')",
	"DATE_FORMAT(NOW() + INTERVAL 6 HOUR, '%Y-%m-%d %H:00:00')",
	"TIME_FORMAT(NOW(), '%H:00')"
];

/** A distribution tree with the three installer files the rewrites edit, in their 6.2 shape. */
function installed(): Record<string, string> {
	return {
		...JOOMLA_TREE,
		'installation/sql/mysql/base.sql': `${MENU}\n`,
		'installation/sql/mysql/supports.sql': `${TAG}\n${WEBAUTHN}\n`,
		'installation/sql/mysql/extensions.sql': `${SCHEDULER_DEFAULT}\n${SEEDS.join(',')}\n`
	};
}

describe('rewriteInstaller', () => {
	it('drops the prefix length from the menu unique key', () => {
		expect(rewriteInstaller('base', `x ${MENU} y`)).toBe(
			'x UNIQUE KEY `idx_client_id_parent_id_alias_language` (`client_id`,`parent_id`,`alias`) y'
		);
	});

	it('stops refreshing the tag date on update and drops the webauthn prefix', () => {
		const out = rewriteInstaller('supports', `${TAG}\n${WEBAUTHN}`);

		expect(out).toBe(
			" COMMENT 'Date of most recent save for this tag-item'\nPRIMARY KEY (`id`)"
		);
	});

	it('writes the scheduler default as 0 and seeds the three task times from the bake stamp', () => {
		const out = rewriteInstaller('extensions', `${SCHEDULER_DEFAULT}\n${SEEDS.join(',')}`);

		expect(out).toBe(
			"`state` tinyint NOT NULL DEFAULT 0\n'2026-01-02 00:00:00','2026-01-01 03:00:00','1','00:00','2026-01-03 00:00:00','2026-01-01 06:00:00','00:00'"
		);
	});

	it('refuses a file whose rewrite changes a different number of places', () => {
		const text = `${SCHEDULER_DEFAULT}\n${SEEDS.slice(0, 6).join(',')}`;

		expect(() => rewriteInstaller('extensions', text)).toThrow(
			/scheduler-seed-times changed 6 places in installation\/sql\/mysql\/extensions\.sql, expected 7/
		);
	});

	it('refuses a file a release has moved the construct out of', () => {
		expect(() => rewriteInstaller('base', 'no menu key here')).toThrow(
			/menu-unique-prefix changed 0 places/
		);
	});

	it('skips the seed times on a release whose installer has none', () => {
		const rewrite = (release?: string) =>
			rewriteInstaller('extensions', SCHEDULER_DEFAULT, INSTALLER_REWRITES, release);

		expect(rewrite('4.4')).toBe('`state` tinyint NOT NULL DEFAULT 0');
		expect(() => rewrite('6.2')).toThrow(/scheduler-seed-times changed 0 places/);
	});

	it('names an installer file for every rewrite', () => {
		for (const r of INSTALLER_REWRITES) expect(INSTALLER_SQL[r.file]).toMatch(/\.sql$/);
	});
});
