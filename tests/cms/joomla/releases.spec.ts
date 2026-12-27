import { describe, expect, it } from 'vitest';
import { joomlaRelease } from '../../../src/cms/joomla';

describe('joomlaRelease', () => {
	it('refuses a major it has no release for', () => {
		expect(() => joomlaRelease(7)).toThrow(/no Joomla 7 release/);
	});
});
