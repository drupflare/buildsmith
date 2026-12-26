// Builds one Drupal distribution from the worker corpus end to end with the engine, installs it on
// SQLite through the native runner, and requests its front and login pages. Writes one JSON row.
//
//   bun scripts/prove-distro.ts --corpus ../worker/config/corpus.yml --id thunder \
//     --cache <dir> --out <row.json>
//
// Needs `php` on PATH with the extensions a Drupal install wants. The cache holds the blobs and can
// be shared between runs.

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { defaultBudget } from '../src/core/budget';
import type { Policy, ProvisionRequest } from '../src/core/types';
import { plan, run } from '../src/engine';
import { createNativeRunner } from '../src/hosts/node/runner';
import { createNodeHost } from '../src/hosts/node/store';

type PageRow = { status?: number; fatal?: boolean; title?: string; bytes?: number };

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
		require: { 'drupal/gin_toolbar': '^3.0' }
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

const php = (code: string) => execFileSync('php', ['-r', code], { encoding: 'utf8' });
const extensions = JSON.parse(
	php(
		'$o = []; foreach (get_loaded_extensions() as $e) $o[strtolower($e)] = PHP_VERSION; echo json_encode($o);'
	)
) as Record<string, string>;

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
		runtime: { name: 'php', version: php('echo PHP_VERSION;'), extensions }
	},
	input: {
		site: { name: `corpus ${known.profile}` },
		project: {
			kind: 'profile',
			...(known.template ? { template: known.template } : {}),
			require: { 'drupal/core': fixture.core, ...known.require }
		},
		...(Object.keys(forms).length > 0 ? { forms } : {}),
		...(fixture.recipe_requires ? { recipeRequires: fixture.recipe_requires } : {})
	}
};

mkdirSync(cache, { recursive: true });
let siteDir = '';
const host = createNodeHost({ root: join(cache, 'store') });
host.runner = createNativeRunner({
	php: 'php',
	tmpRoot: join(cache, 'jobs', id),
	host,
	keep: true,
	onTree: (dir) => (siteDir = dir)
});

const started = Date.now();
const row: Record<string, unknown> = { id, sha: fixture.sha, core: fixture.core };
const save = () => {
	row.seconds = Math.round((Date.now() - started) / 1000);
	writeFileSync(out, `${JSON.stringify(row, null, 2)}\n`);
};

const log = (message: string) =>
	console.log(`${((Date.now() - started) / 1000).toFixed(1)}s ${message}`);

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
	if (receipt.outcome === 'complete') await serve(siteDir);
} catch (error) {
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
row.ok = row.outcome === 'complete' && frontOk === true && login?.status === 200 && !login.fatal;
save();
log(`ok=${row.ok} outcome=${row.outcome}`);
process.exit(row.ok ? 0 : 1);

/** Serves the installed tree with PHP's own server and records what two pages answer. */
async function serve(root: string): Promise<void> {
	const web = ['web', 'docroot', 'html'].find((dir) => {
		try {
			readFileSync(join(root, dir, 'index.php'));
			return true;
		} catch {
			return false;
		}
	});
	if (!web) throw new Error(`no index.php under ${root}`);
	const port = 8000 + Math.floor(Math.random() * 1000);
	const server = spawn(
		'php',
		['-d', 'memory_limit=512M', '-S', `127.0.0.1:${port}`, '.ht.router.php'],
		{ cwd: join(root, web), stdio: ['ignore', 'ignore', 'pipe'] }
	);
	let stderr = '';
	server.stderr
		.setEncoding('utf8')
		.on('data', (chunk) => (stderr = (stderr + chunk).slice(-4000)));
	try {
		await new Promise((done) => setTimeout(done, 1000));
		for (const [key, path] of [
			['front', '/'],
			['login', '/user/login']
		] as const) {
			const response = await fetch(`http://127.0.0.1:${port}${path}`, {
				signal: AbortSignal.timeout(300_000)
			});
			const body = await response.text();
			row[key] = {
				status: response.status,
				fatal: /Fatal error|Uncaught/.test(body),
				title: /<title>([^<]*)<\/title>/.exec(body)?.[1]?.trim(),
				bytes: body.length,
				...(response.ok ? {} : { body: body.slice(0, 1500) })
			};
			log(`${path} ${response.status} ${(row[key] as { title?: string }).title ?? ''}`);
		}
		if ((row.front as PageRow).status === 403) {
			row.signedFront = await signedFront(root, web, port);
			log(`signed / ${(row.signedFront as PageRow).status}`);
		}
		row.serverErrors = stderr
			.split('\n')
			.filter((line) => /PHP (Fatal|Warning|Parse)|Uncaught/.test(line))
			.slice(0, 20);
	} finally {
		server.kill('SIGKILL');
	}
}

/** Signs in as user 1 with a drush one-time link on this copy, then requests `/` with the session. */
async function signedFront(root: string, web: string, port: number): Promise<PageRow> {
	const base = `http://127.0.0.1:${port}`;
	const output = execFileSync(
		'php',
		[
			'-d',
			'memory_limit=512M',
			join(root, 'vendor', 'bin', 'drush.php'),
			'uli',
			`--uri=${base}`,
			'--no-browser'
		],
		{ cwd: join(root, web), encoding: 'utf8' }
	);
	const link = output.trim().split('\n').pop() ?? '';
	const login = await fetch(link, { redirect: 'manual' });
	const cookie = login.headers
		.getSetCookie()
		.map((c) => c.split(';')[0])
		.join('; ');
	const response = await fetch(`${base}/`, { headers: { cookie } });
	const body = await response.text();
	return {
		status: response.status,
		fatal: /Fatal error|Uncaught/.test(body),
		title: /<title>([^<]*)<\/title>/.exec(body)?.[1]?.trim(),
		bytes: body.length
	};
}
