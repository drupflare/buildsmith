import type { BuildsmithError, Stage } from '../core/errors';
import type { Digest } from '../core/hash';
import type { Assurance, OutcomeKind, Plan, Receipt, Relaxation } from '../core/types';

type Selected = Receipt['selected'][number];
type Execution = NonNullable<Receipt['execution']>[number];

/** What the tasks of one run report back for the receipt. Resumed tasks report nothing here. */
export interface Accumulator {
	assurance?: Assurance;
	selected: Selected[];
	relaxations: Relaxation[];
	execution: Execution[];
	remaining: string[];
	effectiveLock?: 'replayed' | 'solved';
}

export function newAccumulator(): Accumulator {
	return { selected: [], relaxations: [], execution: [], remaining: [] };
}

/** Maps a failure to an outcome. Owed capabilities and refused credentials are `blocked`, not `failed`. */
export function outcomeOf(error: BuildsmithError): OutcomeKind {
	switch (error.code) {
		case 'Conflict':
			return 'conflict';
		case 'ExecutionRequired':
		case 'UnsupportedFeature':
		case 'AuthRequired':
			return 'blocked';
		default:
			return 'failed';
	}
}

export interface ReceiptInput {
	plan: Plan;
	outcome: OutcomeKind;
	error?: BuildsmithError;
	stage?: Stage;
	acc: Accumulator;
	produced: Map<string, Digest>;
	reuse: Receipt['reuse'];
	timings: Record<string, number>;
}

/** Assembles the receipt for a finished run. `produced` holds task outputs keyed `taskId/name`. */
export function buildReceipt(input: ReceiptInput): Receipt {
	const { plan, acc, produced, error } = input;
	const remaining = [...acc.remaining];
	if (input.outcome === 'blocked' && error?.remedy) remaining.push(error.remedy);

	const outputs: Receipt['outputs'] = {};
	for (const t of plan.tasks) {
		for (const name of t.outputs) {
			outputs[`${t.id}/${name}`] = produced.has(`${t.id}/${name}`) ? 'present' : 'missing';
		}
	}

	const tree = latest(plan, produced, 'tree');
	const bundle = latest(plan, produced, 'bundle');
	const commit = latest(plan, produced, 'commit');

	return {
		plan: plan.digest,
		outcome: input.outcome,
		...(acc.assurance ? { assurance: acc.assurance } : {}),
		...(input.stage ? { stage: input.stage } : {}),
		...(error ? { error: error.toJSON() } : {}),
		constraints: {
			requested: { lock: plan.policy.lock, objective: plan.policy.objective },
			effective: acc.effectiveLock ? { lock: acc.effectiveLock } : {}
		},
		relaxations: acc.relaxations,
		selected: acc.selected,
		...(tree ? { tree } : {}),
		...(bundle ? { bundle } : {}),
		...(commit ? { commit: commit.slice('sha1:'.length) } : {}),
		...(acc.execution.length > 0 ? { execution: acc.execution } : {}),
		reuse: input.reuse,
		timings: input.timings,
		outputs,
		remaining
	};
}

function latest(plan: Plan, produced: Map<string, Digest>, name: string): Digest | undefined {
	for (let i = plan.tasks.length - 1; i >= 0; i--) {
		const t = plan.tasks[i]!;
		if (!t.outputs.includes(name)) continue;
		const digest = produced.get(`${t.id}/${name}`);
		if (digest !== undefined) return digest;
	}
	return undefined;
}
