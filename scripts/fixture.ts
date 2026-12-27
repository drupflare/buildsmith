// Builds one certification fixture from the worker corpus with the engine and writes the tree the
// certification rig reads, in the layout its native install left: `<out>/<id>/site` (the composer
// tree), `<out>/<id>/site.sqlite` (the install database) and `<out>/<id>/relaxed.json`. A `fixture.json`
// beside them records the receipt. The install runs on the worker's php-wasm build through its
// Durable Object bridge, so no php, composer, drush or docker binary runs. Only runs under bun.
//
//   bun scripts/fixture.ts --corpus ../worker/config/corpus.yml --worker ../worker --id thunder \
//     --cache <dir> --out <dir>

import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parse as parseYaml } from 'yaml';
import { defaultBudget } from '../src/core/budget';
import type { Policy } from '../src/core/types';
import { plan, run } from '../src/engine';
import type { EngineHost } from '../src/engine/context';
import { createNodeHost } from '../src/hosts/node/store';
import { writeTree } from '../src/hosts/node/tree-dir';
import { type CorpusFixture, fixtureRequest } from '../src/project/fixture';
import {
	phpOnlyTree,
	probeTarget,
	wasmInterpreter,
	wasmRunner,
	WORKER_DATABASE
} from './wasm-drupal';

function flag(name: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at < 0 ? undefined : process.argv[at + 1];
	if (value === undefined) throw new Error(`pass --${name}`);
	return value;
}

const id = flag('id');
const cache = resolve(flag('cache'));
const out = join(resolve(flag('out')), id);
const worker = resolve(flag('worker'));
const corpus = parseYaml(readFileSync(flag('corpus'), 'utf8')) as { repos: CorpusFixture[] };
const fixture = corpus.repos.find((r) => r.id === id);
if (!fixture) throw new Error(`${id} is not in the corpus`);

const started = Date.now();
const row: Record<string, unknown> = { id, sha: fixture.sha, core: fixture.core, php: 'wasm' };
const save = () => {
	row.seconds = Math.round((Date.now() - started) / 100) / 10;
	mkdirSync(out, { recursive: true });
	writeFileSync(join(out, 'fixture.json'), `${JSON.stringify(row, null, 2)}\n`);
};
const log = (message: string) =>
	console.log(`${((Date.now() - started) / 1000).toFixed(1)}s ${message}`);

const dbFile = join(cache, `site-${id}-${started}.sqlite`);
mkdirSync(cache, { recursive: true });
const db = new DatabaseSync(dbFile);
const interpreter = await wasmInterpreter(worker, db);
const target = await probeTarget(interpreter);
row.probeSeconds = Math.round((Date.now() - started) / 100) / 10;

const built = fixtureRequest(fixture, target);
if (!built.ok) {
	row.outcome = 'refused';
	row.error = built.why;
	save();
	console.log(built.why);
	process.exit(2);
}

const policy: Policy = {
	lock: 'prefer',
	objective: 'latency',
	compression: { mode: 'none' },
	trustScope: 'fixture',
	budget: defaultBudget('latency')
};
const host = createNodeHost({ root: join(cache, 'store') }) as EngineHost;
host.runner = wasmRunner(interpreter, host);
host.drupalDatabase = WORKER_DATABASE;

try {
	const planned = await plan(built.request, { host, policy });
	row.kind = built.kind;
	row.pins = planned.pins;
	let lastStep = '';
	const receipt = await run(planned, host, {
		onEvent: (event) => {
			const step = event.step ? `${event.task} ${Math.floor(event.step.done / 25)}` : '';
			if (step !== '' && step === lastStep) return;
			lastStep = step;
			log(`${event.task}: ${event.message}`);
		}
	});
	row.outcome = receipt.outcome;
	row.error = receipt.error;
	row.timings = receipt.timings;
	row.packages = receipt.selected.length;
	row.lock = receipt.constraints.effective.lock ?? 'none';
	row.remaining = receipt.remaining;
	if (receipt.outcome === 'complete') {
		const copyStart = Date.now();
		db.close();
		const tree = await phpOnlyTree({ digest: receipt.tree! }, host);
		const manifest = await host.trees.get(tree.digest);
		if (manifest === null)
			throw new Error(`the install tree ${tree.digest} is not in the store`);
		await writeTree(manifest, join(out, 'site'), host);
		cpSync(dbFile, join(out, 'site.sqlite'));
		writeFileSync(
			join(out, 'relaxed.json'),
			JSON.stringify(
				receipt.relaxations.map((r) => `${r.subject}: ${r.requested} -> ${r.effective}`)
			)
		);
		row.copySeconds = Math.round((Date.now() - copyStart) / 100) / 10;
	}
} catch (error) {
	row.outcome = 'threw';
	row.error = String(error instanceof Error ? (error.stack ?? error.message) : error);
}
save();
log(`outcome=${row.outcome}`);
process.exit(row.outcome === 'complete' ? 0 : 1);
