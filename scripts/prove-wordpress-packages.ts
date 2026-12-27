// Installs WordPress core on the worker's wasm interpreter, then activates wordpress.org plugins and
// themes through Buildsmith's install path. One cell per package, each on a fresh core install, plus
// the core-only baseline the others are diffed against and one cell with every package together.
// Writes one JSON row per cell. Only runs under bun, next to a worker checkout with its .interp built.
//
// The database is the worker's MySQL translator, reached through drupflare's Bridge db.php. The driver
// map comes from bakeDriver (WORDPRESS_MODULES) and prepareWordPress lays it into the tree, as the
// product does.
//
//   bun scripts/prove-wordpress-packages.ts --worker <worker> --drupflare <dir> --cache <dir> \
//     --out <rows.json>

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bakeDriver } from '../src/bake/driver';
import { installWordPress } from '../src/cms/wordpress/install';
import { WORDPRESS_CORE, type WordPressSource } from '../src/cms/wordpress/packages';
import { prepareWordPress, type WordPressWarning } from '../src/cms/wordpress/prepare';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import { BuildsmithError } from '../src/core/errors';
import type { Runner, TreeHandle } from '../src/core/types';
import { openSqliteReader } from '../src/hosts/node/sqlite-reader';
import { createNodeHost } from '../src/hosts/node/store';
import { readTree } from '../src/hosts/node/tree-dir';
import {
	fiberShim,
	standIns,
	workerIni,
	workerInterpreter,
	workerTranslator
} from '../src/hosts/node/worker';
import { storedTree } from '../src/php/job';
import { createWasmRunner } from '../src/php/runner';

const MEMORY = 1024 * 1024 * 1024;
const RUN_MS = 60 * 60_000;
const ORIGIN = 'http://localhost:8799';

// plugin pins are the digests in the worker's config/wp-plugins.yml; the theme zip was hashed from
// downloads.wordpress.org on 2026-12-27. The source theme is the commit in the worker's wp-corpus.yml.
const PLUGINS: WordPressSource[] = [
	{
		from: 'wporg',
		type: 'plugin',
		slug: 'woocommerce',
		version: '11.3.1',
		digest: 'sha256:1502600c738840f7f9ebfa2f11e1aaff087221a5fc5a2006c51be2d874ae2a09'
	},
	{
		from: 'wporg',
		type: 'plugin',
		slug: 'wordpress-seo',
		version: '28.9',
		digest: 'sha256:1f1af9d3dff70288b37e6edc04e27cff4979b258f62960c0b91c092614bf2301'
	},
	{
		from: 'wporg',
		type: 'plugin',
		slug: 'contact-form-7',
		version: '6.2.6',
		digest: 'sha256:888061ac9498860ea6576ef1f82548e2ecbf55bb8dfaa0631f16149605d1247a'
	},
	{
		from: 'wporg',
		type: 'plugin',
		slug: 'advanced-custom-fields',
		version: '6.8.12',
		digest: 'sha256:90c26bf11d8cccb68de485a0a91272db71dab4e9bf05bfb3c0f42caa109b49a7'
	},
	{
		from: 'wporg',
		type: 'plugin',
		slug: 'elementor',
		version: '4.4.2',
		digest: 'sha256:e767e637b89254293a219d4a3e3f2db0140e392de18b027df1585cf90c4a3ed5'
	}
];
const THEMES: WordPressSource[] = [
	{
		from: 'wporg',
		type: 'theme',
		slug: 'astra',
		version: '4.14.5',
		digest: 'sha256:41f9099ae8a2be3be6ed742abf1d66623cd16244545b869800119170484a3600'
	},
	{
		from: 'git',
		type: 'theme',
		slug: 'underscores',
		remote: 'https://github.com/Automattic/_s',
		ref: 'a783f9786c5474b9fe62babeb63eefc7763ac658'
	}
];

interface Cell {
	name: string;
	sources: WordPressSource[];
	theme?: string;
}

const CELLS: Cell[] = [
	{ name: 'core', sources: [] },
	...PLUGINS.map((source) => ({ name: source.slug, sources: [source] })),
	...THEMES.map((source) => ({ name: source.slug, sources: [source], theme: source.slug })),
	{ name: 'all', sources: [...PLUGINS, ...THEMES], theme: 'underscores' }
];

function flag(name: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at < 0 ? undefined : process.argv[at + 1];
	if (value === undefined) throw new Error(`pass --${name}`);
	return resolve(value);
}

const worker = flag('worker');
const drupflare = flag('drupflare');
const cache = flag('cache');
const out = flag('out');
mkdirSync(cache, { recursive: true });

const host = createNodeHost({ root: join(cache, 'store') });
const siblingInput = async (dir: string) => ({
	tree: await readTree(dir, host),
	blobs: host.blobs
});
const driver = {
	drupflare: await siblingInput(drupflare),
	rom: await siblingInput(flag('rom')),
	streamHttp: await siblingInput(flag('stream-http'))
};
const driverMap = JSON.parse(
	new TextDecoder().decode((await bakeDriver(driver, { cms: 'wordpress' }))[0]!.bytes)
) as Record<string, string>;
let translator: Awaited<ReturnType<typeof workerTranslator>> | undefined;
const runner: Runner = {
	capabilities: [],
	async run(job, tree, signal) {
		if (translator === undefined) throw new Error('no translator for this cell');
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
		if (process.env.PROVE_DEBUG) {
			const phase = job.operation;
			console.error(
				JSON.stringify({
					phase,
					exit: result.exitCode,
					outputs: Object.keys(result.outputs),
					writes: Object.keys(result.writes ?? {}).length,
					stdout: (result.stdout ?? '').slice(-1500),
					stderr: (result.stderr ?? '').slice(-1500)
				})
			);
		}
		return result;
	}
};

interface Snapshot {
	paths: Set<string>;
	tables: Set<string>;
	options: Set<string>;
	/** The `stylesheet` option: the theme WordPress loads. */
	stylesheet: string | null;
}

/** The paths, tables and option names of an installed tree and of the cell's translator database. */
async function snapshot(tree: TreeHandle): Promise<Snapshot> {
	const manifest = await storedTree(host, tree);
	if (translator === undefined) throw new Error('no translator for this cell');
	const reader = await openSqliteReader(translator.database.export());
	try {
		const tables = reader
			.query("SELECT name FROM sqlite_master WHERE type = 'table'")
			.map((row) => String(row.name));
		const options = reader
			.query('SELECT option_name FROM wp_options')
			.map((row) => String(row.option_name));
		return {
			paths: new Set(manifest.entries.map((entry) => entry.path)),
			tables: new Set(tables),
			options: new Set(options)
		};
	} finally {
		reader.close();
	}
}

interface Row {
	cell: string;
	theme: string | null;
	packages: { type: string; slug: string; version: string; provenance: string; pin?: string }[];
	warnings: WordPressWarning[];
	installed: boolean;
	activated: string[];
	activationRan: boolean;
	/** The stylesheet the translator holds after activation; null when the cell names no theme. */
	stylesheet: string | null;
	phpVersion: string | null;
	calls: number | null;
	tablesAdded: string[];
	optionsAdded: number;
	filesAdded: number;
	filesRemoved: number;
	filesAddedByDir: Record<string, number>;
	wallMs: number;
	error: { code: string; message: string } | null;
}

const rows: Row[] = [];
let baseline: Snapshot | undefined;

const only = process.argv.indexOf('--cells');
const selected =
	only < 0 ? CELLS : CELLS.filter((c) => process.argv[only + 1]!.split(',').includes(c.name));

for (const cell of selected) {
	const started = performance.now();
	const row: Row = {
		cell: cell.name,
		theme: cell.theme ?? null,
		packages: [],
		warnings: [],
		installed: false,
		activated: [],
		activationRan: false,
		stylesheet: null,
		phpVersion: null,
		calls: null,
		tablesAdded: [],
		optionsAdded: 0,
		filesAdded: 0,
		filesRemoved: 0,
		filesAddedByDir: {},
		wallMs: 0,
		error: null
	};
	const file = join(cache, `translator-${cell.name}-${Date.now()}.sqlite`);
	translator = await workerTranslator(worker, file);
	try {
		const prepared = await prepareWordPress({
			origin: ORIGIN,
			core: WORDPRESS_CORE,
			driver: driverMap,
			packages: cell.sources,
			php: '8.5',
			host,
			budget: defaultBudget('latency')
		});
		row.packages = prepared.packages.map((p) => ({
			type: p.type,
			slug: p.slug,
			version: p.version,
			provenance: p.provenance,
			...(p.pin !== undefined ? { pin: p.pin } : {})
		}));
		row.warnings = prepared.warnings;
		const tree = await host.trees.put(prepared.entries);
		const outcome = await installWordPress({
			tree: { digest: tree.digest },
			activate: prepared.activate,
			...(cell.theme !== undefined ? { theme: cell.theme } : {}),
			site: {
				name: 'Proof Site',
				origin: ORIGIN,
				adminName: 'owner',
				adminMail: 'owner@example.invalid'
			},
			runner,
			host,
			meter: new BudgetMeter(defaultBudget('latency')),
			limits: { memoryBytes: MEMORY, deadlineMs: RUN_MS },
			maxCalls: 50
		});
		row.installed = true;
		row.calls = outcome.calls;
		row.activated = outcome.report.activated;
		row.phpVersion = outcome.report.phpVersion;
		row.activationRan = prepared.activate.every((main) => row.activated.includes(main));
		const after = await snapshot(outcome.tree);
		if (cell.name === 'core') baseline = after;
		if (baseline === undefined) throw new Error('the core baseline did not run first');
		row.tablesAdded = [...after.tables].filter((t) => !baseline!.tables.has(t)).sort();
		row.optionsAdded = [...after.options].filter((o) => !baseline!.options.has(o)).length;
		row.stylesheet = after.stylesheet;
		const added = [...after.paths].filter((p) => !baseline!.paths.has(p));
		row.filesAdded = added.length;
		row.filesRemoved = [...baseline.paths].filter((p) => !after.paths.has(p)).length;
		for (const path of added) {
			const parts = path.split('/');
			const key = parts[0] === 'wp-content' ? parts.slice(0, 3).join('/') : parts[0]!;
			row.filesAddedByDir[key] = (row.filesAddedByDir[key] ?? 0) + 1;
		}
	} catch (error) {
		row.error = {
			code: error instanceof BuildsmithError ? error.code : 'unknown',
			message: error instanceof Error ? error.message : String(error)
		};
	} finally {
		translator.close();
		translator = undefined;
		row.wallMs = performance.now() - started;
		rows.push(row);
		console.log(JSON.stringify(row));
		writeFileSync(out, JSON.stringify(rows, null, 2) + '\n');
	}
}
