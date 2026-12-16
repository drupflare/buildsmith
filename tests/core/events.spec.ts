import { describe, expect, it } from 'vitest';
import { createEventSink } from '../../src/core/events';
import type { BuildEvent } from '../../src/core/types';

type Emit = Omit<BuildEvent, 'seq'>;

const info = (task: string, stage: BuildEvent['stage'], message: string): Emit => ({
	task,
	stage,
	severity: 'info',
	message
});

function manualClock() {
	let now = 0;
	return { clock: () => now, at: (t: number) => (now = t) };
}

describe('event sink', () => {
	it('numbers delivered events from 1 with no gaps', () => {
		const seen: BuildEvent[] = [];
		const sink = createEventSink((e) => seen.push(e));
		sink.emit({ task: 't', stage: 'fetch', severity: 'warn', message: 'a' });
		sink.emit({ task: 't', stage: 'fetch', severity: 'warn', message: 'b' });
		sink.emit({ task: 't', stage: 'fetch', severity: 'error', message: 'c' });
		expect(seen.map((e) => e.seq)).toEqual([1, 2, 3]);
		expect(sink.count).toBe(3);
	});

	it('keeps the first and the latest of a burst of info events for one task and stage', () => {
		const { clock, at } = manualClock();
		const seen: BuildEvent[] = [];
		const sink = createEventSink((e) => seen.push(e), { clock });
		sink.emit(info('t', 'fetch', 'a'));
		at(10);
		sink.emit(info('t', 'fetch', 'b'));
		at(20);
		sink.emit(info('t', 'fetch', 'c'));
		expect(seen.map((e) => e.message)).toEqual(['a']);
		sink.flush();
		expect(seen.map((e) => e.message)).toEqual(['a', 'c']);
		expect(seen.map((e) => e.seq)).toEqual([1, 2]);
		expect(sink.count).toBe(2);
	});

	it('delivers again once the interval has passed and drops the older pending event', () => {
		const { clock, at } = manualClock();
		const seen: BuildEvent[] = [];
		const sink = createEventSink((e) => seen.push(e), { clock, minIntervalMs: 100 });
		sink.emit(info('t', 'fetch', 'a'));
		at(50);
		sink.emit(info('t', 'fetch', 'b'));
		at(150);
		sink.emit(info('t', 'fetch', 'c'));
		sink.flush();
		expect(seen.map((e) => e.message)).toEqual(['a', 'c']);
	});

	it('does not coalesce events from different tasks or stages', () => {
		const { clock } = manualClock();
		const seen: BuildEvent[] = [];
		const sink = createEventSink((e) => seen.push(e), { clock });
		sink.emit(info('t1', 'fetch', 'a'));
		sink.emit(info('t1', 'verify', 'b'));
		sink.emit(info('t2', 'fetch', 'c'));
		expect(seen.map((e) => e.message)).toEqual(['a', 'b', 'c']);
	});

	it('never coalesces or drops warn and error events', () => {
		const seen: BuildEvent[] = [];
		const sink = createEventSink((e) => seen.push(e), { clock: () => 0 });
		sink.emit({ task: 't', stage: 'fetch', severity: 'warn', message: 'w1' });
		sink.emit({ task: 't', stage: 'fetch', severity: 'warn', message: 'w2' });
		sink.emit({ task: 't', stage: 'fetch', severity: 'error', message: 'e1' });
		sink.emit({ task: 't', stage: 'fetch', severity: 'error', message: 'e2' });
		expect(seen.map((e) => e.message)).toEqual(['w1', 'w2', 'e1', 'e2']);
	});

	it('delivers a pending debug event before a warning so the order holds', () => {
		const { clock, at } = manualClock();
		const seen: BuildEvent[] = [];
		const sink = createEventSink((e) => seen.push(e), { clock });
		sink.emit({ task: 't', stage: 'fetch', severity: 'debug', message: 'd1' });
		at(10);
		sink.emit({ task: 't', stage: 'fetch', severity: 'debug', message: 'd2' });
		sink.emit({ task: 't', stage: 'fetch', severity: 'warn', message: 'w' });
		expect(seen.map((e) => e.message)).toEqual(['d1', 'd2', 'w']);
		expect(seen.map((e) => e.seq)).toEqual([1, 2, 3]);
	});

	it('works without a callback', () => {
		const sink = createEventSink();
		sink.emit({ task: 't', stage: 'fetch', severity: 'error', message: 'e' });
		expect(sink.count).toBe(1);
	});
});
