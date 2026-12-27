import { describe, expect, it } from 'vitest';
import { WORDPRESS_CORE } from '../../../src/cms/wordpress/packages';
import { WORDPRESS_CORE_PACKAGE, wordpressCoreOf } from '../../../src/cms/wordpress/source';
import { parseLock, type ParsedLock } from '../../../src/composer/lock';

const SHA1 = 'b552c39cd95d89895b4e7a55af53a03687aff4f6';
const ZIP_URL = 'https://downloads.w.org/release/wordpress-7.1.4.zip';

/** A composer.lock holding the given packages, in the shape Composer writes them. */
function lockOf(packages: Record<string, unknown>[]): ParsedLock {
	return parseLock({ 'content-hash': 'test', packages, 'packages-dev': [] });
}

/** The lock entry Composer writes for roots/wordpress-full, whose dist is the wordpress.org zip. */
function wordpressEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		name: WORDPRESS_CORE_PACKAGE,
		version: '7.1.4',
		type: 'wordpress-core',
		source: {
			type: 'git',
			url: 'https://github.com/WordPress/WordPress.git',
			reference: '7.1.4'
		},
		dist: { type: 'zip', url: ZIP_URL, reference: '7.1.4', shasum: SHA1 },
		require: {},
		autoload: {},
		...overrides
	};
}

describe('wordpress source', () => {
	it('uses the built-in core when the lock names no WordPress core', () => {
		expect(wordpressCoreOf(lockOf([]))).toBe(WORDPRESS_CORE);
		expect(wordpressCoreOf()).toBe(WORDPRESS_CORE);
	});

	it('takes the version and the zip from the lock, checked by the dist sha1', () => {
		const core = wordpressCoreOf(lockOf([wordpressEntry()]));
		expect(core).toEqual({ version: '7.1.4', tarball: ZIP_URL, digest: `sha1:${SHA1}` });
	});

	it('trusts the zip on first use when the lock carries no shasum', () => {
		const entry = wordpressEntry({ dist: { type: 'zip', url: ZIP_URL, shasum: '' } });
		const core = wordpressCoreOf(lockOf([entry]));
		expect(core.digest).toBeUndefined();
		expect(core.tarball).toBe(ZIP_URL);
	});

	it('refuses a locked WordPress core other than the wordpress.org zip', () => {
		const entry = wordpressEntry({ name: 'johnpbloch/wordpress-core' });
		expect(() => wordpressCoreOf(lockOf([entry]))).toThrow(/not a supported WordPress core/);
	});

	it('refuses a dist that is not a zip', () => {
		const entry = wordpressEntry({ dist: { type: 'tar', url: ZIP_URL, shasum: SHA1 } });
		expect(() => wordpressCoreOf(lockOf([entry]))).toThrow(/zip/);
	});

	it('refuses a shasum that is not a sha1 digest', () => {
		const entry = wordpressEntry({ dist: { type: 'zip', url: ZIP_URL, shasum: 'b552c39' } });
		expect(() => wordpressCoreOf(lockOf([entry]))).toThrow(/sha1/);
	});
});
