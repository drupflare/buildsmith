import { wordpressArchiveUrl } from '@drupflare/buildsmith/cms/wordpress';
import { expect, it } from 'vitest';

it('builds pinned WordPress extension archive URLs', () => {
	expect(wordpressArchiveUrl('plugin', 'akismet', '5.3.1')).toBe(
		'https://downloads.wordpress.org/plugin/akismet.5.3.1.zip'
	);
	expect(wordpressArchiveUrl('theme', 'twentytwentyfour', '1.2')).toBe(
		'https://downloads.wordpress.org/theme/twentytwentyfour.1.2.zip'
	);
	expect(() => wordpressArchiveUrl('plugin', '../x', '1')).toThrow(TypeError);
});
