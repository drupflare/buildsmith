import type { PackedParam, SqlRules } from '../../bake/sql';

/** The value that can never match a password hash, so the shipped administrator cannot sign in. */
export const UNUSABLE_PASSWORD = '!';

/**
 * The rules that turn a baked Joomla database into a replayable pack. The Drupal-only steps of the
 * worker's pack (bake history, node indexes, the container bin, synthesized sessions) do not apply.
 * Statistics ship, so the default applies.
 *
 * The session table ships empty, the administrator's password hash and activation key are
 * replaced, and the finder plugin ships disabled: its content-save listener calls `SOUNDEX()`,
 * which the translator does not have.
 */
export function joomlaSqlRules(prefix = 'jos_'): SqlRules {
	const users = `${prefix}users`;
	const session = `${prefix}session`;
	const extensions = `${prefix}extensions`;
	return {
		row(table, columns, values) {
			if (table === session) return null;
			if (table === users) {
				return withValues(values, columns, {
					password: UNUSABLE_PASSWORD,
					activation: ''
				});
			}
			if (table === extensions) {
				const type = values[columns.indexOf('type')];
				const folder = values[columns.indexOf('folder')];
				const element = values[columns.indexOf('element')];
				if (type === 'plugin' && folder === 'content' && element === 'finder') {
					// the worker pack ships this flag as a number, so the chunk bytes match it
					return withValues(values, columns, { enabled: 0 });
				}
			}
			return values;
		}
	};
}

function withValues(
	values: PackedParam[],
	columns: string[],
	replace: Record<string, PackedParam>
): PackedParam[] {
	const next = values.slice();
	for (const [name, value] of Object.entries(replace)) {
		const i = columns.indexOf(name);
		if (i >= 0) next[i] = value;
	}
	return next;
}
