import { describe, expect, it } from 'vitest';
import { anachronBootstrap } from '../../../src/cms/drupal/bootstrap';

describe('anachronBootstrap', () => {
	it('sets the legacy layer switch when a core gate or core conflict was relaxed', () => {
		for (const ruleId of ['relax:core-gate', 'relax:core-conflict']) {
			expect(anachronBootstrap([{ ruleId }])).toEqual({
				path: 'buildsmith-bootstrap.php',
				contents: "<?php\n\n$GLOBALS['conf']['anachron_ignore_core_requirement'] = true;\n"
			});
		}
	});

	it('returns null when nothing about core was relaxed', () => {
		expect(anachronBootstrap([])).toBeNull();
		expect(
			anachronBootstrap([{ ruleId: 'relax:stability' }, { ruleId: 'relax:php-gate' }])
		).toBeNull();
	});
});
