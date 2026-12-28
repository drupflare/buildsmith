import { BuildsmithError, type SerializedError } from './errors';

const same = (a: Uint8Array, b: Uint8Array) =>
	a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);

/** One shard of a split step. Plain data, so it crosses RPC. */
export interface ShardJob {
	step: string;
	shard: number;
	items: string[];
}

/** The keyed bytes a shard produced, such as files or rows, or why it failed. */
export type ShardReply =
	{ ok: true; outputs: Record<string, Uint8Array> } | { ok: false; error: SerializedError };

/** Runs shards. A Durable Object stub with a `shard` method is one. */
export interface ShardWorker {
	shard(job: ShardJob): Promise<ShardReply>;
}

export interface SplitOptions {
	step: string;
	/** What the step loops over, such as module or template names. */
	items: readonly string[];
	workers: readonly ShardWorker[];
	/** Items in one shard. Default: enough for four shards a worker, since workers differ in speed. */
	shardSize?: number;
	signal?: AbortSignal;
}

/**
 * Splits a step whose output is keyed bytes across workers and unions the results. Only a step
 * whose items do not affect each other can be split. A worker takes the next shard as it finishes
 * one. Throws `Conflict` when two shards give different bytes for one key, and the shard's own
 * error when a shard fails; there is no partial result.
 */
export async function splitStep(options: SplitOptions): Promise<Map<string, Uint8Array>> {
	const { step, items, workers, signal } = options;
	if (workers.length === 0) {
		throw new BuildsmithError('Unsatisfiable', `${step} has no worker to run on`, {
			stage: 'transform'
		});
	}
	const size = Math.max(1, options.shardSize ?? Math.ceil(items.length / (workers.length * 4)));
	const shards: string[][] = [];
	for (let at = 0; at < items.length; at += size) shards.push(items.slice(at, at + size));
	const out = new Map<string, Uint8Array>();
	let next = 0;
	let failed = false;
	const run = async (worker: ShardWorker) => {
		while (!failed && next < shards.length) {
			signal?.throwIfAborted();
			const shard = next++;
			const reply = await worker.shard({ step, shard, items: shards[shard]! });
			if (!reply.ok) {
				const { code, message, stage, remedy, retrySafe, detail } = reply.error;
				throw new BuildsmithError(code, message, { stage, remedy, retrySafe, detail });
			}
			for (const [key, bytes] of Object.entries(reply.outputs)) {
				const held = out.get(key);
				if (held && !same(held, bytes)) {
					throw new BuildsmithError(
						'Conflict',
						`two shards of ${step} wrote different bytes for ${key}`,
						{
							stage: 'transform',
							remedy: 'run the step unsplit; its items depend on each other'
						}
					);
				}
				out.set(key, bytes);
			}
		}
	};
	await Promise.all(
		workers.map((worker) =>
			run(worker).catch((error: unknown) => {
				failed = true;
				throw error;
			})
		)
	);
	// sorted, so the result does not depend on which worker finished first
	return new Map([...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
