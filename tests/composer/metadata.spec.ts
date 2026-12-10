import { expandMinified, metadataUrl } from '@drupflare/buildsmith/composer';
import { describe, expect, it } from 'vitest';

describe('Composer metadata', () => {
	it('expands inherited fields and unset markers without changing the input', () => {
		const input = [
			{ version: '1.0', require: { php: '^8' } },
			{ version: '2.0', require: '__unset' }
		];
		expect(expandMinified(input)).toEqual([
			{ version: '1.0', require: { php: '^8' } },
			{ version: '2.0' }
		]);
		expect(input[1]?.require).toBe('__unset');
		expect(() => expandMinified([null])).toThrow(TypeError);
	});

	it('routes validated names to the correct public registry', () => {
		expect(metadataUrl('drupal/token')).toBe(
			'https://packages.drupal.org/files/packages/8/p2/drupal/token.json'
		);
		expect(metadataUrl('symfony/console')).toBe(
			'https://repo.packagist.org/p2/symfony/console.json'
		);
		expect(() => metadataUrl('../secret')).toThrow(TypeError);
	});
});
