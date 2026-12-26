/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	type UpdateDrupalOptions,
	type UpdateReport,
	UPDATE_OPERATION,
	updateDrupal
} from '../../../src/cms/drupal/update';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { ExecutionJob, ExecutionResult, Runner } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes, readBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';

const enc = new TextEncoder();
const DB = 'web/sites/default/files/.ht.sqlite';
const RESULT = 'tmp/buildsmith-update.json';
const DEPLOY = 'tmp/buildsmith-deploy.json';
const hasPhp = spawnSync('php', ['-v']).status === 0;

const TREE = {
	'web/autoload.php': '<?php',
	'web/core/includes/update.inc': '<?php',
	[DB]: 'before bytes'
};

function report(extra: Partial<UpdateReport> = {}): UpdateReport {
	return {
		ok: true,
		phpVersion: '8.5.7',
		ran: ['system_post_update_x'],
		failed: [],
		pending: [],
		database: 'sites/default/files/.ht.sqlite',
		configChanges: 0,
		...extra
	};
}

type Deploy = Pick<UpdateReport, 'ran' | 'failed' | 'configChanges'>;

/** A runner that writes the report and the database it would output, and records each job. */
function fakeRunner(
	host: ReturnType<typeof createMemoryHost>,
	jobs: ExecutionJob[],
	body: UpdateReport,
	exit = 0,
	deploy: Deploy = { ran: [], failed: [], configChanges: 0 }
): Runner {
	return {
		capabilities: [{ language: 'php', operations: [UPDATE_OPERATION] }],
		async run(job) {
			jobs.push(job);
			return {
				exitCode: exit,
				done: true,
				wallMs: 1,
				limits: { memoryBytes: job.limits.memoryBytes },
				stderr: exit === 0 ? '' : 'the update hook threw',
				outputs: {
					[RESULT]: await putBytes(host.blobs, enc.encode(JSON.stringify(body))),
					[DEPLOY]: await putBytes(host.blobs, enc.encode(JSON.stringify(deploy))),
					[DB]: await putBytes(host.blobs, enc.encode('updated bytes'))
				}
			} as ExecutionResult;
		}
	};
}

async function setup(body: UpdateReport = report(), exit = 0, deploy?: Deploy) {
	const host = createMemoryHost();
	const { handle } = await makeTree(host, TREE);
	const jobs: ExecutionJob[] = [];
	const options: UpdateDrupalOptions = {
		tree: handle,
		webroot: 'web',
		database: DB,
		runner: fakeRunner(host, jobs, body, exit, deploy),
		host,
		meter: new BudgetMeter(defaultBudget())
	};
	return { host, jobs, options };
}

describe('updateDrupal', () => {
	it('updates, then deploys in a second php job, and returns the new database', async () => {
		const { options, jobs } = await setup();
		const outcome = await updateDrupal(options);
		expect(jobs).toHaveLength(2);
		expect(jobs[1]).toMatchObject({ outputs: [DB, DEPLOY] });
		expect(jobs[0]).toMatchObject({
			operation: UPDATE_OPERATION,
			language: 'php',
			input: { webroot: 'web', siteDir: 'default' },
			outputs: [DB, RESULT]
		});
		expect(outcome.database).not.toBeNull();
		expect(outcome.database).toBe(outcome.result.outputs[DB]);
		expect(outcome.report.ran).toEqual(['system_post_update_x']);
	});

	it('returns no database and keeps the report when an update failed', async () => {
		const { options } = await setup(
			report({
				ok: false,
				ran: [],
				failed: ['system_update_10001'],
				pending: ['system_update_10001']
			})
		);
		const outcome = await updateDrupal(options);
		expect(outcome.database).toBeNull();
		expect(outcome.report.failed).toEqual(['system_update_10001']);
	});

	it('imports the named configuration and reports the deploy hooks it ran', async () => {
		const { host, options, jobs } = await setup(report(), 0, {
			ran: ['shop_deploy_terms'],
			failed: [],
			configChanges: 3
		});
		const { handle } = await makeTree(host, {
			...TREE,
			'config/sync/core.extension.yml': 'module: {}'
		});
		const outcome = await updateDrupal({ ...options, tree: handle, config: 'config/sync' });
		expect(jobs[1]!.input).toMatchObject({ config: 'config/sync' });
		expect(outcome.report.ran).toEqual(['system_post_update_x', 'shop_deploy_terms']);
		expect(outcome.report.configChanges).toBe(3);
		expect(outcome.database).not.toBeNull();
	});

	it('keeps the input database when the config import or a deploy hook fails', async () => {
		const { options } = await setup(report(), 0, {
			ran: [],
			failed: ['Site UUID in source storage does not match the target storage.'],
			configChanges: 1
		});
		const outcome = await updateDrupal(options);
		expect(outcome.database).toBeNull();
		expect(outcome.report.ok).toBe(false);
	});

	it('does not deploy after a failed update', async () => {
		const { options, jobs } = await setup(
			report({ ok: false, pending: ['node_update_10003'] })
		);
		await updateDrupal(options);
		expect(jobs).toHaveLength(1);
	});

	it('refuses a configuration directory the tree does not hold', async () => {
		const { options } = await setup();
		await expect(updateDrupal({ ...options, config: 'config/sync' })).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});

	it('returns no database when an update is left pending behind a dependency', async () => {
		const { options } = await setup(report({ ok: false, pending: ['node_update_10003'] }));
		expect((await updateDrupal(options)).database).toBeNull();
	});

	it('throws ExecutionRequired with the stderr tail when PHP exits with an error', async () => {
		const { options } = await setup(report(), 1);
		await expect(updateDrupal(options)).rejects.toMatchObject({
			code: 'ExecutionRequired'
		});
	});

	it('refuses a path that is not a site database under the web root', async () => {
		const { options } = await setup();
		for (const database of ['web/other.sqlite', 'docroot/sites/default/files/.ht.sqlite']) {
			await expect(updateDrupal({ ...options, database })).rejects.toMatchObject({
				code: 'PolicyDenied'
			});
		}
	});

	it('throws IntegrityMismatch when the tree has no database at the path', async () => {
		const { options } = await setup();
		await expect(
			updateDrupal({ ...options, database: 'web/sites/shop/files/.ht.sqlite' })
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});

	it('loads every module install file before it reads the update list', async () => {
		const { host, options, jobs } = await setup();
		await updateDrupal(options);
		const script = new TextDecoder().decode(
			(await readBytes(host.blobs, jobs[0]!.scriptDigest))!
		);
		expect(script.indexOf("loadInclude($module, 'install')")).toBeGreaterThan(-1);
		expect(script.indexOf("loadInclude($module, 'install')")).toBeLessThan(
			script.indexOf('update_get_update_list()')
		);
	});

	it.skipIf(!hasPhp)('connects a tree with no settings.php to its own database', async () => {
		const { host, options, jobs } = await setup();
		await updateDrupal(options);
		for (const job of jobs) {
			const script = new TextDecoder().decode(
				(await readBytes(host.blobs, job.scriptDigest))!
			);
			const block = script.slice(
				script.indexOf('$settingsFile ='),
				script.indexOf('$classLoader =')
			);
			const root = mkdtempSync(join(tmpdir(), 'buildsmith-settings-'));
			mkdirSync(join(root, 'sites/default'), { recursive: true });
			const run = () =>
				spawnSync(
					'php',
					['-r', `$root = '${root}'; $sitePath = 'sites/default';\n${block}`],
					{ encoding: 'utf8' }
				);
			expect(run().stderr).toBe('');
			const written = readFileSync(join(root, 'sites/default/settings.php'), 'utf8');
			expect(written).toContain("'database' => 'sites/default/files/.ht.sqlite'");
			expect(written).toContain("$settings['hash_salt']");
			// a settings file that already names a database is left as it is
			run();
			expect(readFileSync(join(root, 'sites/default/settings.php'), 'utf8')).toBe(written);
		}
	});

	it.skipIf(!hasPhp)('ships update and deploy entries that php parses', async () => {
		const { host, options, jobs } = await setup();
		await updateDrupal(options);
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-lint-'));
		for (const [index, job] of jobs.entries()) {
			const file = join(dir, `${index}.php`);
			writeFileSync(file, (await readBytes(host.blobs, job.scriptDigest))!);
			const lint = spawnSync('php', ['-l', file], { encoding: 'utf8' });
			expect(lint.stdout).toContain('No syntax errors');
		}
	});
});
