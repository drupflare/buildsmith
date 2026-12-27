import type { ModuleRow } from '../../bake/driver';

const MODULE_PARTS = [
	'src',
	'.info.yml',
	'.install',
	'.module',
	'.services.yml',
	'.routing.yml',
	'.permissions.yml',
	'.links.menu.yml',
	'.links.task.yml',
	'.links.action.yml',
	'.libraries.yml',
	'help_topics'
] as const;

/** The modules a Drupal site mounts: the sqlite driver, drupflare and the stream-http library. */
export const DRUPAL_MODULES: readonly ModuleRow[] = [
	{
		source: 'rom',
		from: '',
		mount: 'modules/custom/cfw_do_sqlite',
		parts: MODULE_PARTS,
		skip: ['src/Sql']
	},
	{
		source: 'drupflare',
		from: '',
		mount: 'modules/custom/drupflare',
		parts: MODULE_PARTS,
		skip: ['src/Wp', 'src/Joomla']
	},
	{ source: 'streamHttp', from: 'src', mount: 'libraries/drupflare-stream-http/src' }
];
