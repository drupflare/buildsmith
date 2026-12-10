import { latestRelease } from '@drupflare/buildsmith/git';
import { describe, expect, it } from 'vitest';

describe('latestRelease', () => {
	it('selects the highest stable version from remote refs', () => {
		const refs = [
			'a refs/tags/v1.9.0',
			'b refs/tags/v1.10.0',
			'c refs/tags/v2.0.0-rc1',
			'd refs/tags/v1.10.1',
			'e refs/heads/v9.0.0'
		].join('\n');
		expect(latestRelease(refs)).toBe('v1.10.1');
	});

	it('returns null without a stable tag', () => {
		expect(latestRelease('a refs/tags/v1.0.0-beta1\n')).toBeNull();
		expect(latestRelease('')).toBeNull();
	});

	it('compares version components without losing integer precision', () => {
		expect(
			latestRelease('a refs/tags/v9007199254740992.0.0\nb refs/tags/v9007199254740993.0.0')
		).toBe('v9007199254740993.0.0');
	});
});
