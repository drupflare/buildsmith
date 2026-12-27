// Builds one Drupal distribution from the worker corpus end to end with the engine, installs it on
// the worker's php-wasm build through the Durable Object driver, and requests its front and login
// pages through the same build. Writes one JSON row. Only runs under bun; no php binary is involved.
//
//   bun scripts/prove-distro.ts --corpus ../worker/config/corpus.yml --worker ../worker --id thunder \
//     --cache <dir> --out <row.json>

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parse as parseYaml } from 'yaml';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import type { Policy, ProvisionRequest, TreeHandle } from '../src/core/types';
import { plan, run } from '../src/engine';
import type { EngineHost } from '../src/engine/context';
import { createNodeHost } from '../src/hosts/node/store';
import type { PhpRun } from '../src/php/job';
import {
	pageScript,
	phpOnlyTree,
	probeTarget,
	servedTree,
	visit,
	wasmInterpreter,
	wasmRunner,
	webrootOf,
	WORKER_DATABASE
} from './wasm-drupal';

type PageRow = {
	status?: number;
	location?: string | null;
	cookies?: string[];
	fatal?: boolean;
	title?: string | null;
	bytes?: number;
	body?: string | null;
};

interface Fixture {
	id: string;
	repo: string;
	sha: string;
	core: string;
	shape: 'profile' | 'project';
	install_args?: string[];
	recipe_requires?: Record<string, string[]>;
}

// the install profile's machine name, the project template its documentation creates from, and any
// require the pinned profile needs but its composer.json does not declare (thunder's info file
// depends on gin_toolbar, which only drupal/gin_toolbar provides)
type Known = { profile: string; template?: string; require?: Record<string, string> };
const PROFILES: Record<string, Known> = {
	thunder: {
		profile: 'thunder',
		template: 'thunder/thunder-project',
		require: { 'drupal/gin_toolbar': '^3.0', 'drupflare/rom': '0.*' }
	},
	farmos: { profile: 'farm', template: 'farmos/project:4.x-dev' },
	yusaopeny: { profile: 'openy', template: 'ycloudyusa/yusaopeny-project' },
	varbase: { profile: 'varbase', template: 'drupal/varbase_project:~11.0.0' },
	govcms: { profile: 'govcms' },
	open_social: { profile: 'social' },
	droopler: { profile: 'droopler' },
	openintranet: { profile: 'openintranet' }
};

function flag(name: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at < 0 ? undefined : process.argv[at + 1];
	if (value === undefined) throw new Error(`pass --${name}`);
	return value;
}

const id = flag('id');
const out = resolve(flag('out'));
const cache = resolve(flag('cache'));
const worker = resolve(flag('worker'));
const corpus = parseYaml(readFileSync(flag('corpus'), 'utf8')) as { repos: Fixture[] };
const fixture = corpus.repos.find((r) => r.id === id);
const known = PROFILES[id];
if (!fixture || !known) throw new Error(`${id} is not a distribution this script knows`);

// corpus install_args are drush's form.field=value pairs; the engine takes them as install form values
const forms: Record<string, Record<string, string>> = {};
for (const arg of fixture.install_args ?? []) {
	const pair = /^([a-z_]+)\.([a-z_]+)=(.*)$/.exec(arg);
	if (!pair) throw new Error(`install argument ${arg} is not a form value`);
	(forms[pair[1]!] ??= {})[pair[2]!] = pair[3]!;
}

mkdirSync(cache, { recursive: true });
const started = Date.now();
const row: Record<string, unknown> = { id, sha: fixture.sha, core: fixture.core, php: 'wasm' };
const save = () => {
	row.seconds = Math.round((Date.now() - started) / 1000);
	writeFileSync(out, `${JSON.stringify(row, null, 2)}\n`);
};
const log = (message: string) =>
	console.log(`${((Date.now() - started) / 1000).toFixed(1)}s ${message}`);

const db = new DatabaseSync(join(cache, `site-${id}-${started}.sqlite`));
const interpreter = await wasmInterpreter(worker, db);
const target = await probeTarget(interpreter);

const policy: Policy = {
	lock: 'prefer',
	objective: 'latency',
	compression: { mode: 'none' },
	trustScope: 'prove-distro',
	budget: defaultBudget('latency')
};
const request: ProvisionRequest = {
	kind: 'provision',
	source: { kind: 'git', remote: fixture.repo, ref: fixture.sha },
	cms: { name: 'drupal', version: fixture.core },
	profile: known.profile,
	target: {
		os: 'linux',
		arch: 'x64',
		runtime: { name: 'php', version: target.phpVersion, extensions: target.extensions }
	},
	input: {
		site: { name: `corpus ${known.profile}` },
		project: {
			kind: 'profile',
			...(known.template ? { template: known.template } : {}),
			// the install goes through the durable object driver, so every tree carries it
			require: { 'drupal/core': fixture.core, 'drupflare/rom': '0.*', ...known.require }
		},
		...(Object.keys(forms).length > 0 ? { forms } : {}),
		...(fixture.recipe_requires ? { recipeRequires: fixture.recipe_requires } : {})
	}
};

const host = createNodeHost({ root: join(cache, 'store') }) as EngineHost;
const runner = wasmRunner(interpreter, host);
host.runner = runner;
host.drupalDatabase = WORKER_DATABASE;
const env: PhpRun = { runner, host, meter: new BudgetMeter(defaultBudget('latency')) };

/** Signs in as user 1 with a one-time link, then requests `/` with the session it set. */
async function signedFront(tree: TreeHandle, webroot: string): Promise<PageRow> {
	const { link } = (await visit(env, tree, pageScript(webroot, '/', undefined, true))) as {
		link: string;
	};
	const { pathname, search } = new URL(link);
	const login = (await visit(
		env,
		tree,
		// the bare link only shows the reset form; its login route signs the user in
		pageScript(webroot, `${pathname}/login${search}`, undefined, false)
	)) as PageRow;
	row.signedLogin = { status: login.status, location: login.location };
	return (await visit(
		env,
		tree,
		pageScript(webroot, '/', (login.cookies ?? []).join('; '), false)
	)) as PageRow;
}

let failed = false;
try {
	const built = await plan(request, { host, policy });
	row.pins = built.pins;
	let lastStep = '';
	const receipt = await run(built, host, {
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
	row.core_selected = receipt.selected.find((s) => s.name === 'drupal/core')?.version;
	row.relaxations = receipt.relaxations;
	row.remaining = receipt.remaining;
	if (receipt.outcome === 'complete' && receipt.tree !== undefined) {
		const installed = await phpOnlyTree({ digest: receipt.tree }, host);
		const manifest = await host.trees.get(installed.digest);
		const webroot = manifest === null ? undefined : webrootOf(manifest);
		if (webroot === undefined) throw new Error('no index.php in the installed tree');
		const tree = await servedTree(installed, webroot, '', host);
		const front = (await visit(
			env,
			tree,
			pageScript(webroot, '/', undefined, false)
		)) as PageRow;
		row.front = front;
		log(`/ ${front.status} ${front.title ?? ''}`);
		const login = (await visit(
			env,
			tree,
			pageScript(webroot, '/user/login', undefined, false)
		)) as PageRow;
		row.login = login;
		log(`/user/login ${login.status} ${login.title ?? ''}`);
		if (front.status === 403) {
			row.signedFront = await signedFront(tree, webroot);
			log(`signed / ${(row.signedFront as PageRow).status}`);
		}
	}
} catch (error) {
	failed = true;
	row.outcome = 'threw';
	row.error = String(error instanceof Error ? (error.stack ?? error.message) : error);
}
const front = row.front as PageRow | undefined;
const login = row.login as PageRow | undefined;
const signed = row.signedFront as PageRow | undefined;
// a front page for signed-in users (farmOS) refuses anonymous visitors; it has to answer for a session
const frontOk =
	front?.status === 200
		? !front.fatal
		: front?.status === 403 && signed?.status === 200 && !signed.fatal;
row.ok =
	!failed &&
	row.outcome === 'complete' &&
	frontOk === true &&
	login?.status === 200 &&
	!login.fatal;
db.close();
save();
log(`ok=${row.ok} outcome=${row.outcome}`);
process.exit(row.ok ? 0 : 1);
