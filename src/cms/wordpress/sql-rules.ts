import type { PackedParam, SqlRules } from '../../bake/sql';

/** The table prefix the bake installs with, which every chunk names. */
export const WORDPRESS_PREFIX = 'wp_';

/** The value that replaces a password hash. No hash starts with it, so the baked administrator cannot sign in. */
export const UNUSABLE_PASSWORD = '!';

/** usermeta keys that hold a session credential; their rows stay out of the pack. */
const WITHHELD_META = ['session_tokens'];

/** options rows that hold a recovery credential; their rows stay out of the pack. */
const WITHHELD_OPTIONS = ['recovery_keys'];

export interface WordPressSqlOptions {
	/** The table prefix. Default `wp_`. */
	prefix?: string;
}

/**
 * The rules that turn a WordPress site database into a replayable pack. Password hashes and
 * activation keys are blanked, and the rows that hold session or recovery credentials are left
 * out. Planner statistics ship, as the worker's WordPress pack ships them.
 */
export function wordpressSqlRules(options: WordPressSqlOptions = {}): SqlRules {
	const prefix = options.prefix ?? WORDPRESS_PREFIX;
	return {
		row(table, columns, values) {
			if (table === `${prefix}users`) return blankCredentials(columns, values);
			if (
				table === `${prefix}usermeta` &&
				holds(columns, values, 'meta_key', WITHHELD_META)
			) {
				return null;
			}
			if (
				table === `${prefix}options` &&
				holds(columns, values, 'option_name', WITHHELD_OPTIONS)
			) {
				return null;
			}
			return values;
		}
	};
}

function blankCredentials(columns: string[], values: PackedParam[]): PackedParam[] {
	const out = [...values];
	const pass = columns.indexOf('user_pass');
	if (pass >= 0) out[pass] = UNUSABLE_PASSWORD;
	const key = columns.indexOf('user_activation_key');
	if (key >= 0) out[key] = '';
	return out;
}

function holds(
	columns: string[],
	values: PackedParam[],
	column: string,
	names: readonly string[]
): boolean {
	const at = columns.indexOf(column);
	const value = at >= 0 ? values[at] : undefined;
	return typeof value === 'string' && names.includes(value);
}
