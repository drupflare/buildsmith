// Boots one legacy Drupal distribution on a Drupal 11 core tree. The distribution's make plan is
// materialized under web/, anachron's rewrites run over those legacy extensions only, the tree is
// installed on the worker's php-wasm build through its Durable Object driver, the profile's legacy
// modules are enabled one at a time, and the front page is requested. Writes one JSON row.
//
//   bun scripts/prove-boot.ts --id panopoly [--base <d11 tree>] \
//     --worker <worker checkout> --source <checkout> --make <make path> --profile panopoly \
//     --sha <commit> --out <row.json>
//
// The base tree holds Drupal 11 core, vendor/ and web/ with anachron registered in its autoloader.
// Without --base the engine builds it under the work directory from the stock core release.
// The profile directory of the checkout (site/profiles/<profile> unless --overlay names another)
// is copied under web/profiles.

import { execFileSync } from 'node:child_process';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	writeFileSync
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parse as parseYaml } from 'yaml';
import { coalesceTree } from '../src/cms/drupal/coalesce';
import { provisionDrupal } from '../src/cms/drupal/install';
import { STOCK_VERSION } from '../src/cms/drupal/project/stock';
import { guardedFetch } from '../src/composer/http';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import { isBuildsmithError } from '../src/core/errors';
import type {
	ExecutionJob,
	Host,
	Policy,
	ProvisionRequest,
	Runner,
	TreeEntry,
	TreeHandle
} from '../src/core/types';
import { plan, run } from '../src/engine';
import type { EngineHost } from '../src/engine/context';
import { publicHttpsRemote } from '../src/git/transport/http';
import { createMemoryHost } from '../src/hosts/memory';
import { materialize } from '../src/make/materialize';
import { makePlan, type MakePlan, type PlanEntry } from '../src/make/plan';
import { resolveMake } from '../src/make/resolve';
import { overlayOutputs, type PhpRun } from '../src/php/job';
import { putBytes, readBytes } from '../src/storage/cas';
import {
	pageScript,
	probeTarget,
	servedTree,
	visit,
	wasmInterpreter,
	wasmRunner,
	WORKER_DATABASE
} from './wasm-drupal';

const RUN_MS = 15 * 60_000;
const MEMORY = 1024 * 1024 * 1024;
/** The anachron release the built base requires. Its autoloader files load with the base. */
const BASE_ANACHRON = '^0.3.0';

/**
 * Base-tree paths the distribution replaces: its profile and site state. Contrib modules stay, since
 * the base autoloader names some of them.
 */
const BASE_SKIP =
	/^web\/profiles\/|^web\/sites\/(?!default\/default\.(settings\.php|services\.yml))/;

interface Row {
	id: string;
	sha: string | null;
	profile: string;
	/** Versions of the base tree when it was built here rather than read from --base. */
	base?: { core?: string; anachron?: string };
	/** Profile dependencies that no directory in the tree provides. */
	missingModules?: string[];
	legacy: {
		applied: boolean;
		changed: number;
		refused: number;
		notes: string[];
		renamed: string[];
	};
	warnings: string[];
	patchesApplied: number;
	patchesFailed: { package: string; description: string; reason?: string }[];
	installed: boolean;
	tables: number;
	phpVersion: string | null;
	legacyModules: { total: number; enabled: number };
	failedModules: { module: string; file: string; line: number; message: string }[];
	frontPageStatus: number | null;
	frontPageLocation: string | null;
	firstError: string | null;
	calls: number;
	seconds: number;
}

function flag(name: string): string | undefined {
	const at = process.argv.indexOf(`--${name}`);
	return at < 0 ? undefined : process.argv[at + 1];
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Stores every file and link under `root` that `keep` accepts, at its path under `prefix`. */
async function storeDir(
	host: Host,
	root: string,
	prefix: string,
	keep: (rel: string) => boolean = () => true
): Promise<TreeEntry[]> {
	const files: { path: string; abs: string }[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const abs = join(dir, name);
			const rel = relative(root, abs);
			if (lstatSync(abs).isDirectory()) walk(abs);
			else if (keep(rel)) files.push({ path: prefix + rel, abs });
		}
	};
	if (existsSync(root)) walk(root);
	const out: TreeEntry[] = [];
	for (const file of files) {
		const stat = lstatSync(file.abs);
		if (stat.isSymbolicLink()) {
			out.push({ path: file.path, mode: '120000', size: 0, target: readlinkSync(file.abs) });
			continue;
		}
		const bytes = new Uint8Array(readFileSync(file.abs));
		out.push({
			path: file.path,
			mode: (stat.mode & 0o111) !== 0 ? '100755' : '100644',
			size: bytes.byteLength,
			digest: await putBytes(host.blobs, bytes)
		});
	}
	return out;
}

/** Passes each runner call through and keeps the first PHP fatal it printed, with its exit code. */
function recorder(native: Runner, failures: string[]): Runner {
	return {
		capabilities: native.capabilities,
		async run(job: ExecutionJob, tree: TreeHandle, signal: AbortSignal) {
			const result = await native.run(job, tree, signal);
			const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
			const line = text
				.split('\n')
				.find((l) => /Fatal error|Parse error|Uncaught|Exception|Error: /.test(l));
			if (result.exitCode !== 0 || line !== undefined) {
				const tail = text.trim().slice(-400);
				failures.push(
					`${job.operation} exit ${result.exitCode}: ${line?.trim() ?? `no fatal line; tail: ${tail}`}`
				);
			}
			return result;
		}
	};
}

/** The plan with every entry placed under web/; core is left to the base tree. */
function underWeb(plan: MakePlan): MakePlan {
	const place = (entry: PlanEntry): PlanEntry => ({
		...entry,
		destination: `web/${entry.destination}`
	});
	return {
		...plan,
		core: undefined,
		projects: plan.projects.map(place),
		libraries: plan.libraries.map(place)
	};
}

/** PHP that enables each legacy module on its own, so one failure does not hide the rest. */
function enablePhp(modules: string[]): string {
	return `$enabled = [];
$failed = [];
foreach (json_decode('${JSON.stringify(modules)}', true) as $module) {
	try {
		if (!\\Drupal::moduleHandler()->moduleExists($module)) {
			\\Drupal::service('module_installer')->install([$module]);
		}
		$enabled[] = $module;
	} catch (\\Throwable $e) {
		$failed[] = ['module' => $module, 'file' => $e->getFile(), 'line' => $e->getLine(), 'message' => $e->getMessage()];
	}
}
file_put_contents('sites/default/settings.php', "\\n\\$settings['anachron_legacy_field_access'] = true;\\n", FILE_APPEND);
echo 'BUILDSMITH_LEGACY ' . json_encode(['enabled' => $enabled, 'failed' => $failed], JSON_UNESCAPED_SLASHES) . "\\n";
`;
}

/**
 * Builds the base tree through the engine: the stock Drupal core release, with vendor/ generated
 * by Buildsmith's composer code and the anachron package in its autoloader. The site the install
 * leaves is dropped later by BASE_SKIP. Job trees stay under `work`.
 */
async function buildBase(
	host: EngineHost,
	work: string,
	id: string,
	worker: string
): Promise<{ entries: TreeEntry[]; core?: string; anachron?: string }> {
	const db = new DatabaseSync(join(work, id, 'base.sqlite'));
	const interpreter = await wasmInterpreter(worker, db);
	const target = await probeTarget(interpreter);
	host.runner = wasmRunner(interpreter, host);
	host.drupalDatabase = WORKER_DATABASE;
	const request: ProvisionRequest = {
		kind: 'provision',
		cms: { name: 'drupal', version: STOCK_VERSION },
		target: {
			os: 'linux',
			arch: 'x64',
			runtime: { name: 'php', version: target.phpVersion, extensions: target.extensions }
		},
		input: {
			site: { name: `prove ${id} base` },
			project: {
				kind: 'stock',
				profile: 'minimal',
				require: { 'drupflare/anachron': BASE_ANACHRON, 'drupflare/rom': '0.*' }
			}
		}
	};
	const policy: Policy = {
		lock: 'prefer',
		objective: 'latency',
		compression: { mode: 'none' },
		trustScope: 'prove-boot',
		budget: defaultBudget('latency')
	};
	const receipt = await run(await plan(request, { host, policy }), host);
	if (receipt.outcome !== 'complete' || receipt.tree === undefined) {
		throw new Error(
			`the base build ${receipt.outcome}: ${receipt.error?.message ?? 'no tree'}`
		);
	}
	const manifest = await host.trees.get(receipt.tree);
	if (manifest === null) throw new Error('the base tree is not in the store');
	const version = (name: string) => receipt.selected.find((s) => s.name === name)?.version;
	return {
		entries: manifest.entries,
		core: version('drupal/core'),
		anachron: version('drupflare/anachron')
	};
}

async function boot(
	id: string,
	work: string,
	base: string | undefined,
	worker: string
): Promise<Row> {
	const started = Date.now();
	const profile = flag('profile') ?? '';
	const source = flag('source') ?? '';
	const row: Row = {
		id,
		sha: flag('sha') ?? null,
		profile,
		legacy: {
			applied: false,
			changed: 0,
			refused: 0,
			notes: [],
			renamed: []
		},
		warnings: [],
		patchesApplied: 0,
		patchesFailed: [],
		installed: false,
		tables: 0,
		phpVersion: null,
		legacyModules: { total: 0, enabled: 0 },
		failedModules: [],
		frontPageStatus: null,
		frontPageLocation: null,
		firstError: null,
		calls: 0,
		seconds: 0
	};
	const failures: string[] = [];
	const host = createMemoryHost() as EngineHost;
	const db = new DatabaseSync(join(work, id, 'site.sqlite'));
	const interpreter = await wasmInterpreter(worker, db);
	host.drupalDatabase = WORKER_DATABASE;
	const runner = recorder(wasmRunner(interpreter, host), failures);
	const env: PhpRun = { runner, host, meter: new BudgetMeter(defaultBudget()) };

	try {
		let baseEntries: TreeEntry[];
		if (base === undefined) {
			const built = await buildBase(host, work, id, worker);
			baseEntries = built.entries;
			row.base = { core: built.core, anachron: built.anachron };
		} else {
			baseEntries = await storeDir(host, base, '');
		}
		const resolved = await resolveMake(flag('make') ?? '', {
			read: async (path) =>
				path.startsWith('https://')
					? new TextDecoder().decode(
							(await guardedFetch(host, path, {
								meter: new BudgetMeter(defaultBudget('latency')),
								allowRemote: publicHttpsRemote,
								maxBytes: 1 << 20
							}))!.bytes
						)
					: readFileSync(join(source, path), 'utf8')
		});
		const made = await materialize({
			plan: underWeb(makePlan(resolved)),
			host,
			policy: { patches: { mode: 'apply', onFailure: 'tolerate' } },
			patchSources: async (path) => new Uint8Array(readFileSync(join(source, path)))
		});
		row.warnings = made.warnings.map((w) => `${w.name}: ${w.reason}`);
		row.patchesApplied = made.patches.filter((p) => p.status === 'applied').length;
		row.patchesFailed = made.patches
			.filter((p) => p.status === 'failed')
			.map((p) => ({ package: p.package, description: p.description, reason: p.reason }));

		const overlayDir = flag('overlay') ?? `site/profiles/${profile}`;
		const overlay = await storeDir(host, join(source, overlayDir), `web/profiles/${profile}/`);
		const extension = await host.trees.put([...made.manifest.entries, ...overlay]);
		const rewritten = await coalesceTree({
			tree: { digest: extension.digest },
			host,
			meter: new BudgetMeter(defaultBudget())
		});
		const report = rewritten.report;
		row.legacy = {
			applied: report.legacyFiles > 0,
			changed: report.changed.length,
			refused: report.refused.length,
			notes: report.refused.slice(0, 10).map((r) => `${r.file}: ${r.reason}`),
			renamed: report.moved.map((m) => `${m.from}>${m.module}`)
		};
		const rewrittenManifest = await host.trees.get(rewritten.tree.digest);
		if (rewrittenManifest === null) throw new Error('the rewritten tree is not in the store');

		// a module the distribution ships replaces the base copy whole, or the two majors mix
		const shipped = new Set(
			rewrittenManifest.entries.flatMap(
				(e) => /^web\/(?:modules|themes)\/(?:contrib\/)?[^/]+\//.exec(e.path)?.[0] ?? []
			)
		);
		const owned = (rel: string) =>
			shipped.has(/^web\/(?:modules|themes)\/(?:contrib\/)?[^/]+\//.exec(rel)?.[0] ?? '');
		const merged = new Map<string, TreeEntry>();
		for (const entry of baseEntries) {
			if (!BASE_SKIP.test(entry.path) && !owned(entry.path)) merged.set(entry.path, entry);
		}
		for (const entry of rewrittenManifest.entries) merged.set(entry.path, entry);
		// modules the distribution depends on that drupal 11 core no longer ships
		for (const [name, version] of Object.entries(report.requires)) {
			const project = name.slice('drupal/'.length);
			const into = join(work, id, 'contrib');
			mkdirSync(into, { recursive: true });
			const response = await fetch(
				`https://ftp.drupal.org/files/projects/${project}-${version}.tar.gz`
			);
			if (!response.ok) throw new Error(`${name} ${version}: HTTP ${response.status}`);
			const archive = join(into, `${project}.tar.gz`);
			writeFileSync(archive, new Uint8Array(await response.arrayBuffer()));
			execFileSync('tar', ['-xzf', archive, '-C', into]);
			const prefix = `web/modules/contrib/${project}/`;
			for (const entry of await storeDir(host, join(into, project), prefix))
				merged.set(entry.path, entry);
		}
		// converted info files name no core requirement; the install reads them before settings load
		const switches = [
			...(report.legacyFiles > 0
				? ["$GLOBALS['conf']['anachron_ignore_core_requirement'] = true;"]
				: []),
			...(report.renameCoreCollisions
				? ["$GLOBALS['conf']['anachron_rename_core_collisions'] = true;"]
				: [])
		];
		if (switches.length > 0) {
			// the switches must be set before anything loads the autoloader
			const autoload = merged.get('web/autoload.php');
			const originalEntry = baseEntries.find((e) => e.path === 'web/autoload.php');
			const original = originalEntry?.digest
				? new TextDecoder().decode(await readBytes(host.blobs, originalEntry.digest))
				: '';
			if (autoload === undefined || !original.startsWith('<?php'))
				throw new Error('web/autoload.php does not start with <?php');
			const text = `<?php\n${switches.join('\n')}${original.slice(5)}`;
			const bytes = new TextEncoder().encode(text);
			merged.set('web/autoload.php', {
				...autoload,
				size: bytes.byteLength,
				digest: await putBytes(host.blobs, bytes)
			});
		}
		const tree = await host.trees.put([...merged.values()]);

		// the converted .info.yml carries the Drupal 11 names, such as menu_ui for menu
		const info = rewrittenManifest.entries.find(
			(e) => e.path === `web/profiles/${profile}/${profile}.info.yml`
		);
		const bytes = info?.digest ? await readBytes(host.blobs, info.digest) : null;
		const declared = bytes
			? ((parseYaml(new TextDecoder().decode(bytes)) as { dependencies?: string[] })
					.dependencies ?? [])
			: [];
		const present = new Set(
			[...merged.keys()].flatMap((path) => /([a-z0-9_]+)\.info\.yml$/.exec(path)?.[1] ?? [])
		);
		const names = [...new Set(declared.map((name) => name.split(':').pop()!.split(' ')[0]!))];
		row.missingModules = names.filter((name) => !present.has(name));
		const coreModule = (name: string) => `web/core/modules/${name}/`;
		const legacy = names.filter(
			(name) =>
				present.has(name) && !baseEntries.some((e) => e.path.startsWith(coreModule(name)))
		);
		row.legacyModules.total = legacy.length;

		const outcome = await provisionDrupal({
			tree: { digest: tree.digest },
			// a distribution profile hides its own modules unless it is the installed profile
			profile,
			site: { name: `prove ${id}` },
			database: WORKER_DATABASE,
			postInstall: enablePhp(legacy),
			runner,
			host,
			meter: new BudgetMeter(defaultBudget()),
			limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS }
		});
		row.installed = true;
		row.tables = outcome.report.tables;
		row.phpVersion = outcome.report.phpVersion;
		row.calls += outcome.calls;

		const line = (outcome.result.stdout ?? '')
			.split('\n')
			.find((l) => l.startsWith('BUILDSMITH_LEGACY '));
		if (line !== undefined) {
			const report = JSON.parse(line.slice('BUILDSMITH_LEGACY '.length)) as {
				enabled: string[];
				failed: Row['failedModules'];
			};
			row.legacyModules.enabled = report.enabled.length;
			row.failedModules = report.failed;
		}

		// a converted info file names no core requirement, which a web request would refuse
		const manifest = await host.trees.get(tree.digest);
		if (manifest === null) throw new Error('the merged tree is not in the store');
		const installed = await host.trees.put(
			(await overlayOutputs(host, manifest, outcome.result.outputs)).entries
		);
		const served = await servedTree(
			installed,
			outcome.webroot,
			"$settings['anachron_legacy_field_access'] = true;\n$settings['anachron_ignore_core_requirement'] = TRUE;\n",
			host
		);
		const page = await visit(env, served, pageScript(outcome.webroot, '/', undefined, false));
		row.frontPageStatus = (page.status as number | undefined) ?? null;
		row.frontPageLocation = (page.location as string | null | undefined) ?? null;
		db.close();
	} catch (error) {
		row.firstError = isBuildsmithError(error)
			? `${error.code}: ${error.message}`
			: messageOf(error);
	}
	row.firstError = failures[0] ?? row.firstError;
	row.seconds = (Date.now() - started) / 1000;
	return row;
}

const id = flag('id');
const out = flag('out');
const base = flag('base');
if (!id || !out) {
	throw new Error(
		'usage: --id <fixture> --out <row.json> --worker <checkout> [--base <d11 tree>] --source <checkout> --make <path> --profile <name>'
	);
}
const work = flag('work') ?? join(process.cwd(), 'work');
mkdirSync(join(work, id), { recursive: true });
const worker = resolve(flag('worker') ?? '');
const row = await boot(id, work, base, worker);
writeFileSync(out, `${JSON.stringify(row, null, 2)}\n`);
console.log(JSON.stringify(row));
