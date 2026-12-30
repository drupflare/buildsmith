import { UNUSABLE_PASSWORD, type PackedParam, type SqlRules } from '../../bake/sql';

/**
 * The config rows the installer seeds with random values or empty secrets. They ship blank; the
 * worker writes fresh values at first boot, so no install's secret reaches a chunk.
 */
const BLANKED_CONFIG = [
	'avatar_salt',
	'plupload_salt',
	'rand_seed',
	'smtp_password',
	'jab_password',
	'ldap_password',
	'recaptcha_v3_secret'
];

/** The user columns that hold a password hash, a salt or a one-time key. They ship blank. */
const BLANKED_USER = ['user_form_salt', 'user_actkey', 'user_newpasswd', 'user_last_confirm_key'];

/**
 * The rules that turn the installed phpBB database into a replayable pack. Sessions, session keys,
 * login attempts and the visual confirmation table ship empty. Every per-install secret ships blank:
 * the administrator's password hash, the user salts and keys, and the config salts and seed. phpBB
 * refills an empty user form salt; the worker writes the config values at first boot.
 */
export function phpbbSqlRules(prefix = 'phpbb_'): SqlRules {
	const users = `${prefix}users`;
	const config = `${prefix}config`;
	const emptied = new Set(
		['sessions', 'sessions_keys', 'login_attempts', 'confirm'].map((name) => `${prefix}${name}`)
	);
	return {
		row(table, columns, values) {
			if (emptied.has(table)) return null;
			if (table === users) {
				const blank = Object.fromEntries(BLANKED_USER.map((name) => [name, '']));
				return withValues(values, columns, { user_password: UNUSABLE_PASSWORD, ...blank });
			}
			if (table === config) {
				const name = values[columns.indexOf('config_name')];
				if (typeof name === 'string' && BLANKED_CONFIG.includes(name)) {
					return withValues(values, columns, { config_value: '' });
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
