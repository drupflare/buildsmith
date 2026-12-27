import { sha1 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it, vi } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { canonicalJson, sealPlan, verifyPlan } from '../../src/core/canonical';
import { BuildsmithError, ERROR_CODES, toBuildsmithError } from '../../src/core/errors';
import {
	createHasher,
	digestOf,
	fromHex,
	gitObjectId,
	hashBytes,
	hashingStream,
	parseDigest,
	sha256Hex,
	toHex
} from '../../src/core/hash';
import type { Policy, Target } from '../../src/core/types';

const target: Target = { os: 'linux', arch: 'wasm32', runtime: { name: 'php', version: '8.5.0' } };
const policy: Policy = {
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

	describe('backends', () => {
		const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
		const big = Uint8Array.from({ length: 1 << 20 }, (_, i) => (i * 31 + (i >>> 8)) & 0xff);
		const runtime = globalThis as unknown as {
			process: { getBuiltinModule(id: string): unknown };
		};
		const realBuiltin = runtime.process.getBuiltinModule;

		/** The hash module as a runtime with this `getBuiltinModule` would load it. */
		async function loadHash(getBuiltinModule: (id: string) => unknown) {
			runtime.process.getBuiltinModule = getBuiltinModule;
			try {
				vi.resetModules();
				return await import('../../src/core/hash');
			} finally {
				runtime.process.getBuiltinModule = realBuiltin;
			}
		}

		it('matches @noble/hashes on empty, large, chunked and view inputs', () => {
			const inputs = [
				new Uint8Array(0),
				new TextEncoder().encode('abc'),
				big,
				big.subarray(7, 4099)
			];
			for (const bytes of inputs) {
				expect(toHex(hashBytes('sha256', bytes))).toBe(toHex(sha256(bytes)));
				expect(toHex(hashBytes('sha1', bytes))).toBe(toHex(sha1(bytes)));
				expect(sha256Hex(bytes)).toBe(toHex(sha256(bytes)));
				const chunked = createHasher('sha1');
				for (let at = 0; at < bytes.byteLength; at += 1000) {
					chunked.update(bytes.subarray(at, at + 1000));
				}
				expect(toHex(chunked.digest())).toBe(toHex(sha1(bytes)));
				const digest = createHasher('sha256').update(bytes).digest();
				expect(digest.byteLength).toBe(digest.buffer.byteLength);
			}
			const header = new TextEncoder().encode(`blob ${big.byteLength}\0`);
			const framed = new Uint8Array(header.byteLength + big.byteLength);
			framed.set(header);
			framed.set(big, header.byteLength);
			expect(gitObjectId('blob', big)).toBe(toHex(sha1(framed)));
		});

		it('takes node:crypto from the runtime when it offers one', async () => {
			const requested: string[] = [];
			const hash = await loadHash((id) => {
				requested.push(id);
				return realBuiltin.call(runtime.process, id);
			});
			expect(requested).toContain('node:crypto');
			expect(hash.sha256Hex('abc')).toBe(ABC);
			expect(toHex(hash.hashBytes('sha256', big))).toBe(toHex(sha256(big)));
		});

		it('falls back to @noble/hashes when the runtime has no node:crypto', async () => {
			const hash = await loadHash(() => undefined);
			expect(hash.sha256Hex('abc')).toBe(ABC);
			expect(toHex(hash.hashBytes('sha1', big))).toBe(toHex(sha1(big)));
			expect(hash.gitObjectId('blob', new TextEncoder().encode('hello\n'))).toBe(
				'ce013625030ba8dba906f756967f9e9ca394464a'
			);
		});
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
