import { readFileSync } from 'node:fs';

export interface BenchRow {
	cell: string;
	tool: string;
	fixture: string;
	verdict: string;
	wallMs: number;
	userMs: number;
	sysMs: number;
	maxRssKb: number;
	requests: string;
	bytes: string;
	ops: string;
	load1: string;
	note: string;
}

/** Composer cell, Buildsmith cell and the gate each pair decides. */
const PAIRS: Array<[string, string, string]> = [
	['g6-cold-native', 'g6-cold', 'G6 cold unlocked solve'],
	['g6-warm-native', 'g6-warm', 'G6 warm unlocked solve'],
	['g5-install-native', 'g5-install-full', 'G5 cold locked install']
];

/** Two Buildsmith cells of one fixture: the gate is the ratio of the first to the second. */
const SELF_RATIOS: Array<[string, string, string]> = [
	['g5-install-full', 'g4-prepared-repeat', 'G4 full install / exact repeat'],
	['g5-install-full', 'g7-prepared-changed-one', 'G7 full install / one changed package']
];

export function parseTsv(text: string): BenchRow[] {
	const [header, ...lines] = text.trim().split('\n');
	const keys = (header ?? '').split('\t');
	return lines.map((line) => {
		const cells = line.split('\t');
		const get = (key: string) => cells[keys.indexOf(key)] ?? '';
		return {
			cell: get('cell'),
			tool: get('tool'),
			fixture: get('fixture'),
			verdict: get('verdict'),
			wallMs: Number(get('wall_ms')),
			userMs: Number(get('cpu_user_ms')),
			sysMs: Number(get('cpu_sys_ms')),
			maxRssKb: Number(get('max_rss_kb')),
			requests: get('requests'),
			bytes: get('bytes'),
			ops: get('ops'),
			load1: get('load1'),
			note: get('note')
		};
	});
}

const seconds = (ms: number) => (ms / 1000).toFixed(1);
const megabytes = (n: number) => (n / 1024).toFixed(0);
const clean = (text: string) => text.replace(/\|/g, '/');

export function summarize(rows: BenchRow[]): string {
	const lines = [
		'| cell | tool | fixture | verdict | wall s | cpu user s | peak RSS MB | HTTP requests | HTTP bytes | ops | load1 | note |',
		'|---|---|---|---|---|---|---|---|---|---|---|---|'
	];
	for (const r of rows) {
		lines.push(
			`| ${r.cell} | ${r.tool} | ${r.fixture} | ${r.verdict} | ${seconds(r.wallMs)} | ${seconds(r.userMs)} | ${megabytes(r.maxRssKb)} | ${r.requests} | ${r.bytes} | ${clean(r.ops)} | ${r.load1} | ${clean(r.note)} |`
		);
	}
	const find = (cell: string, fixture: string) =>
		rows.find((r) => r.cell === cell && r.fixture === fixture);
	const ratios = [
		'',
		'| gate | fixture | numerator wall s | denominator wall s | ratio |',
		'|---|---|---|---|---|'
	];
	const fixtures = [...new Set(rows.map((r) => r.fixture))];
	const pair = (label: string, num: BenchRow | undefined, den: BenchRow | undefined) => {
		if (!num || !den || den.wallMs === 0) return;
		ratios.push(
			`| ${label} | ${num.fixture} | ${seconds(num.wallMs)} | ${seconds(den.wallMs)} | ${(num.wallMs / den.wallMs).toFixed(2)}x |`
		);
	};
	for (const fixture of fixtures) {
		for (const [composer, buildsmith, label] of PAIRS) {
			pair(
				`${label} (composer / buildsmith)`,
				find(composer, fixture),
				find(buildsmith, fixture)
			);
		}
		for (const [num, den, label] of SELF_RATIOS) {
			pair(label, find(num, fixture), find(den, fixture));
		}
	}
	return [...lines, ...ratios, ''].join('\n');
}

if (import.meta.main) {
	const path = process.argv[2];
	if (!path) throw new Error('usage: bun bench/summarize.ts <results.tsv>');
	process.stdout.write(summarize(parseTsv(readFileSync(path, 'utf8'))));
}
