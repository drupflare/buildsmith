import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contentHash, isLockFresh } from '../../src/composer/content-hash';
import { parseLock } from '../../src/composer/lock';
import { isBuildsmithError } from '../../src/core/errors';

const SITE = '/Users/gamer/gmitch215/drupflare/corpus-native/varbase/site';

// Built from code points so the source stays ASCII. The hash depends on the decoded text only.
const ACCENTED_AND_EMOJI = String.fromCodePoint(0x5a, 0x6f, 0xeb, 0x20, 0x2713, 0x20, 0x1f600);
const TAB_CONTROL_DEL = String.fromCharCode(0x61, 0x09, 0x62, 0x01, 0x7f);

// Expected values come from Composer 2.9.8's own Locker::getContentHash, run on the same strings.
const GOLDEN: [string, string, string][] = [
	[
		'slashes',
		String.raw`{"name":"a/b","require":{"php":">=8.1","x/y":"^1.0"},"extra":{"url":"https://example.com/a/b"}}`,
		'017fe88b5483655e41f8ce49e7939561'
	],
	[
		'unicode and surrogate pairs',
		JSON.stringify({ name: 'a/b', extra: { label: ACCENTED_AND_EMOJI } }),
		'0ef617f8e68a64f8e5605105af891f24'
	],
	[
		'empty repositories list',
		String.raw`{"name":"a/b","repositories":[]}`,
		'b95a808a49dc605df2dc1e1a5c2472e9'
	],
	[
		'empty repositories object, same hash as the list',
		String.raw`{"name":"a/b","repositories":{}}`,
		'b95a808a49dc605df2dc1e1a5c2472e9'
	],
	[
		'config.platform present',
		String.raw`{"name":"a/b","config":{"platform":{"php":"8.3.0"},"sort-packages":true}}`,
		'8005674d2f87601506f285882b17a88b'
	],
	[
		'config.platform absent',
		String.raw`{"name":"a/b","config":{"sort-packages":true}}`,
		'7f686f5492b90e6f7c1f5878e6f3e259'
	],
	[
		'config.policy present',
		String.raw`{"name":"a/b","config":{"policy":{"x":1}}}`,
		'5e5fac388a18c059745ee80fe9b9e512'
	],
	[
		'empty extra object',
		String.raw`{"name":"a/b","extra":{}}`,
		'dd37e106b196b0a9ec4ec8cf256fcdc9'
	],
	[
		'object keyed 0 and 1 hashes as a list',
		String.raw`{"name":"a/b","extra":{"0":"x","1":"y"}}`,
		'7724831fe35bcf47e00f6d62bcebce33'
	],
	[
		'tab, control and DEL characters',
		JSON.stringify({ name: 'a/b', extra: { t: TAB_CONTROL_DEL } }),
		'0d95a6402212fe897d595680ac550c9d'
	],
	[
		'no relevant keys',
		String.raw`{"description":"x","authors":[]}`,
		'd751713988987e9331980363e24189ce'
	],
	[
		'top-level keys sorted before hashing',
		String.raw`{"version":"1.0.0","name":"a/b","minimum-stability":"dev","prefer-stable":true}`,
		'cbae09dcde9da1b2c57214cd0505ddb9'
	]
];

describe('contentHash matches Composer 2.9.8 Locker::getContentHash', () => {
	for (const [label, json, expected] of GOLDEN) {
		it(`hashes ${label}`, () => {
			expect(contentHash(json)).toBe(expected);
		});
	}

	it('accepts a parsed object as well as the text', () => {
		const text = String.raw`{"name":"a/b","extra":{"0":"x","1":"y"}}`;
		expect(contentHash(JSON.parse(text))).toBe(contentHash(text));
	});
});

describe('oracle composer.json and composer.lock (Varbase; skipped when the corpus is missing)', () => {
	const composerText = (() => {
		try {
			return readFileSync(`${SITE}/composer.json`, 'utf8');
		} catch {
			return undefined;
		}
	})();
	const lockText = (() => {
		try {
			return readFileSync(`${SITE}/composer.lock`, 'utf8');
		} catch {
			return undefined;
		}
	})();

	it.skipIf(composerText === undefined || lockText === undefined)(
		'equals the content-hash Composer wrote into the lock',
		() => {
			const written = (JSON.parse(lockText ?? '{}') as { 'content-hash': string })[
				'content-hash'
			];
			expect(contentHash(composerText ?? '{}')).toBe(written);
			expect(isLockFresh(composerText ?? '{}', parseLock(lockText ?? '{}')).fresh).toBe(true);
		}
	);
});

describe('isLockFresh', () => {
	it('reports a stale lock with both hashes', () => {
		const lock = parseLock({ 'content-hash': 'deadbeef', packages: [] });
		const result = isLockFresh({ name: 'a/b' }, lock);
		expect(result.fresh).toBe(false);
		expect(result.actual).toBe('deadbeef');
		expect(result.expected).toBe(contentHash({ name: 'a/b' }));
	});
});

describe('contentHash refusals', () => {
	it('refuses composer.json text that is not JSON', () => {
		try {
			contentHash('{"name":');
			expect.unreachable('a parse error must throw');
		} catch (error) {
			expect(isBuildsmithError(error, 'LockMismatch')).toBe(true);
		}
	});

	it('refuses a composer.json whose top level is a list', () => {
		try {
			contentHash('[]');
			expect.unreachable('a list must throw');
		} catch (error) {
			expect(isBuildsmithError(error, 'LockMismatch')).toBe(true);
		}
	});
});
