import { readFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { replayRepositories, TARGET_PLATFORM } from '../scripts/classify-legacy';
import {
	compositeRepository,
	type ParsedLock,
	parseLock,
	repositoriesWithWarnings,
	solve
} from '../src/composer';
import {
	createMemoryPreparedStore,
	installPrepared,
	type PreparedRecord
} from '../src/composer/prepared';
import { BudgetMeter, defaultBudget } from '../src/core/budget';
import { isBuildsmithError } from '../src/core/errors';
import type { Policy } from '../src/core/types';
import { createMemoryHost } from '../src/hosts/memory';

type Json = Record<string, unknown>;

/** One TSV row. Counters that do not apply to a cell are written as `n/a`. */
interface Row {
	cell: string;
	fixture: string;
	verdict: string;
	wallMs: number;
	userMs: number;
	sysMs: number;
	maxRssKb: number;
	requests: number | string;
	bytes: number | string;
	ops: string;
	load1: number;
	note: string;
}

const RECORD =
	process.env.BENCH_RECORD ?? join(process.env.HOME ?? '', 'buildsmith-rig/classify/record6');
const [kind, fixture, arg] = process.argv.slice(2);

function countingFetch(counter: { requests: number; bytes: number }): typeof fetch {
	return (async (input, init) => {
		counter.requests++;
		const response = await fetch(input, init);
		if (!response.body) return response;
		const body = response.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					counter.bytes += chunk.byteLength;
					controller.enqueue(chunk);
				}
			})
		);
		return new Response(body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers
		});
	}) as typeof fetch;
}

function rootOf(cj: Json) {
	return {
		...(cj.replace ? { rootReplace: cj.replace as Record<string, string> } : {}),
		...(cj.provide ? { rootProvide: cj.provide as Record<string, string> } : {}),
		...(typeof cj.version === 'string' ? { rootVersion: cj.version } : {})
	};
}

function readComposerJson(id: string): Json {
	return JSON.parse(readFileSync(join(RECORD, id, 'composer.json'), 'utf8')) as Json;
}

function emit(row: Row): void {
	const cells = [
		row.cell,
		'buildsmith',
		row.fixture,
		row.verdict,
		Math.round(row.wallMs),
		Math.round(row.userMs),
		Math.round(row.sysMs),
		row.maxRssKb,
		row.requests,
		row.bytes,
		row.ops,
		row.load1.toFixed(2),
		row.note.replace(/[\t\n]/g, ' ').slice(0, 200)
	];
	console.log(cells.join('\t'));
}

/** Starts a measurement; the returned function ends it and reads the CPU and memory since then. */
function measure() {
	const load1 = loadavg()[0] ?? 0;
	const cpu0 = process.cpuUsage();
	const t0 = performance.now();
	return () => {
		const cpu = process.cpuUsage(cpu0);
		return {
			wallMs: performance.now() - t0,
			userMs: cpu.user / 1000,
			sysMs: cpu.system / 1000,
			maxRssKb: process.resourceUsage().maxRSS,
			load1
		};
	};
}

/** Solves the root composer.json with require-dev included, as `composer update` does. */
async function solveCell(id: string, warm: boolean): Promise<void> {
	const cj = readComposerJson(id);
	const net = { requests: 0, bytes: 0 };
	const meter = new BudgetMeter(defaultBudget('latency'));
	const host = createMemoryHost({ fetch: countingFetch(net) });
	const end = measure();
	let verdict = 'solved';
	let ops = '';
	let note = '';
	try {
		const built = warm
			? replayRepositories(join(RECORD, id))
			: repositoriesWithWarnings(cj, { host, meter });
		const solved = await solve({
			require: (cj.require as Record<string, string> | undefined) ?? {},
			requireDev: (cj['require-dev'] as Record<string, string> | undefined) ?? {},
			dev: true,
			repositories: [compositeRepository(built.repositories)],
			platform: TARGET_PLATFORM,
			minimumStability: cj['minimum-stability'] as string | undefined,
			...rootOf(cj),
			meter
		});
		const s = solved.stats;
		ops = `decisions ${s.decisions}; backtracks ${s.backtracks}; metadata ${s.metadataRequests}`;
		note = `packages ${solved.packages.length}, dev ${solved.packagesDev.length}, relaxations ${solved.warnings.length}`;
	} catch (error) {
		if (!isBuildsmithError(error)) throw error;
		verdict = error.code === 'Unsatisfiable' ? 'unsolvable' : error.code;
		note = error.message;
	}
	const m = end();
	emit({
		cell: warm ? 'g6-warm' : 'g6-cold',
		fixture: id,
		verdict,
		...m,
		requests: net.requests,
		bytes: net.bytes,
		ops,
		note
	});
}

/** Installs the lock three ways in one process: full, exact repeat, and one changed package. */
async function installCells(id: string): Promise<void> {
	const cj = readComposerJson(id);
	const lock = parseLock(readFileSync(join(RECORD, id, 'composer.lock'), 'utf8'));
	const net = { requests: 0, bytes: 0 };
	const host = createMemoryHost({ fetch: countingFetch(net) });
	const store = createMemoryPreparedStore();
	const phase = async (
		cell: string,
		lk: ParsedLock,
		previous?: PreparedRecord
	): Promise<PreparedRecord | undefined> => {
		net.requests = 0;
		net.bytes = 0;
		const meter = new BudgetMeter(defaultBudget('latency'));
		const policy: Policy = {
			lock: 'frozen',
			objective: 'latency',
			compression: { mode: 'auto' },
			trustScope: 'bench',
			budget: meter.budget
		};
		const end = measure();
		let verdict = 'installed';
		let ops = '';
		let note = '';
		let record: PreparedRecord | undefined;
		try {
			const res = await installPrepared({
				lock: lk,
				composerJson: cj,
				host,
				meter,
				policy,
				store,
				...(previous ? { previous } : {})
			});
			record = res.record;
			const s = res.stats;
			ops = `mode ${res.mode}; reused ${s.reused}; extracted ${s.extracted}; files ${s.files}`;
		} catch (error) {
			if (!isBuildsmithError(error)) throw error;
			verdict = error.code;
			note = error.message;
		}
		const m = end();
		emit({
			cell,
			fixture: id,
			verdict,
			...m,
			requests: net.requests,
			bytes: net.bytes,
			ops,
			note
		});
		return record;
	};

	const full = await phase('g5-install-full', lock);
	await phase('g4-prepared-repeat', lock);
	const changed = structuredClone(lock);
	const target =
		changed.packages.find((p) => p.name === 'drupal/token') ??
		changed.packages.find((p) => p.name.startsWith('drupal/'));
	if (target) {
		target.version = `${target.version}+bench`;
		target.raw = { ...target.raw, version: target.version };
	}
	await phase('g7-prepared-changed-one', changed, full);
}

if (kind === 'solve' && fixture) {
	await solveCell(fixture, arg === 'warm');
} else if (kind === 'install' && fixture) {
	await installCells(fixture);
} else {
	throw new Error('usage: bun bench/cells.ts solve <fixture> cold|warm | install <fixture>');
}
