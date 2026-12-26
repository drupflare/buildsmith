import { describe, expect, it } from 'vitest';
import { parseTsv, summarize } from '../../bench/summarize';

const HEADER =
	'cell\ttool\tfixture\tverdict\twall_ms\tcpu_user_ms\tcpu_sys_ms\tmax_rss_kb\trequests\tbytes\tops\tload1\tnote';

describe('bench summarize', () => {
	it('pairs a composer cell with its buildsmith cell as a ratio', () => {
		const tsv = [
			HEADER,
			'g6-cold-native\tcomposer\tessex\tsolved\t40000\t1000\t100\t500000\tn/a\tn/a\tn/a\t1.00\t',
			'g6-cold\tbuildsmith\tessex\tsolved\t10000\t9000\t300\t900000\t120\t5000\tdecisions 1; backtracks 0; metadata 3\t1.00\t'
		].join('\n');
		const out = summarize(parseTsv(tsv));
		expect(out).toContain(
			'| G6 cold unlocked solve (composer / buildsmith) | essex | 40.0 | 10.0 | 4.00x |'
		);
	});

	it('reports the full install over the exact repeat as a self ratio', () => {
		const tsv = [
			HEADER,
			'g5-install-full\tbuildsmith\twebcms\tinstalled\t60000\t50000\t500\t2000000\t300\t177000000\tmode full\t1.00\t',
			'g4-prepared-repeat\tbuildsmith\twebcms\tinstalled\t600\t500\t10\t100000\t0\t0\tmode hit\t1.00\t'
		].join('\n');
		const out = summarize(parseTsv(tsv));
		expect(out).toContain('| G4 full install / exact repeat | webcms | 60.0 | 0.6 | 100.00x |');
	});

	it('keeps a failed cell in the table without a ratio', () => {
		const tsv = [
			HEADER,
			'g6-warm\tbuildsmith\tlocalgov_microsites\tbudget-exhausted\t5000\t4000\t100\t300000\t0\t0\tdecisions 20000\t1.00\tdecisions limit'
		].join('\n');
		const out = summarize(parseTsv(tsv));
		expect(out).toContain(
			'| g6-warm | buildsmith | localgov_microsites | budget-exhausted | 5.0 |'
		);
		expect(out).not.toContain('x |');
	});
});
