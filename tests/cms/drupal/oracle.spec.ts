/// <reference types="node" />
import { spawn, spawnSync } from 'node:child_process';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeBundle } from '../../../src/cms/drupal/bundle';
import { exportBundle } from '../../../src/cms/drupal/export';
import { provisionDrupal } from '../../../src/cms/drupal/install';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { ExecutionJob, Runner, TreeEntry } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { nativeDbExporter } from '../../../src/hosts/node/db-exporter';
import { createNativeRunner } from '../../../src/hosts/node/runner';
import { putBytes } from '../../../src/storage/cas';

// opt-in: ORACLE=1 ORACLE_TREE=<dir holding web/, vendor/, composer.json, composer.lock>
// optional: ORACLE_PROFILE (default minimal), ORACLE_OUT (write the bundle), ORACLE_COMMIT
const tree = process.env.ORACLE_TREE ?? '';
const phpModules = spawnSync('php', ['-m'], { encoding: 'utf8' }).stdout ?? '';
const enabled =
	process.env.ORACLE === '1' && tree !== '' && existsSync(tree) && /pdo_sqlite/.test(phpModules);

function readTree(
	root: string
): { path: string; bytes?: Uint8Array; target?: string; exec: boolean }[] {
	const out: { path: string; bytes?: Uint8Array; target?: string; exec: boolean }[] = [];
	const walk = (dir: string, rel: string) => {
		for (const name of readdirSync(dir)) {
			const abs = join(dir, name);
			const path = rel === '' ? name : `${rel}/${name}`;
			const stat = lstatSync(abs);
			if (stat.isSymbolicLink()) out.push({ path, target: readlinkSync(abs), exec: false });
			else if (stat.isDirectory()) walk(abs, path);
			else if (stat.isFile()) {
				out.push({
					path,
					bytes: new Uint8Array(readFileSync(abs)),
					exec: (stat.mode & 0o111) !== 0
				});
			}
		}
	};
	walk(root, '');
	return out;
}

describe.skipIf(!enabled)('native Drupal oracle', () => {
	it(
		'provisions a minimal install, exports a bundle and serves the front page',
		async () => {
			const host = createMemoryHost();
			const entries: TreeEntry[] = [];
			for (const file of readTree(tree)) {
				if (file.target !== undefined) {
					entries.push({ path: file.path, mode: '120000', size: 0, target: file.target });
					continue;
				}
				const bytes = file.bytes as Uint8Array;
				entries.push({
					path: file.path,
					mode: file.exec ? '100755' : '100644',
					size: bytes.byteLength,
					digest: await putBytes(host.blobs, bytes)
				});
			}
			const manifest = await host.trees.put(entries);
			const handle = { digest: manifest.digest };

			let treeDir = '';
			const native = createNativeRunner({
				php: 'php',
				tmpRoot: process.env.ORACLE_TMP ?? join(tmpdir(), 'buildsmith-oracle'),
				host,
				keep: true,
				onTree: (dir) => (treeDir = dir)
			});
			let secrets = { adminPassword: '', hashSalt: '', cronKey: '' };
			const runner: Runner = {
				capabilities: native.capabilities,
				run: (job: ExecutionJob, t, signal) => {
					secrets = (job.input as { secrets: typeof secrets }).secrets;
					return native.run(job, t, signal);
				}
			};
			const modules = (process.env.ORACLE_MODULES ?? '').split(',').filter(Boolean);

			const started = Date.now();
			const outcome = await provisionDrupal({
				tree: handle,
				profile: process.env.ORACLE_PROFILE ?? 'minimal',
				site: { name: 'oracle' },
				modules,
				runner,
				host,
				meter: new BudgetMeter(defaultBudget()),
				limits: { memoryBytes: 1024 * 1024 * 1024, deadlineMs: 15 * 60_000 }
			});
			const installSeconds = (Date.now() - started) / 1000;
			expect(outcome.report.tables).toBeGreaterThan(20);

			const exported = await exportBundle({
				tree: handle,
				outputs: outcome.result.outputs,
				databasePath: outcome.databasePath,
				filesRoot: outcome.filesRoot,
				host,
				exporter: nativeDbExporter(),
				header: {
					entryId: 'oracle-minimal',
					commit: process.env.ORACLE_COMMIT ?? '0'.repeat(40),
					phpVersion: outcome.report.phpVersion,
					buildSeconds: installSeconds,
					advisories: null,
					patchesFailed: []
				}
			});
			const bytes = new Uint8Array(await new Response(exported.stream()).arrayBuffer());
			if (process.env.ORACLE_OUT) {
				mkdirSync(dirname(process.env.ORACLE_OUT), { recursive: true });
				writeFileSync(process.env.ORACLE_OUT, bytes);
			}
			const decoded = decodeBundle(bytes);
			const sql = new TextDecoder().decode(
				decoded.sections.find((s) => s.name === 'database.sql')!.bytes
			);
			const createdTables = (sql.match(/^CREATE TABLE /gm) ?? []).length;

			// the installer's own salt is replaced by ours, once, and the cron key is stored as state
			const settings = readFileSync(
				join(treeDir, outcome.webroot, 'sites', outcome.siteDir, 'settings.php'),
				'utf8'
			);
			expect(settings.match(/^\$settings\['hash_salt'\]/gm)).toHaveLength(1);
			expect(settings).toContain(`$settings['hash_salt'] = '${secrets.hashSalt}';`);
			expect(sql).toContain(secrets.cronKey);
			expect(outcome.report.extraModules).toEqual(modules);
			if (modules.includes('history'))
				expect(sql).toContain('CREATE TABLE IF NOT EXISTS "history"');
			// the plaintext never reaches the dump; the bcrypt hash of it appears once
			const adminPassword = secrets.adminPassword;
			expect(sql).not.toContain(adminPassword);
			const hashes = sql.match(/\$2y\$[./A-Za-z0-9$]{50,}/g) ?? [];
			expect(hashes).toHaveLength(1);
			const verify = spawnSync(
				'php',
				[
					'-r',
					'echo password_verify(trim(fgets(STDIN)), $argv[1]) ? "match" : "no match";',
					'--',
					hashes[0]!
				],
				{ input: adminPassword, encoding: 'utf8' }
			);
			expect(verify.stdout).toBe('match');

			// the front page of the installed tree renders
			const web = join(treeDir, outcome.webroot);
			const port = 20_000 + Math.floor(Math.random() * 20_000);
			const server = spawn(
				'php',
				['-S', `127.0.0.1:${port}`, '-t', web, join(web, '.ht.router.php')],
				{ cwd: web, stdio: 'ignore' }
			);
			let status = 0;
			let pageBytes = 0;
			try {
				for (let i = 0; i < 100 && status === 0; i++) {
					try {
						const response = await fetch(`http://127.0.0.1:${port}/`);
						status = response.status;
						pageBytes = (await response.text()).length;
					} catch {
						await new Promise((r) => setTimeout(r, 200));
					}
				}
			} finally {
				server.kill('SIGKILL');
			}
			expect(status).toBe(200);

			const report = {
				installSeconds,
				calls: outcome.calls,
				tablesCounted: outcome.report.tables,
				createTableStatements: createdTables,
				rows: decoded.header.rows,
				packages: decoded.header.packages,
				bundleBytes: bytes.byteLength,
				sectionBytes: Object.fromEntries(
					decoded.sections.map((s) => [s.name, s.bytes.byteLength])
				),
				outputFiles: Object.keys(outcome.result.outputs).length,
				frontPageStatus: status,
				frontPageChars: pageBytes,
				phpVersion: outcome.report.phpVersion,
				extraModules: outcome.report.extraModules,
				treeDir
			};
			console.log(`ORACLE_REPORT ${JSON.stringify(report)}`);
			if (process.env.ORACLE_REPORT)
				writeFileSync(process.env.ORACLE_REPORT, JSON.stringify(report, null, 2));
		},
		20 * 60_000
	);
});
