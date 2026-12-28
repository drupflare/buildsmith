import { BuildsmithError, isBuildsmithError, type SerializedError } from '../../../core/errors';
import type { LaneWrites } from '../../../db/forward';
import type { ModuleOrder } from './order';

/**
 * The configuration half of {@link SplitPrimary.settle}, for a host that rebuilds caches itself,
 * such as a Durable Object that does it in steps.
 */
export const DRUPAL_SPLIT_CONFIG = String.raw`// optional config whose dependencies arrived in different batches
\Drupal::service('config.installer')->installOptionalConfig();
// token makes a view mode only for the entity types there when it was installed
if (\Drupal::moduleHandler()->moduleExists('token')) {
	\Drupal::moduleHandler()->loadInclude('token', 'install');
	token_install();
}`;

/** PHP for {@link SplitPrimary.settle}, run on the booted site. */
export const DRUPAL_SPLIT_SETTLE = `${DRUPAL_SPLIT_CONFIG}\ndrupal_flush_all_caches();`;

/** The object that holds the site. */
export interface SplitPrimary {
	install(modules: string[]): Promise<void>;
	/**
	 * Marks the database as it is; the returned function puts it back, and drops any cached
	 * interpreter. Without it a batch that fails stops the install. A Durable Object can use
	 * `getCurrentBookmark` and `onNextSessionRestoreBookmark`, a file database a copy.
	 */
	checkpoint?(): Promise<() => Promise<void>>;
	/** Commits a lane's writes. Throws `Conflict` and writes nothing when they no longer fit. */
	apply(writes: LaneWrites): Promise<void>;
	/** After each wave: the work that needs every batch, such as optional config and a rebuild. */
	settle(): Promise<void>;
}

export type LaneReply = { ok: true; writes: LaneWrites } | { ok: false; error: SerializedError };

/** A helper object. Each job starts from a new copy of the primary. */
export interface SplitLane {
	/** `lane` is unique to the job, so two jobs never mint the same id. */
	install(job: { modules: string[]; lane: number }): Promise<LaneReply>;
}

export interface SplitReport {
	/** Batches whose writes a lane forwarded. */
	forwarded: number;
	/** Batches the primary installed itself after a lane could not. */
	rerun: { modules: string[]; why: string }[];
	/** Batches that failed on the primary, were rolled back and installed in halves. */
	repaired: { modules: string[]; why: string }[];
	/** Modules that did not install even on their own. The site was put back each time. */
	failed: { module: string; why: string }[];
}

/**
 * Installs modules in the order {@link ModuleOrder} gives. The first wave and any wave of one batch
 * install on the primary. The batches of a wider wave install on lanes at once and their writes are
 * applied in batch order. A batch whose lane fails, or whose writes conflict, installs on the
 * primary, so the result never depends on a lane succeeding.
 *
 * A batch that fails on the primary is rolled back and installed in halves; a module that fails
 * twice on its own is left out and listed in `failed`. Check that list: the call still resolves.
 *
 * @throws {BuildsmithError} `Unsatisfiable` when a batch fails and the primary has no checkpoint
 */
export async function splitInstall(options: {
	order: ModuleOrder;
	primary: SplitPrimary;
	lanes: readonly SplitLane[];
}): Promise<SplitReport> {
	const { order, primary, lanes } = options;
	const report: SplitReport = { forwarded: 0, rerun: [], repaired: [], failed: [] };
	const install = (modules: string[]) => installOnPrimary(primary, modules, report);
	// settling is repeatable, so a failure that does not repeat costs one more call
	const settle = () => primary.settle().catch(() => primary.settle());
	let job = 0;
	if (order.first.length > 0) {
		for (const modules of order.first) await install(modules);
		await settle();
	}
	for (const wave of order.waves) {
		if (wave.length === 1 || lanes.length === 0) {
			for (const modules of wave) await install(modules);
			await settle();
			continue;
		}
		const replies = new Array<LaneReply>(wave.length);
		let next = 0;
		await Promise.all(
			lanes.map(async (lane) => {
				while (next < wave.length) {
					const at = next++;
					const id = ++job;
					replies[at] = await lane
						.install({ modules: wave[at]!, lane: id })
						.catch((error: unknown) => ({ ok: false, error: asError(error) }));
				}
			})
		);
		for (const [at, reply] of replies.entries()) {
			const modules = wave[at]!;
			let why: string | undefined;
			if (reply.ok) {
				try {
					await primary.apply(reply.writes);
					report.forwarded++;
				} catch (error) {
					if (!isBuildsmithError(error, 'Conflict')) throw error;
					why = error.message;
				}
			} else {
				why = reply.error.message;
			}
			if (why !== undefined) {
				report.rerun.push({ modules, why });
				await install(modules);
			}
		}
		await settle();
	}
	return report;
}

// a failed module_installer call leaves modules enabled whose hooks never ran, so the database
// goes back before anything is tried again
async function installOnPrimary(
	primary: SplitPrimary,
	modules: string[],
	report: SplitReport,
	attempt = 1
): Promise<void> {
	const rollback = await primary.checkpoint?.();
	let why: string;
	try {
		return await primary.install(modules);
	} catch (error) {
		why = asError(error).message;
	}
	if (!rollback) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`${modules.join(', ')} did not install: ${why}`,
			{
				stage: 'execute',
				remedy: 'give the primary a checkpoint so a failed batch can be retried',
				detail: { report }
			}
		);
	}
	await rollback();
	if (modules.length > 1) {
		report.repaired.push({ modules, why });
		const half = Math.ceil(modules.length / 2);
		await installOnPrimary(primary, modules.slice(0, half), report);
		await installOnPrimary(primary, modules.slice(half), report);
	} else if (attempt === 1) {
		await installOnPrimary(primary, modules, report, 2);
	} else {
		report.failed.push({ module: modules[0]!, why });
	}
}

function asError(error: unknown): SerializedError {
	return isBuildsmithError(error)
		? error.toJSON()
		: new BuildsmithError(
				'Unsatisfiable',
				error instanceof Error ? error.message : String(error)
			).toJSON();
}
