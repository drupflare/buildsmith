/** A change between two snapshots of the same remote's files. */
export interface TreeChange {
	path: string;
	kind: 'added' | 'modified' | 'removed' | 'unchanged';
}

/**
 * Compares file identities in two snapshots. Both maps must contain only files owned by the same
 * remote; otherwise a removed path could belong to another source. This function performs no writes.
 *
 * @param current - Existing path-to-content-identity mapping.
 * @param incoming - Incoming path-to-content-identity mapping.
 * @returns Changes in path order, including unchanged files.
 * @since 1.0.0
 */
export function diffTrees(
	current: ReadonlyMap<string, string>,
	incoming: ReadonlyMap<string, string>
): TreeChange[] {
	const result: TreeChange[] = [];
	for (const [path, identity] of incoming) {
		const before = current.get(path);
		result.push({
			path,
			kind: before === undefined ? 'added' : before === identity ? 'unchanged' : 'modified'
		});
	}
	for (const path of current.keys())
		if (!incoming.has(path)) result.push({ path, kind: 'removed' });
	return result.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** A path a sync would take from a different owner. */
export interface Conflict {
	path: string;
	owner: string;
	claimant: string;
}

/**
 * Lists the incoming paths that another owner already holds. Two sources that both provide one path
 * cannot both be right, so a sync should stop and ask instead of letting the later one win. This
 * function performs no writes.
 *
 * @param incoming - Paths the claimant would write.
 * @param owners - Path to the owner that currently holds it.
 * @param claimant - The owner making the sync.
 * @returns One conflict per incoming path held by someone else, in incoming order.
 * @since 1.0.0
 */
export function detectConflicts(
	incoming: readonly string[],
	owners: ReadonlyMap<string, string>,
	claimant: string
): Conflict[] {
	const conflicts: Conflict[] = [];
	for (const path of incoming) {
		const owner = owners.get(path);
		if (owner !== undefined && owner !== claimant) conflicts.push({ path, owner, claimant });
	}
	return conflicts;
}

/** The smallest poll interval a remote may ask for; shorter ones saturate a request budget. */
export const MIN_POLL_MINUTES = 5;
/** The poll interval a remote uses unless told otherwise. */
export const DEFAULT_POLL_MINUTES = 60;

/**
 * Turns a requested poll interval into minutes. Zero, a negative number and a non-finite number turn
 * polling off, and anything else is raised to {@link MIN_POLL_MINUTES} and floored to a whole minute.
 *
 * @param minutes - The interval a caller asked for.
 * @returns The interval to schedule, or 0 for no polling.
 * @since 1.0.0
 */
export function clampInterval(minutes: number): number {
	if (!Number.isFinite(minutes) || minutes <= 0) return 0;
	return Math.max(MIN_POLL_MINUTES, Math.floor(minutes));
}

/** One remote's polling schedule. */
export interface PollState {
	id: string;
	intervalMinutes: number;
	lastCheckedMs: number;
	/** Set by a rate limit; nothing polls the remote before it. */
	backoffUntilMs: number;
}

/**
 * Lists the remotes due for a poll, oldest check first so one slow remote cannot starve the rest.
 * Polling-off remotes, remotes in backoff and remotes checked within their interval are skipped.
 *
 * @param states - Every remote's schedule.
 * @param nowMs - Epoch milliseconds.
 * @param limit - Most remotes to return in one batch. Defaults to 3.
 * @returns The ids to poll now.
 * @since 1.0.0
 */
export function duePolls(states: readonly PollState[], nowMs: number, limit = 3): string[] {
	return states
		.filter((s) => s.intervalMinutes > 0)
		.filter((s) => nowMs >= s.backoffUntilMs)
		.filter((s) => nowMs - s.lastCheckedMs >= s.intervalMinutes * 60_000)
		.sort((a, b) => a.lastCheckedMs - b.lastCheckedMs)
		.slice(0, limit)
		.map((s) => s.id);
}

/**
 * The wait after a rate limit. A positive `Retry-After` in seconds is used as given. Otherwise the wait
 * doubles from one minute with each attempt. Either way it is capped at one hour.
 *
 * @param attempt - The consecutive refusal count, starting at 1.
 * @param retryAfterSeconds - The provider's `Retry-After`, when it sent one.
 * @returns Milliseconds to wait.
 * @since 1.0.0
 */
export function backoffMs(attempt: number, retryAfterSeconds?: number | null): number {
	if (retryAfterSeconds !== undefined && retryAfterSeconds !== null && retryAfterSeconds > 0) {
		return Math.min(retryAfterSeconds * 1000, 3_600_000);
	}
	return Math.min(60_000 * 2 ** Math.max(0, attempt - 1), 3_600_000);
}
