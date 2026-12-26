/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	classifyPass,
	planDrupalUpdate,
	runDrupalConfigStep,
	runDrupalUpdateUnit,
	type ConfigStepRun,
	type StepsRun,
	type UpdateUnitRun
} from '../../../src/cms/drupal/steps-update';
import { UPDATE_OPERATION } from '../../../src/cms/drupal/update';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { Digest } from '../../../src/core/hash';
import type { ExecutionJob, ExecutionResult, Runner } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes, readBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';

const enc = new TextEncoder();
const DB = 'web/sites/default/files/.ht.sqlite';
const PLAN_JSON = 'tmp/buildsmith-steps-plan.json';
const UNIT_JSON = 'tmp/buildsmith-steps-unit.json';
const CONFIG_JSON = 'tmp/buildsmith-steps-config.json';
const hasPhp = spawnSync('php', ['-v']).status === 0;

const TREE = {
	'web/autoload.php': '<?php',
	'web/core/includes/update.inc': '<?php',
	[DB]: 'before bytes',
	'config/sync/core.extension.yml': 'module: {}'
};

type Respond = (job: ExecutionJob) => { report: unknown; exit?: number; db?: string };

/** A runner that answers each job with the report and database the respond callback gives. */
function fakeRunner(
	host: ReturnType<typeof createMemoryHost>,
	jobs: ExecutionJob[],
	respond: Respond
): Runner {
	return {
		capabilities: [{ language: 'php', operations: [UPDATE_OPERATION] }],
		async run(job) {
			jobs.push(job);
			const { report, exit = 0, db = 'after bytes' } = respond(job);
			const outputs: Record<string, Digest> = {
				[job.outputs.find((path) => path.endsWith('.json'))!]: await putBytes(
					host.blobs,
					enc.encode(JSON.stringify(report))
				)
			};
			if (job.outputs.includes(DB)) outputs[DB] = await putBytes(host.blobs, enc.encode(db));
			return {
				exitCode: exit,
				done: true,
				wallMs: 1,
				limits: { memoryBytes: job.limits.memoryBytes },
				stderr: exit === 0 ? '' : 'the step threw',
				outputs
			} as ExecutionResult;
		}
	};
}

async function setup(respond: Respond, files: Record<string, string> = TREE) {
	const host = createMemoryHost();
	const { handle } = await makeTree(host, files);
	const jobs: ExecutionJob[] = [];
	const run: StepsRun = {
		tree: handle,
		webroot: 'web',
		database: DB,
		runner: fakeRunner(host, jobs, respond),
		host,
		meter: new BudgetMeter(defaultBudget())
	};
	return { host, jobs, run };
}

const PLAN_REPORT = {
	ok: true,
	drupalVersion: '11.4.14',
	digest: 'abcdef0123',
	updates: [
		{
			fn: 'probe_update_10001',
			module: 'probe',
			number: 10001,
			depMap: [],
			expectSchema: null,
			seedSchema: 10000
		},
		{
			fn: 'probe_update_10002',
			module: 'probe',
			number: 10002,
			depMap: [],
			expectSchema: 10001,
			seedSchema: null
		}
	],
	postUpdates: ['probe_post_update_mark'],
	deployHooks: ['probe_deploy_names'],
	blocked: { probe_update_10003: ['missing_module'] }
};

const UNIT: UpdateUnitRun['unit'] = {
	kind: 'update',
	fn: 'probe_update_10001',
	module: 'probe',
	number: 10001,
	depMap: [],
	expectSchema: null,
	seedSchema: 10000
};

describe('planDrupalUpdate', () => {
	it('returns the plan from one read-only php job that writes no database', async () => {
		const { jobs, run } = await setup(() => ({ report: PLAN_REPORT }));
		const plan = await planDrupalUpdate(run);
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({
			operation: UPDATE_OPERATION,
			language: 'php',
			outputs: [PLAN_JSON]
		});
		expect(jobs[0]!.input).toEqual({ webroot: 'web', siteDir: 'default' });
		expect(plan).toEqual({
			drupalVersion: '11.4.14',
			digest: 'abcdef0123',
			updates: PLAN_REPORT.updates,
			postUpdates: ['probe_post_update_mark'],
			deployHooks: ['probe_deploy_names'],
			blocked: { probe_update_10003: ['missing_module'] }
		});
	});

	it('throws ExecutionRequired with the php error when the plan cannot be built', async () => {
		const { run } = await setup(() => ({
			report: { ok: false, error: 'RemovedPostUpdateNameException: gone' }
		}));
		await expect(planDrupalUpdate(run)).rejects.toMatchObject({ code: 'ExecutionRequired' });
	});

	it('refuses a database path that is not a site database before running php', async () => {
		const { jobs, run } = await setup(() => ({ report: PLAN_REPORT }));
		await expect(
			planDrupalUpdate({ ...run, database: 'web/other.sqlite' })
		).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		expect(jobs).toHaveLength(0);
	});
});

describe('runDrupalUpdateUnit', () => {
	const unitRun = (run: StepsRun, extra: Partial<UpdateUnitRun> = {}): UpdateUnitRun => ({
		...run,
		digest: 'abcdef0123',
		unit: UNIT,
		...extra
	});

	it('returns a partial pass with its sandbox and the tree the database was written to', async () => {
		const { jobs, run, host } = await setup(() => ({
			report: {
				ok: true,
				finished: 0.5,
				sandbox: 'c2FuZGJveA==',
				message: 'pass 1',
				error: null,
				refused: null,
				abort: []
			},
			db: 'pass one bytes'
		}));
		const step = await runDrupalUpdateUnit(unitRun(run));
		expect(step.outcome).toBe('partial');
		expect(step.finished).toBe(0.5);
		expect(step.sandbox).toBe('c2FuZGJveA==');
		expect(step.message).toBe('pass 1');
		expect(step.error).toBeNull();
		expect(step.tree.digest).not.toBe(run.tree.digest);
		const written = await host.trees.get(step.tree.digest);
		expect(written?.entries.find((entry) => entry.path === DB)?.size).toBe(
			'pass one bytes'.length
		);
		expect(jobs[0]!.input).toMatchObject({
			kind: 'update',
			fn: 'probe_update_10001',
			digest: 'abcdef0123',
			sandbox: null
		});
		expect(jobs[0]!.outputs).toEqual([DB, UNIT_JSON]);
	});

	it('passes the stored sandbox to the next pass and reports a finished unit with no sandbox', async () => {
		const { jobs, run } = await setup(() => ({
			report: {
				ok: true,
				finished: 1,
				sandbox: null,
				message: null,
				error: null,
				refused: null,
				abort: []
			}
		}));
		const step = await runDrupalUpdateUnit(unitRun(run, { sandbox: 'c2FuZGJveA==' }));
		expect(jobs[0]!.input).toMatchObject({ sandbox: 'c2FuZGJveA==' });
		expect(step).toMatchObject({ outcome: 'done', finished: 1, sandbox: null });
	});

	it('keeps the input tree when the plan is stale', async () => {
		const { run } = await setup(() => ({
			report: {
				ok: false,
				finished: 0,
				sandbox: null,
				message: null,
				error: 'plan again',
				refused: 'stale-plan',
				abort: []
			}
		}));
		const step = await runDrupalUpdateUnit(unitRun(run));
		expect(step).toMatchObject({ outcome: 'refused', error: 'plan again' });
		expect(step.tree).toEqual(run.tree);
	});

	it('keeps the input tree and names the unit when the pass aborts without a message', async () => {
		const { run } = await setup(() => ({
			report: {
				ok: false,
				finished: 0,
				sandbox: null,
				message: null,
				error: null,
				refused: null,
				abort: ['probe_update_10001']
			}
		}));
		const step = await runDrupalUpdateUnit(unitRun(run));
		expect(step).toMatchObject({ outcome: 'aborted', error: 'probe_update_10001 aborted' });
		expect(step.tree).toEqual(run.tree);
	});

	it('throws ExecutionRequired when php exits with an error', async () => {
		const { run } = await setup(() => ({ report: {}, exit: 255 }));
		await expect(runDrupalUpdateUnit(unitRun(run))).rejects.toMatchObject({
			code: 'ExecutionRequired'
		});
	});

	it('refuses a database path that is not a site database', async () => {
		const { jobs, run } = await setup(() => ({ report: {} }));
		const bad = { ...run, database: 'web/sites/a/b.sqlite', digest: 'x', unit: UNIT };
		await expect(runDrupalUpdateUnit(bad)).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		expect(jobs).toHaveLength(0);
	});
});

describe('classifyPass', () => {
	const base = { ok: true, finished: 1, refused: null, abort: [] as string[] };

	it('orders a refusal before an abort, and an abort before a partial pass', () => {
		expect(classifyPass({ ...base, ok: false, refused: 'stale-plan' })).toBe('refused');
		expect(classifyPass({ ...base, ok: false, abort: ['f'] })).toBe('aborted');
		expect(classifyPass({ ...base, ok: true, abort: ['f'] })).toBe('aborted');
		expect(classifyPass({ ...base, finished: 0.25 })).toBe('partial');
		expect(classifyPass(base)).toBe('done');
	});
});

describe('runDrupalConfigStep', () => {
	const configRun = (run: StepsRun, extra: Partial<ConfigStepRun> = {}): ConfigStepRun => ({
		...run,
		config: 'config/sync',
		...extra
	});

	it('sends the directory and a budget of 10 by default, and commits the database', async () => {
		const { jobs, run, host } = await setup(() => ({
			report: { ok: true, phase: 'running', processed: 10, remaining: 3, errors: [] },
			db: 'config bytes'
		}));
		const step = await runDrupalConfigStep(configRun(run));
		expect(jobs[0]!.input).toEqual({
			webroot: 'web',
			siteDir: 'default',
			config: 'config/sync',
			budget: 10
		});
		expect(jobs[0]!.outputs).toEqual([DB, CONFIG_JSON]);
		expect(step).toMatchObject({ phase: 'running', processed: 10, remaining: 3, errors: [] });
		expect(step.tree.digest).not.toBe(run.tree.digest);
		const written = await host.trees.get(step.tree.digest);
		expect(written?.entries.find((entry) => entry.path === DB)?.size).toBe(
			'config bytes'.length
		);
	});

	it('keeps the input tree when the import fails', async () => {
		const { run } = await setup(() => ({
			report: {
				ok: false,
				phase: 'failed',
				processed: 0,
				remaining: 4,
				errors: ['Site UUID mismatch']
			}
		}));
		const step = await runDrupalConfigStep(configRun(run, { budget: 3 }));
		expect(step).toMatchObject({ phase: 'failed', errors: ['Site UUID mismatch'] });
		expect(step.tree).toEqual(run.tree);
	});

	it('refuses a budget below 1 before running php', async () => {
		const { jobs, run } = await setup(() => ({ report: {} }));
		await expect(runDrupalConfigStep(configRun(run, { budget: 0 }))).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
		expect(jobs).toHaveLength(0);
	});

	it('refuses a tree without the configuration directory', async () => {
		const files = Object.fromEntries(
			Object.entries(TREE).filter(([path]) => !path.startsWith('config/'))
		);
		const { run } = await setup(() => ({ report: {} }), files);
		await expect(runDrupalConfigStep(configRun(run))).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});
});

describe.skipIf(!hasPhp)('step scripts', () => {
	it('every script of the plan, unit and config steps passes php -l', async () => {
		const { jobs, run, host } = await setup((job) => ({
			report: job.outputs.includes(PLAN_JSON)
				? PLAN_REPORT
				: job.outputs.includes(UNIT_JSON)
					? {
							ok: true,
							finished: 1,
							sandbox: null,
							message: null,
							error: null,
							refused: null,
							abort: []
						}
					: { ok: true, phase: 'done', processed: 0, remaining: 0, errors: [] }
		}));
		await planDrupalUpdate(run);
		await runDrupalUpdateUnit({ ...run, digest: 'x', unit: UNIT });
		await runDrupalConfigStep({ ...run, config: 'config/sync' });
		const dir = mkdtempSync(join(tmpdir(), 'steps-php-'));
		for (const [index, job] of jobs.entries()) {
			const bytes = await readBytes(host.blobs, job.scriptDigest);
			const file = join(dir, `script-${index}.php`);
			writeFileSync(file, bytes!);
			const lint = spawnSync('php', ['-l', file], { encoding: 'utf8' });
			expect(lint.stdout + lint.stderr).toContain('No syntax errors');
		}
		expect(jobs).toHaveLength(3);
	});

	it('keeps the message a deploy hook returns', async () => {
		const { jobs, run, host } = await setup(() => ({
			report: {
				ok: true,
				finished: 1,
				sandbox: null,
				message: null,
				error: null,
				refused: null,
				abort: []
			}
		}));
		await runDrupalUpdateUnit({ ...run, digest: 'x', unit: UNIT });
		const script = new TextDecoder().decode(
			(await readBytes(host.blobs, jobs[0]!.scriptDigest))!
		);
		const from = script.indexOf('function buildsmith_steps_settle');
		const settle = script.slice(from, script.indexOf('\n}\n', from) + 3);
		const branch = script.slice(
			script.indexOf("elseif ($kind === 'deploy')"),
			script.lastIndexOf('else {', script.indexOf('unknown-kind'))
		);
		const harness = [
			settle,
			'$deployRegistry = new class { function registerInvokedUpdates($a) {} };',
			"function probe_deploy_x(array &$sandbox) { return 'rebuilt 3 terms'; }",
			"$kind = 'deploy'; $fn = 'probe_deploy_x';",
			"$context = ['sandbox' => [], 'results' => [], 'finished' => 1];",
			"$out = ['ok' => false, 'finished' => 0.0, 'message' => null, 'error' => null, 'abort' => []];",
			`if (false) {} ${branch}`,
			"echo $out['message'];"
		].join('\n');
		const ran = spawnSync('php', ['-r', harness], { encoding: 'utf8' });
		expect(ran.stderr).toBe('');
		expect(ran.stdout).toBe('rebuilt 3 terms');
	});
});
