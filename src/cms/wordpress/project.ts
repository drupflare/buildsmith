import { randomSecret } from '../../php/job';
import type { WordPressLayout } from './layout';
import { configText } from './prepare';

const SALT_NAMES = [
	'AUTH_KEY',
	'SECURE_AUTH_KEY',
	'LOGGED_IN_KEY',
	'NONCE_KEY',
	'AUTH_SALT',
	'SECURE_AUTH_SALT',
	'LOGGED_IN_SALT',
	'NONCE_SALT'
] as const;

/**
 * The `wp-config.php` a project without one gets: the stock config, with every salt and database
 * value read from the environment that `projectEnvironment` sets for both jobs, so no secret is in
 * the tree. Undefined when the tree ships a config WordPress would load, beside core or one level
 * above it.
 */
export function projectConfig(
	layout: WordPressLayout,
	shipped: readonly string[]
): { path: string; text: string } | undefined {
	const at = (dir: string) => (dir === '' ? 'wp-config.php' : `${dir}/wp-config.php`);
	const slash = layout.core.lastIndexOf('/');
	const above = at(slash < 0 ? '' : layout.core.slice(0, slash));
	if ([at(layout.core), above].some((path) => shipped.includes(path))) return undefined;
	return {
		path: at(layout.core),
		text: configText("getenv('WP_HOME')", 'wp_', (name) => `(getenv('${name}') ?: '')`)
	};
}

/** The driver map with its `wp-content/` files moved under the project's content directory. */
export function projectDriver(
	driver: Readonly<Record<string, string>>,
	layout: WordPressLayout
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [path, text] of Object.entries(driver)) {
		const rest = path.startsWith('wp-content/') ? path.slice('wp-content/'.length) : undefined;
		out[rest === undefined ? path : `${layout.content}/${rest}`] = text;
	}
	return out;
}

/**
 * The environment a project's own config reads (Bedrock's `config/application.php` reads these
 * through `env()`). Eight salts are drawn fresh on each call. The values go to the jobs as secrets
 * and never into the tree.
 */
export function projectEnvironment(origin: string): Record<string, string> {
	const salts = Object.fromEntries(SALT_NAMES.map((name) => [name, randomSecret(48)]));
	return {
		WP_HOME: origin,
		WP_SITEURL: origin,
		// the install falls back to the origin host when this is unset, so both read the same name
		DOMAIN_CURRENT_SITE: new URL(origin).hostname,
		DB_NAME: 'wordpress',
		DB_USER: 'bridge',
		DB_HOST: 'bridge',
		...salts
	};
}
