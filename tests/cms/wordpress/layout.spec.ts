import { describe, expect, it } from 'vitest';
import {
	isProject,
	layoutModule,
	layoutOf,
	STOCK_LAYOUT,
	stockPath
} from '../../../src/cms/wordpress/layout';

const BEDROCK = {
	extra: {
		'installer-paths': {
			'web/app/mu-plugins/{$name}/': ['type:wordpress-muplugin'],
			'web/app/plugins/{$name}/': ['type:wordpress-plugin'],
			'web/app/themes/{$name}/': ['type:wordpress-theme']
		},
		'wordpress-install-dir': 'web/wp'
	}
};

describe('layoutOf', () => {
	it('reads core and content from a bedrock composer.json', () => {
		expect(layoutOf(BEDROCK)).toEqual({ web: 'web', core: 'web/wp', content: 'web/app' });
	});

	it('is the stock layout for a project with no WordPress installer settings', () => {
		expect(STOCK_LAYOUT).toEqual({ web: '', core: '', content: 'wp-content' });
		expect(layoutOf({})).toEqual(STOCK_LAYOUT);
	});

	it('takes the content directory from the plugin installer path', () => {
		const composer = {
			extra: {
				'installer-paths': { 'site/content/plugins/{$name}/': ['type:wordpress-plugin'] }
			}
		};
		expect(layoutOf(composer)).toEqual({ web: '', core: '', content: 'site/content' });
	});

	it('keeps core at the root when the project is the wordpress-core package itself', () => {
		const composer = {
			type: 'wordpress-core',
			extra: { 'wordpress-install-dir': 'web/wp' },
			require: { 'johnpbloch/wordpress-core-installer': '^2.0' }
		};
		expect(layoutOf(composer)).toEqual(STOCK_LAYOUT);
	});

	it('refuses a core directory that leaves the tree', () => {
		expect(() => layoutOf({ extra: { 'wordpress-install-dir': '../wp' } })).toThrow(
			/not a path inside the tree/
		);
	});
});

describe('stockPath', () => {
	const bedrock = layoutOf(BEDROCK);

	it('names a project file by the stock release path its pack rules are written in', () => {
		expect(stockPath('web/app/plugins/own/own.php', bedrock)).toBe(
			'wp-content/plugins/own/own.php'
		);
		expect(stockPath('web/wp/wp-includes/js/x.js', bedrock)).toBe('wp-includes/js/x.js');
		expect(stockPath('web/wp/wp-config.php', bedrock)).toBe('wp-config.php');
	});

	it('leaves a stock path as it is', () => {
		expect(stockPath('wp-includes/js/x.js', STOCK_LAYOUT)).toBe('wp-includes/js/x.js');
	});

	it('tells a project from the stock layout', () => {
		expect(isProject(bedrock)).toBe(true);
		expect(isProject(STOCK_LAYOUT)).toBe(false);
	});
});

describe('layoutModule', () => {
	it('writes the stock layout the worker reads', () => {
		expect(layoutModule(STOCK_LAYOUT)).toContain(
			'export const WORDPRESS_LAYOUT: WordpressLayout = { web: "", core: "", content: "wp-content" };'
		);
	});

	it('writes core and content relative to the web root', () => {
		expect(layoutModule(layoutOf(BEDROCK))).toContain(
			'{ web: "web", core: "wp", content: "app" }'
		);
	});

	it('refuses content outside the web root', () => {
		expect(() => layoutModule({ web: 'web', core: 'web/wp', content: 'site/app' })).toThrow(
			/outside the web root web/
		);
	});

	it('refuses a quote in a path, so the module cannot carry code', () => {
		const content = 'wp-content"; evil(); "';
		expect(() => layoutModule({ web: '', core: '', content })).toThrow(
			/not a plain directory name/
		);
	});

	it('refuses a dot segment in a path', () => {
		expect(() => layoutModule({ web: 'web', core: 'web/wp', content: 'web/../app' })).toThrow(
			/not a plain directory name/
		);
	});
});
