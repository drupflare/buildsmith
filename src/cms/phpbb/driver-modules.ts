import type { ModuleRow } from '../../bake/driver';
import { SHIM_CLASSES } from '../../php/shim-classes';

/**
 * The classes behind the global mysqli functions the stand-in declares at boot. Copied from the
 * Joomla list; move both into `php/shim-classes.ts` once a third framework needs them.
 */
const PHPBB_MYSQLI_CLASSES = [
	'Shim/Mysqli/Connection.php',
	'Shim/Mysqli/Driver.php',
	'Shim/Mysqli/Refuses.php',
	'Shim/Mysqli/Result.php',
	'Shim/Mysqli/SqlException.php',
	'Shim/Mysqli/Statement.php',
	'Shim/Mysqli/Warning.php'
] as const;

/** The shims and the mysqli bridge phpBB's own DBAL driver reaches. phpBB has no CMS layer of its own. */
export const PHPBB_MODULES: readonly ModuleRow[] = [
	{
		source: 'drupflare',
		from: 'src',
		mount: 'cfw/lib',
		parts: [...SHIM_CLASSES, ...PHPBB_MYSQLI_CLASSES, 'Shim/Finfo.php']
	}
];
