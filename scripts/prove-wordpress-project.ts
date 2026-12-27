// Provisions WordPress projects with their own layout through the engine (plan, then run), on the
// worker's wasm PHP and translator. One row per fixture: the outcome, the first failure verbatim,
// the layout the tree was installed under, and the must-use plugins WordPress loaded.
//
//   bun scripts/prove-wordpress-project.ts --worker <worker> --drupflare <dir> --rom <dir> \
//     --stream-http <dir> --corpus <wp-corpus.yml> --cases bedrock,hpmv4 --cache <dir> --out <rows.json>

import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { bakeDriver } from '../src/bake/driver';
import { renderFrontPage } from '../src/cms/wordpress/front';
import { projectEnvironment } from '../src/cms/wordpress/project';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import type { Policy, ProvisionRequest, Runner, TreeHandle } from '../src/core/types';
import type { EngineHost } from '../src/engine/context';
import { plan } from '../src/engine/plan';
import { run } from '../src/engine/run';
import { createNodeHost } from '../src/hosts/node/store';
import { readTree } from '../src/hosts/node/tree-dir';
import {
	fiberShim,
	standIns,
	workerIni,
	workerInterpreter,
	workerTranslator
} from '../src/hosts/node/worker';
import { createWasmRunner } from '../src/php/runner';
import { readBytes } from '../src/storage/cas';

const MEMORY = 1024 * 1024 * 1024;
const RUN_MS = 60 * 60_000;
// no port: a network domain cannot carry one, and siteurl must match the host a request sends
const ORIGIN = 'http://localhost';

/** Reads the network rows from the translator's database, read-only. */
function networkRows(path: string): Record<string, unknown> {
	const db = new Database(path, { readonly: true });
	const read = (sql: string): unknown => {
		try {
			return db.query(sql).all();
		} catch (error) {
			return `error: ${(error as Error).message}`;
		}
	};
	try {
		return {
			site: read('SELECT id, domain, path FROM wp_site'),
			blogs: read('SELECT blog_id, site_id, domain, path FROM wp_blogs'),
			mainSite: read("SELECT meta_value FROM wp_sitemeta WHERE meta_key = 'main_site'")
		};
	} finally {
		db.close();
	}
}

function flag(name: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at < 0 ? undefined : process.argv[at + 1];
	if (value === undefined) throw new Error(`pass --${name}`);
	return resolve(value);
}

const worker = flag('worker');
const cache = flag('cache');
const out = flag('out');
const cases = process.argv[process.argv.indexOf('--cases') + 1]!.split(',');
mkdirSync(cache, { recursive: true });

interface Pin {
	id: string;
	repo: string;
	sha: string;
	shape: string;
	install: string;
}
const corpus = parse(readFileSync(flag('corpus'), 'utf8')) as { repos: Pin[] };
const fixtures = cases.map((id) => {
	const pin = corpus.repos.find((r) => r.id === id);
	if (pin === undefined) throw new Error(`no pin named ${id} in the corpus`);
	return pin;
});

const host = createNodeHost({ root: join(cache, 'store') }) as EngineHost;
const siblingInput = async (dir: string) => ({
	tree: await readTree(dir, host),
	blobs: host.blobs
});
const driverMap = JSON.parse(
	new TextDecoder().decode(
		(
			await bakeDriver(
				{
					drupflare: await siblingInput(flag('drupflare')),
					rom: await siblingInput(flag('rom')),
					streamHttp: await siblingInput(flag('stream-http'))
				},
				{ cms: 'wordpress' }
			)
		)[0]!.bytes
	)
) as Record<string, string>;
host.wordpressDriver = driverMap;

let translator: Awaited<ReturnType<typeof workerTranslator>> | undefined;
const captured: {
	job: string;
	tree?: string[];
	report?: unknown;
	exitCode?: number;
	stdout?: string;
	stderr?: string;
}[] = [];

const runner: Runner = {
	capabilities: [{ language: 'php', operations: ['install-wordpress', 'activate-wordpress'] }],
	async run(job, tree: TreeHandle, signal) {
		if (translator === undefined) throw new Error('no translator for this case');
		const { shims, disabled } = await standIns(worker, { hostHelpers: true });
		const interpreter = await workerInterpreter(worker, {
			postMountShims: shims,
			shims: [await fiberShim(worker)],
			ini: await workerIni(worker, disabled),
			setup: translator.setup
		});
		const native = createWasmRunner({
			interpreter,
			host,
			clock: Date.now,
			sliceMs: RUN_MS,
			carryRoots: []
		});
		const result = await native.run(job, tree, signal);
		const entry: (typeof captured)[number] = {
			job: job.operation,
			exitCode: result.exitCode,
			stdout: result.stdout?.slice(-2000),
			stderr: result.stderr?.slice(-2000)
		};
		if (job.operation === 'install-wordpress') {
			const manifest = await host.trees.get(tree.digest);
			entry.tree = manifest?.entries.map((e) => e.path).sort();
		}
		const digest = result.outputs['tmp/buildsmith-activate.json'];
		if (digest !== undefined) {
			const bytes = await readBytes(host.blobs, digest);
			entry.report = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array()));
		}
		captured.push(entry);
		return result;
	}
};
host.runner = runner;

const policy: Policy = {
	lock: 'prefer',
	objective: 'latency',
	compression: { mode: 'none' },
	trustScope: 'wp-project-rig',
	budget: defaultBudget('latency')
};

const rows: Record<string, unknown>[] = [];
for (const pin of fixtures) {
	captured.length = 0;
	const started = performance.now();
	const row: Record<string, unknown> = {
		id: pin.id,
		repo: pin.repo,
		sha: pin.sha,
		shape: pin.shape
	};
	const dbPath = join(cache, `translator-${pin.id}-${Date.now()}.sqlite`);
	translator = await workerTranslator(worker, dbPath);
	try {
		const request = {
			kind: 'provision',
			cms: { name: 'wordpress', version: '7.1' },
			target: { os: 'linux', arch: 'x64', runtime: { name: 'php', version: '8.5' } },
			source: { kind: 'git', remote: pin.repo, ref: pin.sha },
			input: {
				site: {
					name: pin.id,
					origin: ORIGIN,
					adminName: 'owner',
					adminMail: 'owner@example.invalid'
				}
			}
		} as unknown as ProvisionRequest;
		const built = await plan(request, { host, policy });
		const receipt = await run(built, host, { onEvent: () => undefined });
		row.outcome = receipt.outcome;
		row.error = receipt.error
			? { code: receipt.error.code, message: receipt.error.message }
			: null;
		row.report = captured.find((c) => c.job === 'activate-wordpress')?.report ?? null;
		const install = captured.find((c) => c.job === 'install-wordpress');
		row.installTree =
			install?.tree?.filter((p) =>
				/^(web\/wp\/wp-load\.php|web\/app\/|wp-content\/db\.php|wp-load\.php|composer\.json|web\/wp-config\.php|wp-config\.php)/.test(
					p
				)
			) ?? null;
		row.installTreeFiles = install?.tree?.length ?? null;
		row.stderrTail =
			captured
				.map((c) => c.stderr)
				.filter(Boolean)
				.pop() ?? null;
		row.relaxations = receipt.relaxations ?? [];
		row.remaining = receipt.remaining ?? [];
		row.network = networkRows(dbPath);
		const wpLoad = (install?.tree ?? [])
			.filter((p) => /(^|\/)wp-load\.php$/.test(p))
			.sort((a, b) => a.length - b.length)[0];
		const core = wpLoad?.replace(/\/?wp-load\.php$/, '') ?? '';
		if (row.error === null && receipt.tree !== undefined) {
			try {
				row.front = await renderFrontPage({
					runner,
					host,
					meter: new BudgetMeter(defaultBudget('latency')),
					maxCalls: 50,
					tree: { digest: receipt.tree },
					origin: ORIGIN,
					core,
					env: projectEnvironment(ORIGIN)
				});
			} catch (error) {
				row.front = { error: (error as Error).message };
			}
		}
	} catch (error) {
		const e = error as { code?: string; message?: string };
		row.outcome = 'threw';
		row.error = { code: e.code ?? 'Error', message: e.message ?? String(error) };
	}
	// every job of the row, in order, with its exit and the tail of its output
	row.jobs = captured.map(({ job, exitCode, stdout, stderr }) => ({
		job,
		exitCode,
		stdout: stdout?.slice(-1500) ?? null,
		stderr: stderr?.slice(-1500) ?? null
	}));
	row.wallMs = Math.round(performance.now() - started);
	rows.push(row);
	console.error(JSON.stringify({ id: pin.id, outcome: row.outcome, error: row.error }));
}
writeFileSync(out, JSON.stringify(rows, null, 2));
