import { describe, expect, it } from 'vitest';
import { fetchJoomlaTree, JOOMLA_RELEASES } from '../../../src/cms/joomla';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import { createMemoryHost } from '../../../src/hosts/memory';
import { enc, fetchOf } from './fixtures';

describe('fetchJoomlaTree', () => {
	it('refuses a download that does not match the pinned digest', async () => {
		const url = JOOMLA_RELEASES[6].url;
		const h = createMemoryHost({ fetch: fetchOf({ [url]: enc.encode('not joomla') }) });
		await expect(
			fetchJoomlaTree(6, { host: h, meter: new BudgetMeter(defaultBudget()) })
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});

	it('refuses a major with no pinned release', async () => {
		const h = createMemoryHost({ fetch: fetchOf({}) });
		await expect(
			fetchJoomlaTree(7, { host: h, meter: new BudgetMeter(defaultBudget()) })
		).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
	});
});
