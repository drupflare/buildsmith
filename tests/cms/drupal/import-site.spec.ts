/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	IMPORT_OPERATION,
	type ImportSiteOptions,
	importSite
} from '../../../src/cms/drupal/import-site';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { Digest } from '../../../src/core/hash';
import type { ExecutionJob, ExecutionResult, Runner } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes, readBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';

const enc = new TextEncoder();
const DB = 'web/sites/default/files/.ht.sqlite';
const SETTINGS = 'web/sites/default/settings.php';
const REPORT = 'tmp/buildsmith-import.json';
const hasPhp = spawnSync('php', ['-v']).status === 0;

const TARGET = {
	'web/autoload.php': '<?php',
	[DB]: 'stock bytes'
};

const ANACHRON = {
	'bin/convert-site.php': '<?php',
	'src/Drupal/Migrate/SiteConverter.php': '<?php',
	'composer.json': '{"autoload":{"files":["src/Php/polyfills.php"]}}',
	'src/Php/polyfills.php': '<?php',
	'tests/convert.php': '<?php'
};

const SOURCE = {
	'modules/contrib/views/views.info.yml': 'name: Views',
	'modules/contrib/views/views.module': '<?php',
	'modules/contrib/views/src/View.php': '<?php',
	'themes/custom/t/t.info.yml': 'type: theme',
	'profiles/site/readme.txt': 'not an extension'
};

const FILES = {
	'logo.png': new Uint8Array([137, 80, 78, 71]),
	'.ht.sqlite': 'uploaded database',
	'css/a.css': 'body {}'
};

interface Run {
	job: ExecutionJob;
	tree: Digest;
}

/** A runner that prints the converter's report and writes the database it would output. */
function fakeRunner(
	host: ReturnType<typeof createMemoryHost>,
	runs: Run[],
	stdout: string,
	exitCode = 0,
	fatal: string | null = null
): Runner {
	return {
		capabilities: [{ language: 'php', operations: [IMPORT_OPERATION] }],
		async run(job, tree) {
			runs.push({ job, tree: tree.digest });
			const report = { exitCode, stdout, fatal, phpVersion: '8.5.7' };
			return {
				exitCode: 0,
				done: true,
				wallMs: 1,
				limits: { memoryBytes: job.limits.memoryBytes },
				stderr: '',
				outputs: {
					[REPORT]: await putBytes(host.blobs, enc.encode(JSON.stringify(report))),
					[DB]: await putBytes(host.blobs, enc.encode('converted bytes')),
					[SETTINGS]: await putBytes(host.blobs, enc.encode('<?php // settings'))
				}
			} as ExecutionResult;
		}
	};
}

async function setup(stdout = '{"version":"11.2"}', exitCode = 0, fatal: string | null = null) {
	const host = createMemoryHost();
	const target = await makeTree(host, TARGET);
	const anachron = await makeTree(host, ANACHRON);
	const source = await makeTree(host, SOURCE);
	const files = await makeTree(host, FILES);
	const runs: Run[] = [];
	const options: ImportSiteOptions = {
		tree: target.handle,
		webroot: 'web',
		database: DB,
		source: { sqlite: enc.encode('source sqlite') },
		sourceTree: source.handle,
		filesTree: files.handle,
		anachron: anachron.handle,
		runner: fakeRunner(host, runs, stdout, exitCode, fatal),
		host,
		meter: new BudgetMeter(defaultBudget())
	};
	return { host, runs, options };
}

async function pathsOf(host: ReturnType<typeof createMemoryHost>, digest: Digest) {
	const manifest = await host.trees.get(digest);
	return (manifest?.entries ?? []).map((entry) => entry.path);
}

describe('importSite', () => {
	it('runs the converter once and returns the converted database and the site tree', async () => {
		const { host, runs, options } = await setup();
		const outcome = await importSite(options);

		expect(runs).toHaveLength(1);
		const { job, tree } = runs[0]!;
		expect(job.operation).toBe(IMPORT_OPERATION);
		expect(job.input).toEqual({
			webroot: 'web',
			siteDir: 'default',
			source: 'tmp/buildsmith-source.sqlite'
		});
		expect(job.outputs).toEqual([DB, SETTINGS, REPORT]);
		expect(await pathsOf(host, tree)).toContain('tmp/buildsmith-source.sqlite');

		expect(outcome.report).toEqual({
			ok: true,
			phpVersion: '8.5.7',
			converter: { version: '11.2' },
			packages: ['modules/contrib/views', 'themes/custom/t'],
			omitted: []
		});
		expect(await readBytes(host.blobs, outcome.database!)).toEqual(
			enc.encode('converted bytes')
		);

		const paths = await pathsOf(host, outcome.tree!);
		expect(paths).toContain('vendor/drupflare/anachron/bin/convert-site.php');
		expect(paths).toContain('vendor/drupflare/anachron/src/Php/polyfills.php');
		expect(paths).toContain('vendor/drupflare/anachron/composer.json');
		expect(paths).not.toContain('vendor/drupflare/anachron/tests/convert.php');
		expect(paths).toContain('web/modules/contrib/views/views.module');
		expect(paths).toContain('web/modules/contrib/views/src/View.php');
		expect(paths).toContain('web/themes/custom/t/t.info.yml');
		expect(paths).not.toContain('web/profiles/site/readme.txt');
		expect(paths).toContain('web/sites/default/files/logo.png');
		expect(paths).toContain('web/sites/default/files/css/a.css');
		const manifest = await host.trees.get(outcome.tree!);
		const db = manifest!.entries.find((entry) => entry.path === DB);
		expect(db?.digest).toBe(outcome.database);
		expect(paths).toContain(SETTINGS);
		expect(paths.some((path) => path.startsWith('tmp/'))).toBe(false);
	});

	it('leaves a cloud key out of the uploaded files and reports it', async () => {
		const { host, options } = await setup();
		const key = '{"type":"service_account","private_key":"x"}';
		const files = await makeTree(host, { ...FILES, 'keys/service-account.json': key });
		const outcome = await importSite({ ...options, filesTree: files.handle });

		const paths = await pathsOf(host, outcome.tree!);
		expect(paths).toContain('web/sites/default/files/css/a.css');
		expect(paths).not.toContain('web/sites/default/files/keys/service-account.json');
		expect(outcome.report.omitted).toEqual([
			{ path: 'keys/service-account.json', files: 1, bytes: key.length, reason: 'credential' }
		]);
	});

	it('returns the report and no database when the converter refuses', async () => {
		const { options } = await setup('{"error":"the target has content","at":"x.php:9"}', 1);
		const outcome = await importSite(options);

		expect(outcome.report.ok).toBe(false);
		expect(outcome.report.converter.error).toBe('the target has content');
		expect(outcome.database).toBeNull();
		expect(outcome.tree).toBeNull();
	});

	it('reports the fatal error when the converter printed no report', async () => {
		const { options } = await setup('', 255, 'Allowed memory size exhausted');
		const outcome = await importSite(options);

		expect(outcome.report.ok).toBe(false);
		expect(outcome.report.converter.error).toBe('Allowed memory size exhausted');
		expect(outcome.database).toBeNull();
	});

	it('converts a dump into the job as a source sql file', async () => {
		const { host, runs, options } = await setup();
		const dump = [
			'CREATE TABLE `node` (`nid` int(10) unsigned NOT NULL, `title` varchar(255) NOT NULL, PRIMARY KEY (`nid`)) ENGINE=InnoDB;',
			"INSERT INTO `node` VALUES (1,'hello');"
		].join('\n');
		const outcome = await importSite({
			...options,
			source: { dump: enc.encode(dump), from: 'mysql' }
		});

		expect(outcome.report.dump).toEqual(expect.objectContaining({ rows: 1, skipped: 0 }));
		expect(runs[0]!.job.input).toEqual(
			expect.objectContaining({ sql: 'tmp/buildsmith-source.sql' })
		);
		const sql = await host.trees.get(runs[0]!.tree);
		const entry = sql!.entries.find((e) => e.path === 'tmp/buildsmith-source.sql');
		const text = new TextDecoder().decode((await readBytes(host.blobs, entry!.digest!))!);
		expect(text).toContain('CREATE TABLE');
		expect(text).toContain("'hello'");
	});

	it('refuses a database path that is not a site database', async () => {
		const { options } = await setup();
		await expect(
			importSite({ ...options, database: 'web/other.sqlite' })
		).rejects.toMatchObject({
			code: 'PolicyDenied'
		});
	});

	it('refuses a target with no database at the path it names', async () => {
		const { host, options } = await setup();
		const bare = await makeTree(host, { 'web/autoload.php': '<?php' });
		await expect(importSite({ ...options, tree: bare.handle })).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
	});

	it('refuses an anachron tree without the site converter', async () => {
		const { host, options } = await setup();
		const bare = await makeTree(host, { 'composer.json': '{}' });
		await expect(importSite({ ...options, anachron: bare.handle })).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});

	it('writes a script that parses as php', async () => {
		const { host, runs, options } = await setup();
		await importSite(options);
		if (!hasPhp) return;
		const script = await readBytes(host.blobs, runs[0]!.job.scriptDigest);
		const dir = mkdtempSync(join(tmpdir(), 'import-site-'));
		const file = join(dir, 'import.php');
		writeFileSync(file, script!);
		const lint = spawnSync('php', ['-l', file], { encoding: 'utf8' });
		expect(lint.status, lint.stdout + lint.stderr).toBe(0);
	});
});
