import { describe, expect, it } from 'vitest';
import { wordpressArchiveUrl, wordpressMetadataUrl } from '../../../src/cms/wordpress';

describe('wordpress urls', () => {
	it('builds pinned WordPress extension archive URLs', () => {
		expect(wordpressArchiveUrl('plugin', 'akismet', '5.3.1')).toBe(
			'https://downloads.wordpress.org/plugin/akismet.5.3.1.zip'
		);
		expect(wordpressArchiveUrl('theme', 'twentytwentyfour', '1.2')).toBe(
			'https://downloads.wordpress.org/theme/twentytwentyfour.1.2.zip'
		);
		expect(() => wordpressArchiveUrl('plugin', '../x', '1')).toThrow(TypeError);
	});

	it('builds the metadata URLs', () => {
		expect(wordpressMetadataUrl('plugin', 'alpha')).toBe(
			'https://api.wordpress.org/plugins/info/1.0/alpha.json'
		);
		expect(wordpressMetadataUrl('theme', 'alpha')).toBe(
			'https://api.wordpress.org/themes/info/1.2/?action=theme_information&request%5Bslug%5D=alpha'
		);
	});
});
