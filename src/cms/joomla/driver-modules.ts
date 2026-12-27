import type { ModuleRow } from '../../bake/driver';
import { SHIM_CLASSES } from '../../php/shim-classes';

const JOOMLA_CURL_CLASSES = [
	'Http/CachedFetchHandler.php',
	'Http/ParkFetchHandler.php',
	'Queue/CfwDeferredHttp.php',
	'Shim/CurlShim.php',
	'Shim/ShimRefusal.php',
	'Shim/ShimRegistry.php',
	'StreamWrapper/HttpsStreamWrapper.php'
] as const;

/** The classes behind the global mysqli functions the stand-in declares at boot. */
const JOOMLA_MYSQLI_CLASSES = [
	'Shim/Mysqli/Connection.php',
	'Shim/Mysqli/Driver.php',
	'Shim/Mysqli/Refuses.php',
	'Shim/Mysqli/Result.php',
	'Shim/Mysqli/SqlException.php',
	'Shim/Mysqli/Statement.php',
	'Shim/Mysqli/Warning.php'
] as const;

/** The Joomla database driver, its bridge, the shims and the curl handler under cfw/. */
export const JOOMLA_MODULES: readonly ModuleRow[] = [
	{ source: 'drupflare', from: 'src/Joomla', mount: 'cfw/Joomla', skip: ['admin'] },
	{
		source: 'drupflare',
		from: 'src/Joomla/admin',
		mount: 'administrator/components/com_drupflare'
	},
	{
		source: 'drupflare',
		from: 'js',
		mount: 'administrator/components/com_drupflare',
		parts: ['owner-panel.js']
	},
	{ source: 'drupflare', from: 'src/Wp', mount: 'cfw/Wp', parts: ['Bridge.php'] },
	{
		source: 'drupflare',
		from: 'src',
		mount: 'cfw/lib',
		// an installer's preflight may require fileinfo, which finfo answers for
		parts: [...SHIM_CLASSES, ...JOOMLA_CURL_CLASSES, ...JOOMLA_MYSQLI_CLASSES, 'Shim/Finfo.php']
	},
	{ source: 'streamHttp', from: 'src', mount: 'cfw/stream-http' }
];
