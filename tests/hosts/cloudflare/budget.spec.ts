import { describe, expect, it } from 'vitest';
import { claimIsolate } from '../../../src/hosts/cloudflare/budget';

describe('claimIsolate', () => {
	it('gives one owner the isolate until it lets go', () => {
		const release = claimIsolate('a')!;
		expect(release).toBeDefined();
		expect(claimIsolate('b')).toBeUndefined();
		expect(claimIsolate('a')).toBeDefined();
		release();
		const next = claimIsolate('b')!;
		expect(next).toBeDefined();
		// a stale release does not free another owner's claim
		release();
		expect(claimIsolate('a')).toBeUndefined();
		next();
	});
});
