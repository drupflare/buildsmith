import { describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { canonicalJson, sealPlan, verifyPlan } from '../../src/core/canonical';
import { BuildsmithError, ERROR_CODES, toBuildsmithError } from '../../src/core/errors';
import {
	createHasher,
	digestOf,
	fromHex,
	gitObjectId,
	hashingStream,
	parseDigest,
	sha256Hex,
	toHex
} from '../../src/core/hash';
import type { Policy, Target } from '../../src/core/types';

const target: Target = { os: 'linux', arch: 'wasm32', runtime: { name: 'php', version: '8.5.0' } };
const policy: Policy = {
	compatibility: { mode: 'strict' },
	lock: 'frozen',
	objective: 'latency',
	compression: { mode: 'auto' },
	trustScope: 'test',
	budget: defaultBudget()
};

describe('errors', () => {
	it('carries a stable code and defaults retry safety by code', () => {
		const e = new BuildsmithError('NetworkFailure', 'down', { stage: 'fetch' });
		expect(e.retrySafe).toBe(true);
		expect(new BuildsmithError('IntegrityMismatch', 'bad').retrySafe).toBe(false);
		expect(e.toJSON()).toEqual({
			code: 'NetworkFailure',
			message: 'down',
			stage: 'fetch',
			retrySafe: true
		});
		expect(ERROR_CODES).toHaveLength(10);
	});

	it('wraps foreign errors and keeps Buildsmith ones', () => {
		const own = new BuildsmithError('Conflict', 'moved');
		expect(toBuildsmithError(own)).toBe(own);
		expect(toBuildsmithError(new Error('boom')).code).toBe('NetworkFailure');
		expect(toBuildsmithError('text', 'PolicyDenied').message).toBe('text');
	});
});

describe('hash', () => {
	it('matches known SHA-256 and git object vectors', () => {
		expect(sha256Hex('abc')).toBe(
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
		);
		expect(gitObjectId('blob', new TextEncoder().encode('hello\n'))).toBe(
			'ce013625030ba8dba906f756967f9e9ca394464a'
		);
	});

	it('hashes incrementally to the same value as one shot', () => {
		const bytes = new TextEncoder().encode('incremental hashing');
		const h = createHasher('sha256').update(bytes.subarray(0, 5)).update(bytes.subarray(5));
		expect(toHex(h.digest())).toBe(sha256Hex(bytes));
	});

	it('round-trips hex and parses digests', () => {
		expect(fromHex('00ff10')).toEqual(Uint8Array.of(0, 255, 16));
		expect(() => fromHex('abc')).toThrow(TypeError);
		const d = digestOf('sha256', Uint8Array.of(1));
		expect(parseDigest(d).algorithm).toBe('sha256');
		expect(() => parseDigest('sha1:abc')).toThrow(TypeError);
	});

	it('hashes a stream while it passes through', async () => {
		const hs = hashingStream('sha256');
		const data = new TextEncoder().encode('stream body');
		const out = await new Response(
			new Blob([data]).stream().pipeThrough(hs.stream)
		).arrayBuffer();
		expect(out.byteLength).toBe(data.length);
		expect(hs.bytes()).toBe(data.length);
		expect(hs.digest()).toBe(digestOf('sha256', data));
	});
});

describe('budget', () => {
	it('throws BudgetExhausted past a counter limit', () => {
		const meter = new BudgetMeter({ ...defaultBudget(), maxRequests: 2 });
		meter.spend('requests');
		meter.spend('requests');
		expect(() => meter.spend('requests')).toThrow(BuildsmithError);
	});

	it('refuses a memory reservation past the limit and tracks the peak', () => {
		const meter = new BudgetMeter({ ...defaultBudget(), maxMemoryBytes: 100 });
		meter.reserve(60);
		meter.release(60);
		meter.reserve(80);
		expect(meter.peakMemory).toBe(80);
		expect(() => meter.reserve(30)).toThrow(/memory/);
	});

	it('fails once the deadline passes', () => {
		let now = 0;
		const meter = new BudgetMeter({ ...defaultBudget(), deadlineMs: 10 }, () => now);
		meter.checkDeadline();
		now = 11;
		expect(() => meter.checkDeadline()).toThrow(/deadline/);
	});
});

describe('canonical plan encoding', () => {
	it('sorts keys and drops undefined', () => {
		expect(canonicalJson({ b: 1, a: [2, { d: undefined, c: 'x' }] })).toBe(
			'{"a":[2,{"c":"x"}],"b":1}'
		);
		expect(() => canonicalJson(Number.NaN)).toThrow(TypeError);
	});

	it('gives a plan a digest that changes with its content', () => {
		const base = {
			request: {
				kind: 'source' as const,
				source: { kind: 'tree' as const, digest: digestOf('sha256', new Uint8Array()) },
				target
			},
			target,
			policy,
			pins: {},
			tasks: [],
			requires: [],
			estimate: { bytes: 0, requests: 0, tasks: 0 }
		};
		const plan = sealPlan(base);
		expect(verifyPlan(plan)).toBe(true);
		expect(sealPlan(base).digest).toBe(plan.digest);
		expect(verifyPlan({ ...plan, pins: { a: 'b' } })).toBe(false);
	});
});
