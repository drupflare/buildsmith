import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseLock } from '../../src/composer/lock';
import type { Candidate, Repository } from '../../src/composer/repository';
import { candidateOfLocked, solve, type SolveStats } from '../../src/composer/solver';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';

const VARBASE = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site';
const ENABLED = process.env.BENCH === '1' && existsSync(`${VARBASE}/composer.lock`);

type Variant = 'relaxed' | 'conflicting' | 'dead-newer' | 'virtual-stall';

function withVersion(c: Candidate, version: string, require: Record<string, string>): Candidate {
	return { ...c, version, require, raw: { ...c.raw, version, require } };
}

function relaxed(require: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(require).map(([n, text]) => [
			n,
			/^(php|ext-|lib-|composer-)/.test(n) ? text : '*'
		])
	);
}

// 20 versions below `c`: patches first, then lower minors
function olderVersions(c: Candidate): string[] {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(c.version);
	if (!m) return [];
	const [maj, min, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
	const out: string[] = [];
	for (let mi = min; mi >= 0 && out.length < 20; mi--) {
		for (let pa = mi === min ? patch - 1 : 9; pa >= 0 && out.length < 20; pa--) {
			out.push(`${maj}.${mi}.${pa}`);
		}
	}
	return out;
}

function graph(variants: Variant[]): Map<string, Candidate[]> {
	const lock = parseLock(readFileSync(`${VARBASE}/composer.lock`, 'utf8'));
	const out = new Map<string, Candidate[]>();
	let index = 0;
	for (const pkg of lock.packages) {
		const base = candidateOfLocked(pkg);
		const list: Candidate[] = [];
		index++;
		if (
			variants.includes('dead-newer') &&
			index % 3 === 0 &&
			/^v?\d+\.\d+\.\d+$/.test(base.version)
		) {
			const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(base.version) as RegExpExecArray;
			for (let k = 5; k >= 1; k--) {
				list.push(
					withVersion(base, `${Number(m[1]) + 1}.${k}.0`, {
						...base.require,
						'drupal/core': '^12.0'
					})
				);
			}
		}
		if (
			variants.includes('virtual-stall') &&
			index % 50 === 7 &&
			olderVersions(base).length > 0
		) {
			// the newest version needs a virtual package nothing provides; older ones do not
			list.push(
				withVersion(base, base.version, { ...base.require, 'psr/never-provided': '^1.0' })
			);
		} else {
			list.push(base);
		}
		for (const [i, version] of olderVersions(base).entries()) {
			let require = variants.includes('relaxed') ? relaxed(base.require) : base.require;
			if (variants.includes('conflicting') && i % 2 === 1) {
				require = { ...require, 'drupal/core': '~11.3.0' };
			}
			list.push(withVersion(base, version, require));
		}
		out.set(pkg.name, list);
	}
	return out;
}

async function run(variants: Variant[]): Promise<{ stats: SolveStats; packages: number }> {
	const lockText = readFileSync(`${VARBASE}/composer.lock`, 'utf8');
	const composer = JSON.parse(readFileSync(`${VARBASE}/composer.json`, 'utf8'));
	const lock = parseLock(lockText);
	const platform: Record<string, string> = {
		php: '8.5.0',
		'php-64bit': '8.5.0',
		'composer-plugin-api': '2.9.0',
		'composer-runtime-api': '2.2.0'
	};
	for (const p of lock.packages) {
		for (const name of Object.keys(p.require)) {
			if (/^(ext|lib)-/.test(name)) platform[name] = '99.0.0';
		}
	}
	const data = graph(variants);
	const repo: Repository = {
		name: 'bench',
		versions: async (name) => data.get(name) ?? null
	};
	const result = await solve({
		require: composer.require,
		dev: false,
		repositories: [repo],
		platform,
		minimumStability: 'dev',
		preferStable: true,
		meter: new BudgetMeter({
			...defaultBudget(),
			maxDecisions: Number(process.env.BENCH_MAX ?? 200_000)
		})
	});
	return { stats: result.stats, packages: result.packages.length };
}

describe.skipIf(!ENABLED)('solver benchmark on the Varbase graph', () => {
	const cases: [string, Variant[]][] = [
		['20 older versions with relaxed requirements', ['relaxed']],
		['plus older minors that need an older core', ['relaxed', 'conflicting']],
		['plus newer versions that need core 12', ['relaxed', 'conflicting', 'dead-newer']],
		[
			'plus newest versions that need a virtual package nobody provides',
			['relaxed', 'conflicting', 'dead-newer', 'virtual-stall']
		]
	];
	for (const [title, variants] of cases) {
		it(
			title,
			async () => {
				let stats: SolveStats;
				let packages = 0;
				try {
					({ stats, packages } = await run(variants));
				} catch (error) {
					const detail = (error as { detail?: { stats?: SolveStats } }).detail;
					if (!detail?.stats) throw error;
					stats = detail.stats;
					process.stdout.write(`BENCH exhausted: ${title}\n`);
					if (process.env.BENCH_OUT)
						appendFileSync(process.env.BENCH_OUT, `EXHAUSTED ${title}\n`);
				}
				const line = `BENCH ${title}: packages ${packages}, decisions ${stats.decisions}, backtracks ${stats.backtracks}, memoHits ${stats.memoHits}, maxDepth ${stats.maxDepth}, loaded ${stats.candidatesLoaded}, requests ${stats.metadataRequests}, wallMs ${stats.wallMs}, top ${JSON.stringify(stats.attempts.slice(0, 3))}\n`;
				process.stdout.write(line);
				if (process.env.BENCH_OUT) appendFileSync(process.env.BENCH_OUT, line);
				expect(stats.decisions).toBeLessThan(Number(process.env.BENCH_MAX ?? 200_000));
			},
			300_000
		);
	}
});
