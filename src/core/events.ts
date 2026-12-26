import type { BuildEvent } from './types';

/** Options for {@link createEventSink}. */
export interface EventSinkOptions {
	/** Coalescing window for `debug` and `info` events of one task and stage. Default 100. */
	minIntervalMs?: number;
	/** Millisecond clock. Default `Date.now`. */
	clock?: () => number;
}

/** Receives build events and delivers them numbered. */
export interface EventSink {
	/** Numbers the event and delivers it, or holds it when it coalesces with a recent event. */
	emit(event: Omit<BuildEvent, 'seq'>): void;
	/** Delivers every held event, keeping the latest held event for each task and stage. */
	flush(): void;
	/** Events delivered so far. The last delivered `seq` equals this. */
	readonly count: number;
}

/**
 * Ends the current turn. A Worker sends what a progress handler wrote only once the code that
 * raised the event yields, and hashing and SQLite writes never do.
 */
export function nextTurn(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Creates an event sink that numbers events from 1 as they are delivered. A `debug` or `info` event
 * is delivered at once unless one for the same task and stage was delivered less than `minIntervalMs`
 * ago; then it is held and replaces any earlier held event, until `flush` or the next event past the
 * window. `warn` and `error` events are never held or dropped, and they flush held events first so
 * the order holds. An event that moves `progress` by a point or more is delivered at once, and once
 * any event has carried `progress` every later one carries the highest value so far.
 */
export function createEventSink(
	onEvent?: (event: BuildEvent) => void,
	options: EventSinkOptions = {}
): EventSink {
	const minIntervalMs = options.minIntervalMs ?? 100;
	const clock = options.clock ?? Date.now;
	const lastDelivered = new Map<string, number>();
	const held = new Map<string, Omit<BuildEvent, 'seq'>>();
	let count = 0;
	let progress: number | undefined;

	const deliver = (event: Omit<BuildEvent, 'seq'>) => {
		count++;
		if (event.progress !== undefined) {
			progress = Math.max(progress ?? 0, Math.min(event.progress, 1));
		}
		onEvent?.({ ...event, ...(progress === undefined ? {} : { progress }), seq: count });
	};

	const flush = () => {
		for (const [key, event] of held) {
			deliver(event);
			lastDelivered.set(key, clock());
		}
		held.clear();
	};

	return {
		emit(event) {
			if (event.severity === 'warn' || event.severity === 'error') {
				flush();
				deliver(event);
				return;
			}
			const key = JSON.stringify([event.task, event.stage]);
			const now = clock();
			const last = lastDelivered.get(key);
			// workerd's clock stands still during synchronous work, so movement also delivers
			const moved = (event.progress ?? 0) - (progress ?? 0) >= 0.01;
			if (moved || last === undefined || now - last >= minIntervalMs) {
				held.delete(key);
				deliver(event);
				lastDelivered.set(key, now);
			} else {
				held.set(key, event);
			}
		},
		flush,
		get count() {
			return count;
		}
	};
}
