// Installs Joomla 6 on the worker's wasm interpreter and then each extension package through
// Joomla's installer, one fixture at a time, and writes one JSON row per fixture. Each fixture gets
// a fresh translator database and a fresh core install, so a failure does not carry into the next.
// Only runs under bun, next to a worker checkout with its .interp built.
//
//   bun scripts/prove-joomla-extensions.ts --worker <worker> --joomla <distribution> \
//     --anachron <anachron copy> --fixtures <dir with one dir per package> \
//     --drupflare <dir> --rom <dir> --stream-http <dir> --cache <dir> --out <rows.json> \
//     [--releases <releases.json>] [--list <list.json>]
//
// releases.json maps a fixture name to a release package: { "url", "sha256", "version" }. A fixture
// listed there installs from its pinned download; the others install from their checkout.
//
// --list replaces the built-in fixture set with a JSON array of entries, one row each:
//   [
//     { "name": "gantry5", "url": "https://example.test/pkg.zip", "sha256": "<64 hex>", "version": "5.6.10" },
//     { "name": "phoca", "path": "/rig/full/phoca", "root": "" }
//   ]
// A url with sha256 installs the pinned release; a path is a checkout, and root is the package
// directory inside it, and "after": ["name"] installs those entries first on the same site.
// A bad entry gets its own row with error code BadEntry, and the rest still run.
// --fixtures is still required; the list does not replace it.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { bakeDriver } from '../src/bake/driver';
import { overlayFiles } from '../src/bake/overlay';
import type { BakedFile, BakeInput } from '../src/bake/types';
import { withInstallerRewrites } from '../src/cms/joomla/bake';
import { resolveExtension, type ExtensionPackage } from '../src/cms/joomla/extension';
import {
	INSTALL_OPERATION,
	installJoomla,
	JOOMLA_REWRITER_ROOT,
	type JoomlaDatabase
} from '../src/cms/joomla/install';
import { JOOMLA_INSTALL_SCRIPT } from '../src/cms/joomla/script';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import { BuildsmithError } from '../src/core/errors';
import type { Host, Runner } from '../src/core/types';
import { createNodeHost } from '../src/hosts/node/store';
import { readTree } from '../src/hosts/node/tree-dir';
import {
	fiberShim,
	standIns,
	workerIni,
	workerInterpreter,
	workerTranslator
} from '../src/hosts/node/worker';
import { overlayOutputs, runPhp, storedTree } from '../src/php/job';
import { createWasmRunner } from '../src/php/runner';
import { readBytes } from '../src/storage/cas';
import { parsePackageList, type PackageEntry, type PackageListItem } from './joomla-package-list';

const MEMORY = 1024 * 1024 * 1024;
const RUN_MS = 60 * 60_000;
const PREFIX = 'jos_';
// each fixture is a repository; the package root is the directory that holds its package manifest
const FIXTURES: [name: string, root: string][] = [
	['dpcalendar', ''],
	['fabrik', 'administrator/components/com_fabrik'],
	['extly', 'package'],
	['attachments', 'pkg_attachments'],
	['kunena', 'src'],
	['joomgallery', '']
];

function flag(name: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at < 0 ? undefined : process.argv[at + 1];
	if (value === undefined) throw new Error(`pass --${name}`);
	return resolve(value);
}

const worker = flag('worker');
const joomlaDir = flag('joomla');
const anachronDir = flag('anachron');
const fixturesDir = flag('fixtures');
const cache = flag('cache');
const out = flag('out');
const siblings = {
	drupflare: flag('drupflare'),
	rom: flag('rom'),
	streamHttp: flag('stream-http')
};
const releasesAt = process.argv.indexOf('--releases');
const releases: Record<string, { url: string; sha256: string; version: string }> =
	releasesAt < 0 ? {} : JSON.parse(readFileSync(resolve(process.argv[releasesAt + 1]!), 'utf8'));
const listAt = process.argv.indexOf('--list');
const items: PackageListItem[] =
	listAt < 0
		? FIXTURES.map(([name, root]): PackageListItem => {
				const release = releases[name];
				return {
					ok: true,
					entry: release
						? { name, ...release }
						: { name, path: join(fixturesDir, name), root }
				};
			})
		: parsePackageList(readFileSync(resolve(process.argv[listAt + 1]!), 'utf8'));

const host: Host = createNodeHost({ root: join(cache, 'store') });
mkdirSync(cache, { recursive: true });

const input = async (dir: string): Promise<BakeInput> => ({
	tree: await readTree(dir, host),
	blobs: host.blobs
});
const driver = {
	drupflare: await input(siblings.drupflare),
	rom: await input(siblings.rom),
	streamHttp: await input(siblings.streamHttp)
};
const encoder = new TextEncoder();
const driverMap = JSON.parse(
	new TextDecoder().decode((await bakeDriver(driver, { cms: 'joomla' }))[0]!.bytes)
) as Record<string, string>;

/** Every file under a directory, as a path relative to it. */
function walk(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? walk(path) : [path];
	});
}

const anachron: BakedFile[] = walk(anachronDir).map((path) => ({
	path: `vendor/drupflare/anachron/${relative(anachronDir, path)}`,
	bytes: new Uint8Array(readFileSync(path))
}));
const distribution = await readTree(joomlaDir, host);
const base = await overlayFiles({ tree: distribution, blobs: host.blobs }, [
	...Object.entries(driverMap).map(([path, text]) => ({ path, bytes: encoder.encode(text) })),
	...anachron
]);
const tree = await host.trees.put(base.tree.entries);

interface Row {
	fixture: string;
	wallMs: number;
	installed: boolean | null;
	present: boolean | null;
	scripts: { path: string; ran: boolean }[];
	messages: string[];
	rewrite: { changed: number; refused: unknown[] } | null;
	joomla: string | null;
	source: string | null;
	packageFiles: number | null;
	vendorFiles: number | null;
	filesAdded: number | null;
	filesRemoved: number | null;
	addedDirs: string[] | null;
	error: { code: string; message: string } | null;
}
const rows: Row[] = [];

function blankRow(fixture: string): Row {
	return {
		fixture,
		wallMs: 0,
		installed: null,
		present: null,
		scripts: [],
		messages: [],
		rewrite: null,
		joomla: null,
		source: null,
		packageFiles: null,
		vendorFiles: null,
		filesAdded: null,
		filesRemoved: null,
		addedDirs: null,
		error: null
	};
}

for (const item of items) {
	const started = performance.now();
	if (!item.ok) {
		const row = blankRow(item.name);
		row.error = { code: 'BadEntry', message: item.error };
		rows.push(row);
		console.log(JSON.stringify(row));
		continue;
	}
	const entry = item.entry;
	const name = entry.name;
	const row = blankRow(name);
	const translator = await workerTranslator(
		worker,
		join(cache, `translator-${name}-${Date.now()}.sqlite`)
	);
	try {
		// one interpreter per job, as the bake runs them; every job reaches the same translator database
		const runner: Runner = {
			// the install reads no capabilities from the runner; the engine does, and this proof has none
			capabilities: [],
			async run(job, tree, signal) {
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
				// PROVE_DEBUG=1 prints each job's exit and output tails to stderr; the input is never printed
				if (process.env.PROVE_DEBUG) {
					const phase = (job.input as { phase?: string }).phase;
					console.error(
						JSON.stringify({
							fixture: name,
							phase,
							exit: result.exitCode,
							outputs: Object.keys(result.outputs),
							wallMs: result.wallMs,
							stdout: (result.stdout ?? '').slice(-1500),
							stderr: (result.stderr ?? '').slice(-1500)
						})
					);
				}
				return result;
			}
		};
		const { url, sha256 } = entry;
		const meter = () => new BudgetMeter(defaultBudget('latency'));
		const load = (wanted: PackageEntry): Promise<ExtensionPackage> =>
			resolveExtension(
				wanted.url && wanted.sha256
					? { kind: 'archive', url: wanted.url, sha256: wanted.sha256 }
					: {
							kind: 'directory',
							files: walk(join(resolve(wanted.path ?? ''), wanted.root ?? '')).map(
								(path) => ({
									path: relative(
										join(resolve(wanted.path ?? ''), wanted.root ?? ''),
										path
									),
									bytes: new Uint8Array(readFileSync(path))
								})
							)
						},
				{ host, meter: meter(), major: 6 }
			);
		const packageRoot = join(resolve(entry.path ?? ''), entry.root ?? '');
		row.source = url
			? `release ${entry.version ?? 'unversioned'} ${url}`
			: `checkout ${packageRoot}`;
		const pkg = await load(entry);
		const first: ExtensionPackage[] = [];
		for (const other of entry.after ?? []) {
			const wanted = items.find((i) => i.ok && i.entry.name === other);
			if (wanted?.ok) first.push(await load(wanted.entry));
		}
		row.packageFiles = pkg.files.length;
		row.vendorFiles = pkg.files.filter((f) => f.path.startsWith('vendor/')).length;
		const database: JoomlaDatabase = {
			host: 'bridge',
			name: 'joomla',
			user: 'bridge',
			password: randomBytes(16).toString('hex'),
			prefix: PREFIX
		};
		const installTree = await withInstallerRewrites({ digest: tree.digest }, host);
		if (process.env.PROVE_PROBE) {
			const env = {
				runner,
				host,
				meter: new BudgetMeter(defaultBudget('latency')),
				limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS },
				maxCalls: 10
			};
			const secrets = { adminPassword: 'probe-admin', dbPassword: database.password };
			const site = {
				name: 'Probe',
				adminName: 'Probe',
				adminUser: 'admin',
				adminEmail: 'admin@example.invalid'
			};
			const dbInput = {
				type: 'mysqli',
				host: 'bridge',
				name: 'joomla',
				user: 'bridge',
				prefix: PREFIX
			};
			const core = await runPhp(env, {
				operation: INSTALL_OPERATION,
				script: JOOMLA_INSTALL_SCRIPT,
				tree: installTree,
				input: {
					phase: 'install',
					site,
					database: dbInput,
					rewriter: JOOMLA_REWRITER_ROOT,
					extensions: [],
					secrets
				},
				secrets: ['adminPassword', 'dbPassword'],
				outputs: ['tmp/buildsmith-result.json', 'configuration.php'],
				label: 'probe core'
			});
			const after = await host.trees.put(
				(
					await overlayOutputs(
						host,
						await storedTree(host, installTree),
						core.result.outputs
					)
				).entries
			);
			const ext = await runPhp(env, {
				operation: INSTALL_OPERATION,
				script: JOOMLA_INSTALL_SCRIPT,
				tree: { digest: after.digest },
				input: {
					phase: 'extensions',
					rewriter: JOOMLA_REWRITER_ROOT,
					extensions: [],
					secrets
				},
				secrets: ['adminPassword', 'dbPassword'],
				outputs: ['tmp/buildsmith-fail.txt'],
				label: 'probe extensions'
			}).then(
				async (r) => {
					const digest = r.result.outputs['tmp/buildsmith-fail.txt'];
					const reason = digest
						? new TextDecoder().decode(
								(await readBytes(host.blobs, digest)) ?? new Uint8Array()
							)
						: 'no fail file';
					return `exit ${r.result.exitCode} reason ${reason.trim()}`;
				},
				(error: unknown) => String(error)
			);
			console.error(JSON.stringify({ fixture: name, probeExtensions: ext }));
		}
		const outcome = await installJoomla({
			tree: installTree,
			host,
			runner,
			meter: new BudgetMeter(defaultBudget('latency')),
			site: {
				name: 'Joomla Site',
				adminName: 'Site Admin',
				adminUser: 'admin',
				adminEmail: 'admin@example.invalid'
			},
			database,
			extensions: [...first, pkg],
			limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS }
		});
		const ext = outcome.report.extensions.at(-1);
		row.joomla = outcome.report.joomla;
		const before = new Set((await storedTree(host, installTree)).entries.map((e) => e.path));
		const after = new Set((await storedTree(host, outcome.tree)).entries.map((e) => e.path));
		row.filesAdded = [...after].filter((p) => !before.has(p)).length;
		row.filesRemoved = [...before].filter((p) => !after.has(p)).length;
		row.addedDirs = [
			...new Set(
				[...after]
					.filter((p) => !before.has(p))
					.map((p) => p.split('/').slice(0, 3).join('/'))
			)
		]
			.sort()
			.slice(0, 40);
		row.installed = ext?.installed ?? null;
		row.present = ext?.present ?? null;
		row.scripts = ext?.scripts ?? [];
		row.messages = ext?.messages ?? [];
		row.rewrite = ext?.rewrite ?? null;
	} catch (error) {
		const e = error instanceof BuildsmithError ? error : null;
		row.error = {
			code: e?.code ?? 'unknown',
			message: error instanceof Error ? error.message : String(error)
		};
	} finally {
		translator.close();
		row.wallMs = performance.now() - started;
		rows.push(row);
		console.log(JSON.stringify(row));
	}
}

writeFileSync(out, JSON.stringify(rows, null, 2) + '\n');
