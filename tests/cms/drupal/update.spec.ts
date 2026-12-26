/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
		...extra
	};
}

/** A runner that writes the report and the database it would output, and records each job. */
function fakeRunner(
	host: ReturnType<typeof createMemoryHost>,
	jobs: ExecutionJob[],
	body: UpdateReport,
	exit = 0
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
					[DB]: await putBytes(host.blobs, enc.encode('updated bytes'))
				}
			} as ExecutionResult;
		}
	};
}

async function setup(body: UpdateReport = report(), exit = 0) {
	const host = createMemoryHost();
	const { handle } = await makeTree(host, TREE);
	const jobs: ExecutionJob[] = [];
	const options: UpdateDrupalOptions = {
		tree: handle,
		webroot: 'web',
		database: DB,
		runner: fakeRunner(host, jobs, body, exit),
		host,
		meter: new BudgetMeter(defaultBudget())
	};
	return { host, jobs, options };
}

describe('updateDrupal', () => {
	it('runs one php job on the site database and returns the new database when every update ran', async () => {
		const { options, jobs } = await setup();
		const outcome = await updateDrupal(options);
		expect(jobs).toHaveLength(1);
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

	it.skipIf(!hasPhp)('ships an update entry that php parses', async () => {
		const { host, options, jobs } = await setup();
		await updateDrupal(options);
		const script = await readBytes(host.blobs, jobs[0]!.scriptDigest);
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-lint-'));
		const file = join(dir, 'update.php');
		writeFileSync(file, script!);
		const lint = spawnSync('php', ['-l', file], { encoding: 'utf8' });
		expect(lint.stdout).toContain('No syntax errors');
	});
});
