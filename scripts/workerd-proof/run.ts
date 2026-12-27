// Runs the Worker in this directory under `wrangler dev` in local mode, sends it one stock Drupal
// provision and writes one JSON row. The interpreter, its stand-ins and the SQL bridge are read
// from a worker checkout. Without --deploy nothing leaves the machine. With it, a randomly named
// Worker is deployed to the logged-in account, timed once and deleted.
//
//   bun scripts/workerd-proof/run.ts --worker ../worker --rom ../rom --state <dir> [--port 8791]

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, createWriteStream, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { decodeBundle } from '../../src/cms/drupal/bundle';
import { writeEngineInterpreter } from '../../src/hosts/node/interp-bundle';

function flag(name: string, fallback?: string): string {
	const at = process.argv.indexOf(`--${name}`);
	const value = at < 0 ? fallback : process.argv[at + 1];
	if (value === undefined) throw new Error(`pass --${name}`);
	return value;
}

const worker = resolve(flag('worker'));
const rom = resolve(flag('rom'));
const state = resolve(flag('state'));
const port = flag('port', '8791');
const deploy = process.argv.includes('--deploy');
const name = `buildsmith-smoke-${randomBytes(4).toString('hex')}`;
const token = randomBytes(24).toString('hex');
let base = `http://127.0.0.1:${port}`;

await writeEngineInterpreter(state, { worker, rom });
writeFileSync(
	join(state, 'wrangler.json'),
	JSON.stringify(
		{
			name: deploy ? name : 'buildsmith-workerd-proof',
			...(deploy ? { workers_dev: true, vars: { TOKEN: token } } : {}),
			main: join(import.meta.dirname, 'worker.ts'),
			compatibility_date: '2026-08-01',
			compatibility_flags: ['nodejs_compat'],
			alias: { 'buildsmith-proof-interp': join(state, 'interp.ts') },
			rules: [{ type: 'CompiledWasm', globs: ['**/*.wasm'], fallthrough: true }],
			durable_objects: {
				bindings: [
					{ name: 'PROOF', class_name: 'ProofObject' },
					{ name: 'UNPACK', class_name: 'UnpackLane' }
				]
			},
			migrations: [{ tag: 'v1', new_sqlite_classes: ['ProofObject', 'UnpackLane'] }],
			limits: { cpu_ms: 300_000 }
		},
		null,
		4
	)
);

const log = createWriteStream(join(state, 'wrangler.log'));
const wrangler = join(worker, 'node_modules/.bin/wrangler');
const config = ['--config', join(state, 'wrangler.json')];

function once(args: string[]): string {
	const done = spawnSync(wrangler, args, {
		cwd: state,
		encoding: 'utf8',
		env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' }
	});
	log.write(done.stdout + done.stderr);
	if (done.status !== 0)
		throw new Error(`wrangler ${args[0]} failed: ${done.stderr.slice(-800)}`);
	return done.stdout;
}

if (deploy) {
	console.log(
		`deploying ${name}; if this stops early, delete it with wrangler delete --name ${name}`
	);
	const url = /https:\/\/\S+\.workers\.dev/.exec(once(['deploy', ...config]))?.[0];
	if (url === undefined) throw new Error('the deploy printed no workers.dev url');
	base = url;
}
const dev = spawn(
	wrangler,
	deploy
		? ['tail', name, '--format', 'json', ...config]
		: [
				'dev',
				'--local',
				'--config',
				join(state, 'wrangler.json'),
				'--persist-to',
				// a new directory each time, so the run finds an empty object
				join(state, `persist-${Date.now()}`),
				'--ip',
				'127.0.0.1',
				'--port',
				port,
				'--inspector-port',
				String(Number(port) + 1000)
			],
	{
		cwd: state,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' }
	}
);

/** Seconds since the current request was sent. */
let started = 0;
const since = () => (Date.now() - started) / 1000;

// when workerd logged each line, to hold against when the response stream delivered it
let logged = new Map<number, number>();
let partial = '';
const tail = createWriteStream(join(state, 'tail.json'));
dev.stdout!.on('data', (chunk: Buffer) => {
	log.write(chunk);
	if (deploy) tail.write(chunk);
	const lines = (partial + chunk.toString()).split('\n');
	partial = lines.pop()!;
	for (const text of lines) {
		const n = /^\{"n":(\d+),/.exec(text)?.[1];
		if (n !== undefined) logged.set(Number(n), since());
	}
});
dev.stderr!.on('data', (chunk: Buffer) => log.write(chunk));

interface Process {
	pid: number;
	ppid: number;
	rssBytes: number;
	cpuSeconds: number;
	command: string;
}

/** The workerd processes this script's wrangler started. */
function workerds(): Process[] {
	const rows = spawnSync('ps', ['-axo', 'pid=,ppid=,rss=,time=,command='], { encoding: 'utf8' })
		.stdout.split('\n')
		.map((text) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(text))
		.filter((match) => match !== null)
		.map((match) => ({
			pid: Number(match[1]),
			ppid: Number(match[2]),
			rssBytes: Number(match[3]) * 1024,
			cpuSeconds: match[4]!.split(':').reduce((sum, part) => sum * 60 + Number(part), 0),
			command: match[5]!
		}));
	const mine = new Set(deploy ? [] : [dev.pid!]);
	for (let grew = true; grew;) {
		grew = false;
		for (const row of rows) {
			if (mine.has(row.ppid) && !mine.has(row.pid)) {
				mine.add(row.pid);
				grew = true;
			}
		}
	}
	return rows.filter((row) => mine.has(row.pid) && /workerd serve/.test(row.command));
}

const usage = () => {
	const found = workerds();
	return {
		rssBytes: found.reduce((sum, p) => sum + p.rssBytes, 0),
		cpuSeconds: found.reduce((sum, p) => sum + p.cpuSeconds, 0)
	};
};

async function ready(): Promise<void> {
	for (let i = 0; i < 120; i++) {
		if (dev.exitCode !== null) break;
		const ok = await fetch(`${base}/health`).then(
			(r) => r.ok,
			() => false
		);
		if (ok) return;
		await Bun.sleep(1000);
	}
	throw new Error(`wrangler dev did not start, read ${join(state, 'wrangler.log')}`);
}

async function provision(label: string, lanes: boolean) {
	logged = new Map();
	const idle = usage();
	const samples: { at: number; rssBytes: number; cpuSeconds: number }[] = [];
	started = Date.now();
	const sampler = setInterval(() => {
		const used = usage();
		samples.push({
			at: since(),
			rssBytes: used.rssBytes,
			cpuSeconds: used.cpuSeconds - idle.cpuSeconds
		});
	}, 500);
	const laneParam = lanes ? '' : '&lanes=0';
	const response = await fetch(`${base}/run?id=${label}-${started}${laneParam}&token=${token}`, {
		headers: { 'accept-encoding': 'identity' },
		// a hung build ends here, with what it sent already on disk
		signal: AbortSignal.timeout(300_000),
		timeout: false
	} as RequestInit);
	const received: (Record<string, unknown> & { n: number; received: number })[] = [];
	let buffered = '';
	// a worker killed for memory or cpu cuts the stream, and what arrived is still the result
	let cut: string | null = response.ok ? null : `HTTP ${response.status}`;
	try {
		for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
			const at = since();
			const lines = (buffered + chunk).split('\n');
			buffered = lines.pop()!;
			for (const text of lines) {
				appendFileSync(
					join(state, `received-${label}.ndjson`),
					`${at.toFixed(1)} ${text}\n`
				);
				received.push({ ...JSON.parse(text), received: at });
			}
		}
	} catch (error) {
		cut = `${cut ?? ''} ${String(error)}`.trim();
	}
	const totalSeconds = since();
	clearInterval(sampler);
	// the longest stretch the event stream was silent, from the request to the first line and between lines
	const arrivals = [0, ...received.map((record) => record.received)];
	const longestSilenceSeconds = Math.max(
		0,
		...arrivals.slice(1).map((at, i) => at - arrivals[i]!)
	);
	const used = usage();
	const row = received.find((record) => record.row !== undefined)?.row as
		{ outcome?: string } | undefined;
	const lines = received
		.filter((record) => record.row === undefined)
		.map((record) => ({ ...record, logged: logged.get(record.n) ?? null }));
	const restored = await restore(`${label}-${started}`).catch((error) => ({
		error: String(error)
	}));
	const result = {
		label,
		row: row ?? null,
		restored,
		observed: {
			cut,
			lanes,
			totalSeconds,
			longestSilenceSeconds,
			cpuSeconds: used.cpuSeconds - idle.cpuSeconds,
			idleRssBytes: idle.rssBytes,
			peakRssBytes: Math.max(used.rssBytes, ...samples.map((sample) => sample.rssBytes))
		},
		lines,
		samples
	};
	for (const record of lines) {
		const { n, logged: at, received: got, ...rest } = record;
		// one line per package is too many to print; row.json keeps them all
		const step = rest.step as { done: number; total: number } | undefined;
		if (step && step.done !== 1 && step.done !== step.total) continue;
		if (rest.stage === 'fetch' && rest.request !== 1) continue;
		const what = rest.event ?? rest.stage;
		const progress = typeof rest.progress === 'number' ? rest.progress.toFixed(3) : '-';
		console.log(
			`${label} #${n} logged=${at?.toFixed(1)} received=${got.toFixed(1)}`,
			`progress=${progress} ${String(what).slice(0, 90)}`
		);
	}
	console.log(JSON.stringify({ label, row, restored, observed: result.observed }, null, 1));
	return result;
}

/** Fetches the object's bundle and loads its sql into a new database, to count what arrived. */
async function restore(id: string) {
	const response = await fetch(`${base}/bundle?id=${id}&token=${token}`, {
		signal: AbortSignal.timeout(60_000)
	});
	if (!response.ok) return { error: `HTTP ${response.status}` };
	const bytes = new Uint8Array(await response.arrayBuffer());
	const { header, sections } = decodeBundle(bytes);
	const file = join(state, `restored-${Date.now()}.sqlite`);
	const loaded = spawnSync('sqlite3', ['-bail', '-safe', file], {
		input: sections.find((section) => section.name === 'database.sql')!.bytes
	});
	if (loaded.status !== 0) return { error: loaded.stderr.toString().slice(0, 400) };
	const count = (table: string) =>
		spawnSync('sqlite3', [file, `SELECT COUNT(*) FROM ${table}`], {
			encoding: 'utf8'
		}).stdout.trim();
	return {
		bundleBytes: bytes.byteLength,
		rows: header.rows,
		sections: sections.map((section) => `${section.name} ${section.bytes.byteLength}`),
		tables: count("sqlite_master WHERE type = 'table'"),
		users: count('users'),
		configRows: count('config'),
		routes: count('router')
	};
}

try {
	await ready();
	// tail attaches a few seconds after it starts
	if (deploy) await Bun.sleep(10_000);
	const doStore = await (await fetch(`${base}/do-store?token=${token}`)).json();
	console.log('do-store', JSON.stringify(doStore));
	const runs = [];
	runs.push(await provision('lanes-on', true));
	runs.push(await provision('lanes-off', false));
	writeFileSync(join(state, 'row.json'), `${JSON.stringify({ doStore, runs }, null, 2)}\n`);
	if (deploy) await Bun.sleep(30_000);
} finally {
	dev.kill('SIGINT');
	if (deploy) once(['delete', '--name', name, '--force', ...config]);
}
