import type { ModuleRow } from '../../bake/driver';
import { SHIM_CLASSES } from '../../php/shim-classes';

/** The drop-in, bridge, must-use plugin and shims WordPress loads from wp-content. */
export const WORDPRESS_MODULES: readonly ModuleRow[] = [
	{ source: 'drupflare', from: 'src/Wp', mount: 'wp-content', parts: ['db.php', 'Bridge.php'] },
	{ source: 'drupflare', from: 'src/Wp/mu', mount: 'wp-content/mu-plugins' },
	{
		source: 'drupflare',
		from: 'js',
		mount: 'wp-content/mu-plugins/drupflare-host',
		parts: ['owner-panel.js']
	},
	{
		source: 'drupflare',
		from: 'src',
		mount: 'wp-content/mu-plugins/drupflare-host/lib',
		parts: SHIM_CLASSES
	}
];
